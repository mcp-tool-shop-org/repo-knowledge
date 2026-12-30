/**
 * GitHub sync — pulls repo metadata, topics, releases, and languages via gh CLI.
 */
import { reportFailure } from './report.js';
import { execFileAsync, mapWithConcurrency, DEFAULT_SYNC_CONCURRENCY } from './concurrency.js';
import {
  upsertRepo, upsertRelease, setTopics, upsertFact, getDb,
  // FT-5: listing-absence → lifecycle_status='archived' + warning note.
  // (NOT an individual 404 probe — sync-A-001: the candidate merely
  // failed to appear in `gh repo list`.) Uses the existing FT-1 archiver
  // helper so the lifecycle column + deprecated_at are bumped in one place.
  archiveRepoBySlug, upsertNote,
} from '../db/init.js';
import { queryAll } from '../db/row-decoders.js';

/**
 * Validate a GitHub owner or repository name shape.
 *
 * GitHub usernames + org names + repo names allow alphanumerics, hyphens,
 * underscores, and dots. We reject anything else BEFORE it reaches the
 * `gh` CLI's argv — execFileSync already prevents shell-substitution
 * injection because no shell is spawned, but a malformed name (e.g.
 * containing whitespace or `;`) can still produce surprising gh errors
 * that look like the tool failed when really the input was wrong.
 *
 * Reject empty strings up-front: gh accepts them but produces unhelpful
 * "No such repo" output that masks the real cause.
 */
export function validateGhIdentifier(value: string, kind: 'owner' | 'name'): void {
  if (!value || typeof value !== 'string') {
    throw new Error(`GitHub ${kind} is required (got: ${JSON.stringify(value)})`);
  }
  if (!isGitHubSegment(value)) {
    throw new Error(
      `Invalid GitHub ${kind}: ${JSON.stringify(value)} — only A-Z, a-z, 0-9, ".", "-", "_" allowed`
    );
  }
}

export function isGitHubSegment(value: string): boolean {
  return /^[A-Za-z0-9_.][A-Za-z0-9_.-]*$/.test(value) && value !== '.' && value !== '..';
}

export interface GitHubRepo {
  owner: string;
  name: string;
  github_url: string | null;
  description: string | null;
  visibility: string;
  archived: boolean;
  is_fork: boolean;
  default_branch: string;
  stars: number;
  forks: number;
  open_issues: number;
  license: string | null;
  topics: string[];
  primary_language: string | null;
  languages: Record<string, number>;
  created_at: string | null;
  updated_at: string | null;
  pushed_at: string | null;
}

export interface GitHubSyncOptions {
  errors?: string[];
  limit?: number;
  includeReleases?: boolean;
  includeForks?: boolean;
  /** Bounded worker concurrency for owner/release fetches (default 4). */
  concurrency?: number;
  pruneVanished?: boolean;
}

export interface GitHubSyncResult {
  synced: number;
  skipped: number;
  errors: string[];
  /**
   * Slugs that were active before this sync but absent from the listing.
   * Always populated (detection runs regardless of pruneVanished); when
   * pruneVanished is false these were NOT archived — the caller surfaces
   * them as a warning so the operator can investigate or re-run with the flag.
   */
  vanished: string[];
}

export interface ReleaseInfo {
  tag: string;
  title: string;
  body: string;
  prerelease: boolean;
  published_at: string;
}

/**
 * Fetch all repos for an owner (org or user) from GitHub.
 */
export async function fetchGitHubRepos(owner: string, opts: GitHubSyncOptions = {}): Promise<GitHubRepo[]> {
  const limit = opts.limit || 200;

  // GraphQL quoting doesn't work reliably on Windows; go straight to the simpler approach
  return fetchGitHubReposSimple(owner, limit, opts.errors);
}

/**
 * Simple fallback using gh repo list.
 *
 * F-DB-003: switched from execSync (which interpolates argv into a shell
 * command string) to execFileSync (which passes argv directly to the
 * spawned process with no shell). Combined with validateGhIdentifier on
 * the owner, this closes the command-injection surface even if a caller
 * passes an attacker-controlled owner string.
 */
interface GhRepoJson {
  name: string;
  owner?: { login?: string };
  url?: string;
  description?: string;
  isPrivate?: boolean;
  isArchived?: boolean;
  isFork?: boolean;
  defaultBranchRef?: { name?: string };
  stargazerCount?: number;
  forkCount?: number;
  licenseInfo?: { spdxId?: string; key?: string };
  repositoryTopics?: Array<string | { name: string }>;
  primaryLanguage?: { name?: string };
  createdAt?: string;
  updatedAt?: string;
  pushedAt?: string;
}

