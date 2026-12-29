/**
 * Build-health sync workers — research-grounded (FT-3.5).
 *
 * Each worker captures one signal from the 2026-05-20 study-swarm's
 * 24 cited findings (2022-2026). The implementation choices are
 * sourced inline at the load-bearing decision sites — see the
 * function-level comments for the citation that drove each shape.
 *
 * All five workers are network-graceful: on missing CLI, timeout,
 * shell rejection, malformed JSON, or shape drift they return an
 * empty/null result AND log to stderr. They NEVER throw so the
 * portfolio-wide orchestrator can keep walking the repo list. Per
 * Tidelift 2024: 62% of OSS maintainers are overwhelmed by dep
 * notifications — a noisy partial result beats a crashed sync.
 */
import { needsShellFor } from './exec-bin.js';
import { execFileAsync, mapWithConcurrency, DEFAULT_SYNC_CONCURRENCY } from './concurrency.js';
import { readFileSync, readdirSync, existsSync, statSync } from 'fs';
import { join } from 'path';
// SYNC-PH-03: shared transient-retry helper lives in publish.ts (the other
// network-worker module) so both sites use ONE retry policy.
import { isGitHubSegment } from './github.js';
import { withTransientRetry, type RetryOptions } from './publish.js';
import {
  getDb,
  appendDepAuditHistory,
  upsertWorkflowAction,
  upsertWorkflowPermissions,
  upsertObservedToolchain,
  setRepoCiStatus,
  upsertFact,
  type PinQuality,
} from '../db/init.js';

// ─── Types ──────────────────────────────────────────────────────────────────

export interface NpmAuditResult {
  // Per Pu 2026 (NDSS) — counts AND CVE IDs both load-bearing:
  // counts drive UI sort, IDs drive EPSS/KEV join in downstream tools.
  critical: number;
  high: number;
  moderate: number;
  low: number;
  critical_cve_ids: string[];
  high_cve_ids: string[];
  // Per Latendresse 2022 (arXiv:2207.14711) <1% of installed deps
  // reach prod — flag whether this run excluded devDependencies so
  // downstream consumers can interpret the counts correctly.
  audit_omit_dev: boolean;
  raw: unknown;
}

export interface WorkflowActionRef {
  workflow_file: string;        // relative path like .github/workflows/ci.yml
  action_ref: string;           // owner/name (no @ suffix)
  pinned_version: string;       // literal text after the @
  resolved_sha?: string;        // 40-char SHA (best-effort via gh api)
  pin_quality: PinQuality;
  immutable_publisher?: boolean;
}

export interface CiStatusResult {
  status: 'passing' | 'failing' | 'unknown' | 'no_workflow';
  run_at?: string;
  url?: string;
  pass_rate_last_10?: number;     // 0..1
  consecutive_failures?: number;
  runs_in_last_30d?: number;
  /**
   * SYNC-PH-03: true when every retry attempt failed with a TRANSIENT signal
   * (429 / 503 / ETIMEDOUT / ECONNRESET). The status is still 'unknown' (we
   * got no data), but this flag lets a caller report "CI status unavailable —
   * network flaky, retried" DISTINCTLY from a clean 'unknown' (e.g. only
   * in-progress runs), so a flaky network never reads as "no CI signal."
   */
  transient?: boolean;
}

export interface WorkflowPermissionsScan {
  workflow_file: string;
  permissions_json: string;       // JSON or the literal "default"
}

export interface ObservedToolchainEntry {
  tool: string;
  observed_version: string;
}

// ─── npm audit ──────────────────────────────────────────────────────────────

/**
 * Run `npm audit --json` against a local checkout and parse the result
 * into counts + CVE/GHSA ID lists.
 *
 * Per Pu et al. 2026 (NDSS, "Reachability Analysis of Vulnerabilities
 * in JavaScript Programs"): 68.28% of npm audit findings are
 * unreachable in production builds. We capture CVE IDs (not just
 * counts) so downstream tools can EPSS-join (Jacobs 2021,
 * ACM 10.1145/3436242 — ROC AUC 0.838 vs CVSS) and KEV-intersect
 * (CISA KEV: only 0.004% of CVEs are actually exploited).
 *
 * Per Latendresse et al. 2022 (arXiv:2207.14711): <1% of installed
 * deps reach production. opts.omitDev gates `--omit=dev` so the
 * caller can capture the prod-only reachable subset.
 *
 * Per ACM CSUR 2024 (10.1145/3723158): 46-70% false-positive rate on
 * audit findings overall. We capture moderate/low counts but NOT
 * their IDs — the renderer collapses them to "+N other" so the
 * critical+high IDs aren't drowned in noise.
 *
 * npm audit exits non-zero when findings exist; we read stdout from
 * err.stdout because execFileSync attaches it to the thrown error.
 */
/**
 * Shared cross-repo cache for workflow action SHA resolution and immutable
 * publisher probes. Stores in-flight promises so concurrent portfolio scans
 * deduplicate duplicate GitHub API lookups automatically.
 */
export interface WorkflowActionCache {
  shas: Map<string, Promise<string | null>>;
  publishers: Map<string, Promise<boolean | null>>;
}

export function createWorkflowActionCache(): WorkflowActionCache {
  return {
    shas: new Map(),
    publishers: new Map(),
  };
}

export async function syncNpmAudit(
  localPath: string,
  opts?: { omitDev?: boolean }
): Promise<NpmAuditResult | null> {
  if (!localPath || !existsSync(localPath)) {
    console.error(`syncNpmAudit: local_path missing or not on disk: ${localPath}`);
    return null;
  }
  if (!existsSync(join(localPath, 'package.json'))) {
    // Not an npm project — quietly skip. Caller may also try pip-audit.
    return null;
  }

  const omitDev = !!opts?.omitDev;
  const args = ['audit', '--json'];
  if (omitDev) args.push('--omit=dev');

  let raw: string;
  let exitedNonZero = false;
  try {
    const out = await execFileAsync('npm', args, {
      cwd: localPath,
      maxBuffer: 25 * 1024 * 1024,
      timeout: 60000,
      shell: needsShellFor('npm'),
    });
    raw = out.stdout;
  } catch (e: unknown) {
    exitedNonZero = true;
    // npm audit exits 1 when findings exist — stdout still carries
    // the JSON payload. Extract it from the error envelope.
    const err = e as { stdout?: string | Buffer; message?: string };
    const stdout = err?.stdout;
    if (stdout) {
      raw = typeof stdout === 'string' ? stdout : stdout.toString('utf-8');
    } else {
      console.error(`syncNpmAudit: ${err?.message ?? String(e)}`);
      return null;
    }
  }

  if (!raw.trim()) {
    if (exitedNonZero) {
      console.error('syncNpmAudit: npm audit exited non-zero with empty stdout');
      return null;
    }
    // npm with no findings sometimes prints nothing on stdout in --omit=dev
    // mode if no devDependencies are present at all (exit 0). Treat as clean.
    return {
      critical: 0, high: 0, moderate: 0, low: 0,
      critical_cve_ids: [], high_cve_ids: [],
      audit_omit_dev: omitDev,
      raw: null,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e: unknown) {
    const msg = (e as Error)?.message ?? String(e);
    console.error(`syncNpmAudit: malformed JSON: ${msg}`);
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.error(`syncNpmAudit: expected object, got ${typeof parsed}`);
    return null;
  }

  const payload = parsed as Record<string, unknown>;

  // Reject npm audit JSON error envelopes (e.g. ENOLOCK, E404, EAI_AGAIN).
  // Recording missing counts as 0 vulnerabilities would silently mask failed scans.
  if ('error' in payload && payload.error != null) {
    const errVal = payload.error;
    let detail: string;
    if (typeof errVal === 'string') {
      detail = errVal;
    } else if (typeof errVal === 'object' && !Array.isArray(errVal)) {
      const obj = errVal as Record<string, unknown>;
      const code = typeof obj.code === 'string' ? obj.code : 'UNKNOWN';
      const msg = typeof obj.summary === 'string'
        ? obj.summary
        : typeof obj.message === 'string'
          ? obj.message
          : JSON.stringify(obj);
      detail = `${code}: ${msg}`;
    } else {
      detail = String(errVal);
    }
    console.error(`syncNpmAudit: npm audit returned error envelope (${detail})`);
    return null;
  }

  const rawMeta = payload.metadata;
  if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) {
    console.error('syncNpmAudit: missing metadata object in npm audit payload');
    return null;
  }
  const rawVulns = (rawMeta as Record<string, unknown>).vulnerabilities;
  if (!rawVulns || typeof rawVulns !== 'object' || Array.isArray(rawVulns)) {
    console.error('syncNpmAudit: missing metadata.vulnerabilities object in npm audit payload');
    return null;
  }
  const vulnerabilities = rawVulns as Record<string, unknown>;

  const critical = numberOr0(vulnerabilities.critical);
  const high = numberOr0(vulnerabilities.high);
  const moderate = numberOr0(vulnerabilities.moderate);
  const low = numberOr0(vulnerabilities.low);

  // Extract CVE/GHSA IDs by walking the `vulnerabilities` map (npm v7+
  // schema). Each entry has .severity + .via[]; the via entries are
  // either advisory objects (with .source, .url, .name) or string refs
  // back into the same map. We follow advisory .url (https://...GHSA-...
  // or CVE-... patterns) and .source numeric ids for completeness.
  const criticalIds = new Set<string>();
  const highIds = new Set<string>();
  const vulnMap = (payload.vulnerabilities ?? {}) as Record<string, unknown>;
  for (const v of Object.values(vulnMap)) {
    if (!v || typeof v !== 'object') continue;
    const vuln = v as { severity?: unknown; via?: unknown };
    const sev = typeof vuln.severity === 'string' ? vuln.severity : null;
    if (sev !== 'critical' && sev !== 'high') continue;
    const via = Array.isArray(vuln.via) ? vuln.via : [];
    const targetSet = sev === 'critical' ? criticalIds : highIds;
    for (const entry of via) {
      const id = extractAdvisoryId(entry);
      if (id) targetSet.add(id);
    }
  }

  return {
    critical, high, moderate, low,
    critical_cve_ids: Array.from(criticalIds).sort(),
    high_cve_ids: Array.from(highIds).sort(),
    audit_omit_dev: omitDev,
    raw: payload,
  };
}