async function fetchGitHubReposSimple(owner: string, limit: number, errors?: string[]): Promise<GitHubRepo[]> {
  validateGhIdentifier(owner, 'owner');

  const args = [
    'repo', 'list', owner,
    '--limit', String(limit),
    '--json', 'name,owner,description,url,isArchived,isPrivate,isFork,defaultBranchRef,stargazerCount,forkCount,createdAt,updatedAt,pushedAt,primaryLanguage,repositoryTopics,licenseInfo',
  ];

  let result: string;
  try {
    const out = await execFileAsync('gh', args, {
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60000,
    });
    result = out.stdout;
  } catch (e: unknown) {
    reportFailure(errors, `Failed to fetch repos for ${owner}: ${(e as Error).message}`);
    return [];
  }

  // F-DB-017: gh can return malformed JSON if the network blips or the
  // CLI errored partway. Guard the parse so we degrade to "no repos" with
  // a clear stderr message instead of crashing the sync.
  let repos: GhRepoJson[];
  try {
    const parsed = JSON.parse(result);
    if (!Array.isArray(parsed)) {
      reportFailure(errors, `Failed to parse repos for ${owner}: expected array, got ${typeof parsed}`);
      return [];
    }
    repos = parsed as GhRepoJson[];
  } catch (e: unknown) {
    reportFailure(errors, `Failed to parse repos JSON for ${owner}: ${(e as Error).message}`);
    return [];
  }

  return repos.map(r => ({
    owner: r.owner?.login || owner,
    name: r.name,
    github_url: r.url || null,
    description: r.description || null,
    visibility: r.isPrivate ? 'private' : 'public',
    archived: r.isArchived || false,
    is_fork: r.isFork || false,
    default_branch: r.defaultBranchRef?.name || 'main',
    stars: r.stargazerCount || 0,
    forks: r.forkCount || 0,
    open_issues: 0,
    license: r.licenseInfo?.spdxId || r.licenseInfo?.key || null,
    topics: (r.repositoryTopics || []).map((t) => typeof t === 'string' ? t : t.name),
    primary_language: r.primaryLanguage?.name || null,
    languages: {},
    created_at: r.createdAt || null,
    updated_at: r.updatedAt || null,
    pushed_at: r.pushedAt || null,
  }));
}

/**
 * Fetch releases for a specific repo.
 *
 * F-DB-003: same command-injection-avoidance fix as fetchGitHubReposSimple.
 * The owner + name are now passed as discrete argv entries; the API path
 * is built locally AFTER validation so a malicious owner can't escape into
 * `--header` or other gh flags.
 *
 * F-DB-018: parse releases line by line with per-line try/catch so a
 * single malformed JSON line doesn't drop the entire release history.
 * The outer catch now warns to stderr instead of silently returning [].
 */
export async function fetchReleases(owner: string, name: string, errors?: string[]): Promise<ReleaseInfo[]> {
  try {
    validateGhIdentifier(owner, 'owner');
    validateGhIdentifier(name, 'name');

    const apiPath = `repos/${owner}/${name}/releases`;
    const args = [
      'api', apiPath,
      '--jq', '.[] | {tag_name, name, body, prerelease, published_at}',
    ];
    const { stdout: result } = await execFileAsync('gh', args, {
      maxBuffer: 5 * 1024 * 1024,
      timeout: 30000,
    });
    if (!result.trim()) return [];

    // gh --jq outputs one JSON object per line. Per-line try/catch so a
    // single malformed line doesn't drop the whole release list.
    const releases: ReleaseInfo[] = [];
    for (const line of result.trim().split('\n')) {
      try {
        const r = JSON.parse(line);
        releases.push({
          tag: r.tag_name,
          title: r.name,
          body: r.body,
          prerelease: r.prerelease,
          published_at: r.published_at,
        });
      } catch (e: unknown) {
        reportFailure(errors, `Skipped malformed release JSON line for ${owner}/${name}: ${(e as Error).message}`);
        continue;
      }
    }
    return releases;
  } catch (e: unknown) {
    reportFailure(errors, `Failed to fetch releases for ${owner}/${name}: ${(e as Error).message}`);
    return [];
  }
}

interface PriorActiveRepo {
  id: number;
  slug: string;          // original casing, for storage/display
  visibility: string | null;
}

/**
 * FT-5: snapshot the set of (owner, name) slugs for previously-active
 * repos under the given owner. Used to compute the "vanished from
 * GitHub" diff after the sync: previously-active minus seen-this-sync
 * is the candidate-archived set.
 *
 * We deliberately scope by owner, not by the whole DB, because a sync
 * targeting one org should never archive repos the OPERATOR didn't ask
 * to sync. Joining across orgs would risk archiving a competitor's
 * mirror just because we didn't fetch their org this round.
 *
 * sync-A-004: keyed by the LOWERCASED slug because GitHub identity is
 * case-insensitive — a casing mismatch between the stored slug and the
 * fetched one (Org/Repo vs org/repo) must NOT be read as "vanished."
 * The map VALUE keeps the original-cased slug for storage/display.
 *
 * sync-A-001 / sync-A-006: we also carry `visibility` so the archiver
 * can refuse to soft-archive a repo whose last-recorded visibility was
 * private. An under-scoped token (missing the `repo` scope) returns only
 * public repos and silently omits private ones; archiving those would
 * stamp a live private repo "may be deleted."
 *
 * Returns a Map<lowercased-slug, PriorActiveRepo> so the post-sync
 * archiver doesn't have to re-query.
 */
function snapshotActiveSlugsByOwner(owner: string): Map<string, PriorActiveRepo> {
  const db = getDb();
  const cols = queryAll<{ name: string }>(db, 'PRAGMA table_info(repos)');
  const hasLifecycle = cols.some(c => c.name === 'lifecycle_status');
  const sql = hasLifecycle
    ? `SELECT id, slug, visibility FROM repos WHERE owner = ? AND coalesce(lifecycle_status, 'active') = 'active'`
    : `SELECT id, slug, visibility FROM repos WHERE owner = ? AND coalesce(status, 'active') = 'active'`;
  const rows = queryAll<{ id: number; slug: string; visibility: string | null }>(db, sql, [owner]);
  const m = new Map<string, PriorActiveRepo>();
  for (const r of rows) m.set(r.slug.toLowerCase(), { id: r.id, slug: r.slug, visibility: r.visibility });
  return m;
}

/**
 * FT-5: archive a vanished repo + add a warning note explaining why.
 *
 * Soft-archive (lifecycle_status='archived' via archiveRepoBySlug) so
 * the operator can re-discover the row + decide whether to run `rk
 * delete <slug>` for the hard cleanup. The note is the audit trail —
 * it surfaces in `rk show <slug>` and in FTS so the operator can find
 * "what disappeared from GitHub" weeks later.
 *
 * sync-A-001: the candidate was NOT individually 404-probed — it merely
 * failed to appear in the owner-level `gh repo list`. That can happen
 * for a deleted repo, a renamed repo, a transferred repo, or (most
 * dangerously) one omitted because the token's scope didn't cover it.
 * So the note no longer asserts "GitHub returned 404 … may be deleted";
 * it states only what we actually observed (absent from the listing)
 * and leaves the cause open.
 */
function archiveVanishedRepo(slug: string, repoId: number, owner: string, name: string): void {
  archiveRepoBySlug(slug, { reason: 'absent-from-gh-listing-during-sync' });
  const now = new Date().toISOString();
  const note = `Not present in GitHub's repo listing for ${owner} at ${now}; was previously active. Possible causes: deleted, renamed, transferred, made private, or omitted by an under-scoped token. Confirm with \`gh repo view ${slug}\` before running \`rk delete ${slug}\`.`;
  upsertNote(
    repoId,
    'warning',
    `GitHub listing absence — ${owner}/${name}`,
    note,
    'sync-github'
  );
}

/**
 * Sync all repos for given owners into the database.
 *
 * FT-5: when a previously-active repo is not present in this sync's fetch
 * results (the owner-level `gh repo list` no longer includes it), it is a
 * VANISHED candidate. A routine sync only DETECTS and reports these (in
 * `result.vanished`); it archives them (`lifecycle_status='archived'`) ONLY
 * when `opts.pruneVanished` is set.
 *
 * Why archival is opt-in (sync-A-006, deepened): listing-absence is an
 * AMBIGUOUS signal. `gh repo list` with a token lacking `repo` scope omits
 * private repos exactly the way it omits deleted ones, and GitHub returns 404
 * (not 403) for a private repo you can't see, so even a per-candidate probe
 * can't tell them apart. The `repos.visibility` column is not a reliable
 * discriminator either — local-scanned repos default to 'public'. So a routine
 * `rk sync` must never mutate lifecycle state on absence alone; the operator
 * opts in with `--prune-vanished` to assert a complete, fully-scoped view.
 *
 * Detection guards (always applied):
 *  - we only treat repos as vanished when the owner's fetch produced AT LEAST
 *    ONE successful repo entry. If the entire owner-level fetch failed (rate
 *    limit, network blip, auth missing), fetchGitHubRepos returns []; we treat
 *    that as "no signal" rather than "everything vanished."
 *  - sync-A-004: seen/snapshot membership is compared case-insensitively
 *    because GitHub identity is case-insensitive — Org/Repo and org/repo are
 *    the same repo and a casing skew must not look like a vanish.
 * Under --prune-vanished, a row recorded as private is still never archived
 * (defense-in-depth), and the warning note states only the observed fact.
 */