function numberOr0(v: unknown): number {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  return 0;
}

/**
 * Best-effort extraction of a CVE / GHSA identifier from an npm
 * audit `via[]` entry. The entry is either:
 *   - a string (recursive reference back into the vulnerabilities
 *     map — drop, we read the IDs at the advisory layer)
 *   - an object with .source (numeric), .url (URL), .name (string)
 * We pull the GHSA-XXXX-XXXX-XXXX or CVE-NNNN-NNNNN from the URL or
 * name. CVE wins over GHSA when both are present (CVE IDs are the
 * shared keyspace for EPSS/KEV).
 */
function extractAdvisoryId(entry: unknown): string | null {
  if (typeof entry !== 'object' || !entry) return null;
  const obj = entry as { url?: unknown; name?: unknown; source?: unknown };
  const candidates: string[] = [];
  if (typeof obj.url === 'string') candidates.push(obj.url);
  if (typeof obj.name === 'string') candidates.push(obj.name);
  for (const c of candidates) {
    const cve = c.match(/CVE-\d{4}-\d{4,}/i);
    if (cve) return cve[0].toUpperCase();
  }
  for (const c of candidates) {
    const ghsa = c.match(/GHSA-[a-z0-9]{4}-[a-z0-9]{4}-[a-z0-9]{4}/i);
    if (ghsa) return ghsa[0].toUpperCase();
  }
  return null;
}

// ─── workflow actions scan ──────────────────────────────────────────────────

/**
 * Scan .github/workflows/*.yml for `uses:` references and classify
 * each by pin_quality.
 *
 * Per CISA Mar 2025 (CVE-2025-30066, tj-actions tag-rewrite): the
 * v45.0.7 tag was rewritten to a malicious commit; SHA-pinned
 * consumers were immune. We resolve to a 40-char SHA when --resolve-shas
 * is requested so downstream alerting can detect future tag rewrites
 * (sha drift on the same ref).
 *
 * Per OpenSSF 2024: SHA is the only immutable reference. The
 * pin_quality enum (sha / immutable-semver / mutable-semver / major /
 * branch) reflects this hierarchy.
 *
 * Per Alvarez 2025: only 7/100 OSS security projects pin everything
 * to SHA → we grade, recommend, and surface, but DON'T auto-fail.
 * The table renderer downgrades mutable-semver to "yellow" not
 * "red" so the recommendation isn't deafening.
 *
 * Per GitHub Immutable Actions (2025): when the publisher has
 * Immutable Releases enabled, a vN.M.P tag is itself immutable —
 * this flips the risk for mutable-semver pins. immutable_publisher
 * captures the probe result.
 */