export async function syncGitHub(owners: string[], opts: GitHubSyncOptions = {}): Promise<GitHubSyncResult> {
  const results: GitHubSyncResult = { synced: 0, skipped: 0, errors: [], vanished: [] };
  const concurrency = opts.concurrency ?? DEFAULT_SYNC_CONCURRENCY;

  // Fetch owner listings with bounded concurrency outside SQLite transactions.
  const ownerPayloads = await mapWithConcurrency(owners, concurrency, async (owner) => {
    console.error(`Syncing ${owner}...`);
    const priorActive = snapshotActiveSlugsByOwner(owner);
    const repos = await fetchGitHubRepos(owner, { ...opts, errors: results.errors });
    return { owner, priorActive, repos };
  });

  const effectiveLimit = opts.limit || 200;

  for (const { owner, priorActive, repos } of ownerPayloads) {
    const seenSlugs = new Set<string>();
    const listingTruncated = repos.length >= effectiveLimit;

    // Partition forks vs repos to ingest; fetch releases concurrently outside
    // SQLite write locks when includeReleases is enabled.
    const toIngest: GitHubRepo[] = [];
    for (const repo of repos) {
      if (repo.is_fork && !opts.includeForks) {
        results.skipped++;
      } else {
        toIngest.push(repo);
      }
    }

    const releasesList: ReleaseInfo[][] = opts.includeReleases
      ? await mapWithConcurrency(toIngest, concurrency, (repo) => fetchReleases(repo.owner, repo.name, results.errors))
      : toIngest.map(() => []);

    for (let i = 0; i < toIngest.length; i++) {
      const repo = toIngest[i];
      const releases = releasesList[i];
      seenSlugs.add(`${repo.owner}/${repo.name}`.toLowerCase());
      try {
        const db = getDb();
        const tx = db.transaction(() => {
          const repoId = upsertRepo(repo);

          if (repo.topics?.length) {
            setTopics(repoId, repo.topics, 'github');
          }

          if (repo.primary_language) {
            upsertFact(repoId, 'language', 'primary', repo.primary_language, 'detected');
          }
          if (repo.languages) {
            for (const [lang, bytes] of Object.entries(repo.languages)) {
              upsertFact(repoId, 'language', lang, String(bytes), 'detected');
            }
          }

          for (const rel of releases) {
            upsertRelease(repoId, rel);
          }
        });
        tx();

        results.synced++;
        process.stderr.write('.');
      } catch (e: unknown) {
        results.errors.push(`${repo.owner}/${repo.name}: ${(e as Error).message}`);
      }
    }
    console.error();

    const pruneForOwner = (opts.pruneVanished ?? false) && !listingTruncated;
    if (opts.pruneVanished && listingTruncated) {
      console.error(
        `  ⚠ ${owner}: fetched ${repos.length} repos — exactly the --limit cap, so the listing is likely TRUNCATED. ` +
        `Skipping --prune-vanished archival for this owner to avoid archiving repos that merely fell past the cutoff. ` +
        `Re-run with a higher --limit to prune safely.`
      );
    }

    if (repos.length > 0) {
      for (const [lowerSlug, prior] of priorActive.entries()) {
        if (seenSlugs.has(lowerSlug)) continue;
        results.vanished.push(prior.slug);

        if (!pruneForOwner) {
          console.error(`  vanished (absent from gh listing, NOT archived — pass --prune-vanished to archive): ${prior.slug}`);
          continue;
        }

        if (prior.visibility === 'private') {
          console.error(`  kept (recorded private, absent from listing): ${prior.slug}`);
          continue;
        }
        const [vOwner, vName] = prior.slug.split('/', 2);
        try {
          archiveVanishedRepo(prior.slug, prior.id, vOwner ?? owner, vName ?? prior.slug);
          console.error(`  archived (--prune-vanished, absent from gh listing): ${prior.slug}`);
        } catch (e: unknown) {
          results.errors.push(`archive ${prior.slug}: ${(e as Error).message}`);
        }
      }
    }
  }

  return results;
}