export async function scanWorkflowActions(
  localPath: string,
  opts?: { resolveShas?: boolean; cache?: WorkflowActionCache; concurrency?: number }
): Promise<WorkflowActionRef[]> {
  if (!localPath || !existsSync(localPath)) return [];
  const workflowsDir = join(localPath, '.github', 'workflows');
  if (!existsSync(workflowsDir)) return [];

  let files: string[];
  try {
    files = readdirSync(workflowsDir);
  } catch {
    return [];
  }

  const refs: WorkflowActionRef[] = [];
  const pendingLookups: Array<{ entry: WorkflowActionRef; repo: string; ver: string }> = [];
  const cache = opts?.cache ?? createWorkflowActionCache();
  const usesRe = /^\s*-?\s*uses:\s*["']?([^\s"'@]+)@([^\s"'#]+)["']?/gm;

  for (const f of files) {
    if (!/\.ya?ml$/i.test(f)) continue;
    const rel = `.github/workflows/${f}`;
    const full = join(workflowsDir, f);
    let content: string;
    try {
      const st = statSync(full);
      if (!st.isFile()) continue;
      content = readFileSync(full, 'utf-8');
    } catch {
      continue;
    }

    usesRe.lastIndex = 0;
    let matchedInFile = 0;
    let match;
    while ((match = usesRe.exec(content)) !== null) {
      matchedInFile++;
      const ref = match[1];
      const ver = match[2];
      if (ref.startsWith('./') || ref.startsWith('../')) continue;
      if (!ref.includes('/')) continue;

      const quality = classifyPinQuality(ver);
      const resolvedSha = /^[0-9a-f]{40}$/i.test(ver) ? ver : undefined;

      const entry: WorkflowActionRef = {
        workflow_file: rel,
        action_ref: ref,
        pinned_version: ver,
        pin_quality: quality,
      };
      if (resolvedSha) entry.resolved_sha = resolvedSha;

      const [owner, name] = ref.split('/');
      if (opts?.resolveShas && !resolvedSha && owner && name &&
          ref.split('/').every(isGitHubSegment) && ver.split('/').every(isGitHubSegment)) {
        pendingLookups.push({ entry, repo: owner + '/' + name, ver });
      }

      refs.push(entry);
    }

    const usesMentions = (content.match(/^\s*-?\s*uses:/gm) ?? []).length;
    if (usesMentions > matchedInFile) {
      console.error(
        `[build-health] ${rel}: partially parsed — ${usesMentions} \`uses:\` line(s) present but only ${matchedInFile} structured by the regex; some action pins may be unrecorded`,
      );
    }
  }

  if (pendingLookups.length > 0) {
    const getSha = (repo: string, ver: string): Promise<string | null> => {
      const key = `${repo}@${ver}`;
      let promise = cache.shas.get(key);
      if (!promise) {
        promise = resolveActionSha(repo, encodeURIComponent(ver));
        cache.shas.set(key, promise);
      }
      return promise;
    };
    const getPublisher = (repo: string): Promise<boolean | null> => {
      let promise = cache.publishers.get(repo);
      if (!promise) {
        promise = probeImmutablePublisher(repo);
        cache.publishers.set(repo, promise);
      }
      return promise;
    };

    await mapWithConcurrency(
      pendingLookups,
      opts?.concurrency ?? DEFAULT_SYNC_CONCURRENCY,
      async ({ entry, repo, ver }) => {
        const [sha, immutable] = await Promise.all([getSha(repo, ver), getPublisher(repo)]);
        if (sha) entry.resolved_sha = sha;
        if (immutable != null) entry.immutable_publisher = immutable;
      },
    );
  }

  return refs;
}

/**
 * Classify a pinned ref into one of the PIN_QUALITIES values. Per
 * OpenSSF 2024: SHA is the only immutable reference. immutable-semver
 * is conditional on publisher Immutable Releases opt-in (probed
 * separately) — at classification time we conservatively report
 * mutable-semver, and the caller upgrades when the probe says yes.
 */
function classifyPinQuality(ref: string): PinQuality {
  if (/^[0-9a-f]{40}$/i.test(ref)) return 'sha';
  if (/^v?\d+\.\d+\.\d+(-[A-Za-z0-9.+-]+)?$/.test(ref)) return 'mutable-semver';
  if (/^v?\d+$/.test(ref)) return 'major';
  // Anything else — main, master, dev, my-branch, latest — is a branch.
  return 'branch';
}

/**
 * Resolve `owner/repo@ref` to a 40-char SHA via `gh api
 * repos/<owner>/<repo>/commits/<ref> --jq .sha`. Returns null on any
 * failure (gh missing, auth absent, ref not found). Best-effort only.
 */
async function resolveActionSha(actionRef: string, ref: string): Promise<string | null> {
  try {
    const { stdout: raw } = await execFileAsync(
      'gh',
      ['api', `repos/${actionRef}/commits/${ref}`, '--jq', '.sha'],
      {
        timeout: 15000,
        maxBuffer: 1 * 1024 * 1024,
      }
    );
    const sha = raw.trim();
    return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
  } catch {
    return null;
  }
}

async function probeImmutablePublisher(actionRef: string): Promise<boolean | null> {
  try {
    const { stdout: raw } = await execFileAsync(
      'gh',
      ['api', `repos/${actionRef}/releases/latest`, '--jq', '.immutable'],
      {
        timeout: 15000,
        maxBuffer: 1 * 1024 * 1024,
      }
    );
    const v = raw.trim();
    if (v === 'true') return true;
    if (v === 'false') return false;
    return null;
  } catch {
    return null;
  }
}

// ─── CI status ──────────────────────────────────────────────────────────────

/**
 * Pull the last 10 main-branch runs via `gh run list` and derive
 * pass_rate + consecutive_failures + runs_in_last_30d.
 *
 * Per Memon 2017 (ICSE-SEIP, "Taming Google-Scale Continuous Testing"):
 * 84% of pass→fail transitions at Google are flake. Single red is
 * meaningless — we report status='failing' only when the most-recent
 * run is failing AND consecutive_failures >= 2.
 *
 * Per Khanan 2024 (arXiv:2402.09651): 17% of Atlassian main-branch
 * builds fail, ~25% of those are flake. The pass_rate_last_10 metric
 * is the signal worth alerting on (Rehman 2023, arXiv:2308.10078:
 * 58% of retried failed builds were real failures).
 *
 * Per OSSF Scorecard CI-recently: stale (>30 days no runs) is its own
 * health category — captured via runs_in_last_30d so the renderer
 * can distinguish "passing" from "passing but the CI never runs."
 *
 * Per DORA 2024: elite-tier change-failure rate is 0-15%. We use a
 * pass_rate_last_10 < 0.7 threshold for red so the renderer aligns
 * with the elite-tier industry standard.
 *
 * Per Beyer 2016 (SRE Book Ch.6): "if a page merely merits a robotic
 * response, it shouldn't be a page" — hence consecutive_failures, not
 * single-red alerting.
 */
export async function syncCiStatus(
  owner: string,
  repo: string,
  opts?: { retry?: RetryOptions }
): Promise<CiStatusResult> {
  if (!owner || !repo || !isGitHubSegment(owner) || !isGitHubSegment(repo)) return { status: 'unknown' };

  let raw: string;
  try {
    const outcome = await withTransientRetry(
      async () => {
        const out = await execFileAsync(
          'gh',
          [
            'run', 'list',
            '--repo', `${owner}/${repo}`,
            '--branch', 'main',
            '--limit', '10',
            '--json', 'conclusion,startedAt,url,headBranch,status',
          ],
          {
            timeout: 30000,
            maxBuffer: 2 * 1024 * 1024,
          }
        );
        return out.stdout;
      },
      opts?.retry,
    );
    if (!outcome.ok) {
      console.error(
        `syncCiStatus: gh run list ${owner}/${repo}: transient failure after ${outcome.attempts} attempts: ${outcome.lastError}`
      );
      return { status: 'unknown', transient: true };
    }
    raw = outcome.value as string;
  } catch (e: unknown) {
    const msg = (e as Error)?.message ?? String(e);
    console.error(`syncCiStatus: gh run list ${owner}/${repo}: ${msg}`);
    return { status: 'unknown' };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { status: 'unknown' };
  }
  if (!Array.isArray(parsed) || parsed.length === 0) {
    return { status: 'no_workflow' };
  }

  interface RunEntry { conclusion?: unknown; startedAt?: unknown; url?: unknown; status?: unknown }
  const runs = parsed as RunEntry[];

  // Filter out cancelled/in-progress for pass_rate denominator —
  // per Memon 2017, cancellations are operational, not signal.
  const decisive = runs.filter(r => {
    const c = typeof r.conclusion === 'string' ? r.conclusion : null;
    return c && c !== 'cancelled' && c !== 'skipped';
  });
  const successes = decisive.filter(r => r.conclusion === 'success').length;
  const passRate = decisive.length > 0 ? successes / decisive.length : 0;

  // Consecutive failures from most recent. Stop at the first
  // non-failing decisive run; cancelled runs are skipped (they
  // don't reset the streak per Rehman 2023).
  let consecFails = 0;
  for (const r of runs) {
    const c = typeof r.conclusion === 'string' ? r.conclusion : null;
    if (!c || c === 'cancelled' || c === 'skipped') continue;
    if (c === 'success') break;
    consecFails++;
  }

  // Runs in last 30 days for OSSF Scorecard-style staleness signal.
  const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
  const runs30d = runs.filter(r =>
    typeof r.startedAt === 'string' && r.startedAt >= thirtyDaysAgo
  ).length;

  const latest = runs[0];
  const latestConclusion = typeof latest?.conclusion === 'string' ? latest.conclusion : null;
  const latestStartedAt = typeof latest?.startedAt === 'string' ? latest.startedAt : undefined;
  const latestUrl = typeof latest?.url === 'string' ? latest.url : undefined;

  // Status derivation per Memon 2017 + DORA 2024:
  //   - passing: latest decisive run is success
  //   - failing: latest decisive is non-success AND consecutive >= 2
  //              (single red is flake territory per 84% finding)
  //   - unknown: latest is in-progress or only cancellations
  let status: CiStatusResult['status'];
  if (latestConclusion === 'success') {
    status = 'passing';
  } else if (latestConclusion && consecFails >= 2) {
    status = 'failing';
  } else {
    status = 'unknown';
  }

  return {
    status,
    run_at: latestStartedAt,
    url: latestUrl,
    pass_rate_last_10: passRate,
    consecutive_failures: consecFails,
    runs_in_last_30d: runs30d,
  };
}

// ─── workflow permissions ───────────────────────────────────────────────────

/**
 * Scan workflow YAML for top-level `permissions:` blocks. Returns one
 * entry per workflow file; permissions_json is one of:
 *   - the JSON object of a block-form map (`permissions:` then indented
 *     `scope: level` lines)
 *   - the JSON object of an inline FLOW-MAPPING (`permissions: { contents:
 *     read }`) — sync-A-005 normalizes this to the SAME object shape as
 *     the block form so the two serialize identically
 *   - a JSON string for an inline keyword (`read-all` / `write-all` /
 *     `read`), which has no key:value structure
 *   - the literal "default" when no permissions: appears at the workflow
 *     root
 *
 * Consumers distinguish the object cases from the scalar cases by the
 * parsed type (object vs string).
 *
 * Per Beyer 2016 (SRE Workbook Ch.5, "Alerting on SLOs"): blast radius
 * is the load-bearing variable when scoring compound risk. A repo with
 * all SHA-pinned actions but no permissions: block is still exposed
 * if any action gets compromised (token defaults to repo-wide write).
 */
export function scanWorkflowPermissions(localPath: string): WorkflowPermissionsScan[] {
  if (!localPath || !existsSync(localPath)) return [];
  const workflowsDir = join(localPath, '.github', 'workflows');
  if (!existsSync(workflowsDir)) return [];

  let files: string[];
  try {
    files = readdirSync(workflowsDir);
  } catch {
    return [];
  }

  const results: WorkflowPermissionsScan[] = [];
  for (const f of files) {
    if (!/\.ya?ml$/i.test(f)) continue;
    const rel = `.github/workflows/${f}`;
    const full = join(workflowsDir, f);
    let content: string;
    try {
      content = readFileSync(full, 'utf-8');
    } catch {
      continue;
    }

    // Top-level `permissions:` is at column 0. We detect it by matching
    // ^permissions:[ \t]*<rest>$ in multi-line mode — using [ \t] (not
    // \s) so the matcher does NOT cross newlines and grab the next
    // line's content. \s matches \n which would otherwise eat the
    // separator and miscapture the first scope key as the inline value.
    const match = content.match(/^permissions:[ \t]*(.*)$/m);
    if (!match) {
      results.push({ workflow_file: rel, permissions_json: 'default' });
      continue;
    }

    const rest = match[1].trim();
    if (rest === '' || rest === '|' || rest === '>-') {
      // Block form — collect indented lines until we hit a non-indented
      // top-level key. Build the JSON object from the captured pairs.
      const startIdx = content.indexOf(match[0]) + match[0].length;
      const after = content.slice(startIdx).split(/\r?\n/);
      const obj: Record<string, string> = {};
      let indentedLines = 0;
      for (const line of after) {
        if (line.trim() === '') continue;
        // Top-level key (no leading whitespace) ends the block.
        if (/^\S/.test(line)) break;
        indentedLines++;
        const kv = line.trim().match(/^([\w-]+):\s*(.+)$/);
        if (kv) obj[kv[1]] = kv[2].trim();
      }
      // SYNC-PH-07: if the block had indented body lines but NONE parsed into
      // scope:level pairs, the hand-rolled regex mis-read an exotic YAML form.
      // We don't add a YAML parser this wave — just surface the partial parse
      // on stderr so the silent zero-scope result is triageable.
      if (indentedLines > 0 && Object.keys(obj).length === 0) {
        console.error(
          `[build-health] ${rel}: partially parsed — block-form permissions: had ${indentedLines} indented line(s) but no scope:level pair could be structured`,
        );
      }
      results.push({ workflow_file: rel, permissions_json: JSON.stringify(obj) });
    } else if (rest.startsWith('{') && rest.endsWith('}')) {
      // sync-A-005: inline FLOW-MAPPING form — `permissions: { contents:
      // read, id-token: write }`. Parse its key:value pairs into the SAME
      // Record<string,string> shape the block branch produces, so a flow
      // map and an equivalent block map serialize identically. Storing the
      // raw `{ ... }` string (JSON.stringify(rest)) double-encoded it
      // relative to the block form and broke any consumer that
      // JSON.parse'd one shape but not the other.
      const inner = rest.slice(1, -1);
      const obj: Record<string, string> = {};
      for (const pair of inner.split(',')) {
        const kv = pair.trim().match(/^([\w-]+):\s*(.+)$/);
        if (kv) obj[kv[1]] = kv[2].trim();
      }
      // SYNC-PH-07: a non-empty flow body that produced zero pairs means the
      // regex couldn't structure it — surface the partial parse on stderr.
      if (inner.trim() !== '' && Object.keys(obj).length === 0) {
        console.error(
          `[build-health] ${rel}: partially parsed — inline flow-mapping permissions: had content but no scope:level pair could be structured`,
        );
      }
      results.push({ workflow_file: rel, permissions_json: JSON.stringify(obj) });
    } else {
      // Inline KEYWORD form: `permissions: read-all` / `write-all` /
      // `read` — a scalar with no key:value structure. Store it as a JSON
      // string; consumers distinguish object-vs-string by the parsed type.
      results.push({ workflow_file: rel, permissions_json: JSON.stringify(rest) });
    }
  }
  return results;
}

// ─── observed toolchain ─────────────────────────────────────────────────────

/**
 * Shell out to runtime CLIs to observe the active toolchain version on
 * THIS rig for the repo at localPath. Per JetBrains 2025: drift =
 * declared (repos.toolchain_pin) - observed (this function's output).
 *
 * We only probe tools that resolve on PATH — missing CLIs are silently
 * skipped (no false-positive drift). For Node we run `node --version`
 * in localPath because per-project tools (volta/asdf/mise) can switch
 * versions based on cwd. The other CLIs follow the same cwd contract
 * for consistency.
 */
export async function observeToolchain(
  localPath: string,
  _rigId: string
): Promise<ObservedToolchainEntry[]> {
  if (!localPath || !existsSync(localPath)) return [];

  const [node, tsc, pyPrimary, rust] = await Promise.all([
    runVersion('node', ['--version'], localPath),
    runVersion('npx', ['--no-install', 'tsc', '--version'], localPath),
    runVersion('python', ['--version'], localPath),
    runVersion('rustc', ['--version'], localPath),
  ]);
  const py = pyPrimary ?? await runVersion('python3', ['--version'], localPath);

  const entries: ObservedToolchainEntry[] = [];
  if (node) entries.push({ tool: 'node', observed_version: stripV(node) });
  if (tsc) {
    const m = tsc.match(/(\d+\.\d+\.\d+)/);
    if (m) entries.push({ tool: 'typescript', observed_version: m[1] });
  }
  if (py) {
    const m = py.match(/(\d+\.\d+\.\d+)/);
    if (m) entries.push({ tool: 'python', observed_version: m[1] });
  }
  if (rust) {
    const m = rust.match(/(\d+\.\d+\.\d+)/);
    if (m) entries.push({ tool: 'rust', observed_version: m[1] });
  }

  return entries;
}

async function runVersion(cmd: string, args: string[], cwd: string): Promise<string | null> {
  try {
    const { stdout: raw } = await execFileAsync(cmd, args, {
      cwd,
      timeout: 10000,
      maxBuffer: 256 * 1024,
      shell: needsShellFor(cmd),
    });
    return raw.trim() || null;
  } catch {
    return null;
  }
}

function stripV(s: string): string {
  return s.replace(/^v/, '');
}

// ─── Orchestrator ───────────────────────────────────────────────────────────

export interface SyncBuildHealthSummary {
  updated: string[];
  errors: string[];
}

export interface RepoForBuildHealth {
  slug?: string | null;
  owner?: string | null;
  name?: string | null;
  local_path?: string | null;
}

/**
 * Per-repo build-health sync orchestrator. Runs every applicable
 * worker, stamps the results, and returns a summary listing which
 * sub-syncs landed and which errored.
 *
 * Order matters: we capture deltas with appendDepAuditHistory (which
 * also projects to repo_dep_audit_state), then upsert workflow data
 * (one row per action / one row per workflow file for permissions),
 * then CI status, then per-rig toolchain observation (only when a
 * rigId was provided).
 *
 * Per Tidelift 2024: 62% of OSS maintainers overwhelmed by dep
 * notifications. The orchestrator NEVER throws — every worker error
 * lands in `errors[]` so a noisy partial result is preserved instead
 * of crashing the portfolio walk.
 */
export async function syncBuildHealthForRepo(
  repo_id: number,
  repo: RepoForBuildHealth,
  opts?: { rigId?: string; omitDev?: boolean; resolveShas?: boolean; actionCache?: WorkflowActionCache }
): Promise<SyncBuildHealthSummary> {
  const updated: string[] = [];
  const errors: string[] = [];
  const localPath = repo.local_path ?? null;

  // Phase 1: run all external subprocess/network/filesystem scans concurrently
  // OUTSIDE SQLite transactions so database locks are never held across awaits.
  const [auditResult, actionsResult, permsResult, ciResult, toolchainResult] = await Promise.all([
    localPath
      ? syncNpmAudit(localPath, { omitDev: opts?.omitDev })
          .then((value) => ({ ok: true as const, value }))
          .catch((e: unknown) => ({ ok: false as const, error: (e as Error)?.message ?? String(e) }))
      : Promise.resolve({ ok: true as const, value: null }),
    localPath
      ? scanWorkflowActions(localPath, { resolveShas: opts?.resolveShas, cache: opts?.actionCache })
          .then((value) => ({ ok: true as const, value }))
          .catch((e: unknown) => ({ ok: false as const, error: (e as Error)?.message ?? String(e) }))
      : Promise.resolve({ ok: true as const, value: [] as WorkflowActionRef[] }),
    localPath
      ? Promise.resolve()
          .then(() => ({ ok: true as const, value: scanWorkflowPermissions(localPath) }))
          .catch((e: unknown) => ({ ok: false as const, error: (e as Error)?.message ?? String(e) }))
      : Promise.resolve({ ok: true as const, value: [] as WorkflowPermissionsScan[] }),
    repo.owner && repo.name
      ? syncCiStatus(repo.owner, repo.name)
          .then((value) => ({ ok: true as const, value }))
          .catch((e: unknown) => ({ ok: false as const, error: (e as Error)?.message ?? String(e) }))
      : Promise.resolve({ ok: true as const, value: null }),
    localPath && opts?.rigId
      ? observeToolchain(localPath, opts.rigId)
          .then((value) => ({ ok: true as const, value }))
          .catch((e: unknown) => ({ ok: false as const, error: (e as Error)?.message ?? String(e) }))
      : Promise.resolve({ ok: true as const, value: [] as ObservedToolchainEntry[] }),
  ]);

  const db = getDb();

  // Phase 2: persist each stage in a short synchronous SQLite transaction while
  // preserving per-stage error isolation.

  // 1. npm audit + history snapshot
  if (!auditResult.ok) {
    errors.push(`dep_audit: ${auditResult.error}`);
  } else if (auditResult.value) {
    const audit = auditResult.value;
    try {
      appendDepAuditHistory({
        repo_id,
        severity_critical: audit.critical,
        severity_high: audit.high,
        severity_moderate: audit.moderate,
        severity_low: audit.low,
        critical_cve_ids: audit.critical_cve_ids,
        high_cve_ids: audit.high_cve_ids,
        audit_omit_dev: audit.audit_omit_dev,
        tool: 'npm_audit',
      });
      updated.push('dep_audit');
    } catch (e: unknown) {
      errors.push(`dep_audit: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  // 2. workflow actions
  if (!actionsResult.ok) {
    errors.push(`workflow_actions: ${actionsResult.error}`);
  } else if (actionsResult.value.length > 0) {
    const actions = actionsResult.value;
    try {
      db.transaction(() => {
        for (const a of actions) {
          upsertWorkflowAction({
            repo_id,
            workflow_file: a.workflow_file,
            action_ref: a.action_ref,
            pinned_version: a.pinned_version,
            resolved_sha: a.resolved_sha,
            pin_quality: a.pin_quality,
            immutable_publisher: a.immutable_publisher,
          });
        }
      })();
      updated.push(`workflow_actions(${actions.length})`);
    } catch (e: unknown) {
      errors.push(`workflow_actions: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  // 3. workflow permissions
  if (!permsResult.ok) {
    errors.push(`workflow_permissions: ${permsResult.error}`);
  } else if (permsResult.value.length > 0) {
    const perms = permsResult.value;
    try {
      db.transaction(() => {
        for (const p of perms) {
          upsertWorkflowPermissions({
            repo_id,
            workflow_file: p.workflow_file,
            permissions_json: p.permissions_json,
          });
        }
      })();
      updated.push(`workflow_permissions(${perms.length})`);
    } catch (e: unknown) {
      errors.push(`workflow_permissions: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  // 4. CI status + facts
  if (!ciResult.ok) {
    errors.push(`ci_status: ${ciResult.error}`);
  } else if (ciResult.value) {
    const ci = ciResult.value;
    try {
      db.transaction(() => {
        setRepoCiStatus(repo_id, {
          status: ci.status,
          run_at: ci.run_at ?? null,
          url: ci.url ?? null,
        });
        if (ci.pass_rate_last_10 !== undefined) {
          upsertFact(repo_id, 'ci', 'pass_rate_last_10', String(ci.pass_rate_last_10), 'detected', 'gh_run_list');
        }
        if (ci.consecutive_failures !== undefined) {
          upsertFact(repo_id, 'ci', 'consecutive_failures', String(ci.consecutive_failures), 'detected', 'gh_run_list');
        }
        if (ci.runs_in_last_30d !== undefined) {
          upsertFact(repo_id, 'ci', 'runs_in_last_30d', String(ci.runs_in_last_30d), 'detected', 'gh_run_list');
        }
      })();
      updated.push(`ci_status(${ci.status})`);
    } catch (e: unknown) {
      errors.push(`ci_status: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  // 5. observed toolchain
  if (!toolchainResult.ok) {
    errors.push(`toolchain: ${toolchainResult.error}`);
  } else if (toolchainResult.value.length > 0 && opts?.rigId) {
    const observed = toolchainResult.value;
    const rigId = opts.rigId;
    try {
      db.transaction(() => {
        for (const o of observed) {
          upsertObservedToolchain({
            repo_id,
            rig_id: rigId,
            tool: o.tool,
            observed_version: o.observed_version,
          });
        }
      })();
      updated.push(`toolchain(${observed.length})`);
    } catch (e: unknown) {
      errors.push(`toolchain: ${(e as Error)?.message ?? String(e)}`);
    }
  }

  return { updated, errors };
}
