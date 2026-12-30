/**
 * F-TS-FT3.5 (sync workers): exercises src/sync/build-health.ts with
 * mocked child_process.execFile so test runs don't depend on network or local
 * tool availability. Also covers 01f35f4a (npm audit error envelopes) and
 * aa8bb01d (WorkflowActionCache cross-repo deduplication).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    execFile: vi.fn(),
  };
});

import { execFile } from 'child_process';
import {
  syncNpmAudit,
  scanWorkflowActions,
  syncCiStatus,
  scanWorkflowPermissions,
  observeToolchain,
  syncBuildHealthForRepo,
  createWorkflowActionCache,
} from '../src/sync/build-health.js';
import {
  openDb, closeDb, getDb, upsertRepo,
} from '../src/db/init.js';

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;
type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

function setExecImpl(fn: (cmd: string, args: string[]) => string): void {
  mockExecFile.mockImplementation((cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
    const callback = (typeof opts === 'function' ? opts : cb) as ExecCallback;
    try {
      callback(null, fn(cmd, args), '');
    } catch (err) {
      const e = err as Error & { stdout?: string; stderr?: string };
      callback(e, e.stdout ?? '', e.stderr ?? '');
    }
  });
}

let tmpDir: string;
let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-sync-bh-'));
  mockExecFile.mockReset();
  stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
  stderrSpy.mockRestore();
});

// ─── syncNpmAudit ────────────────────────────────────────────────────────

describe('syncNpmAudit (per Pu 2026 NDSS / Latendresse 2022 + 01f35f4a)', () => {
  it('captures CVE IDs from npm audit --json output', async () => {
    const auditJson = JSON.stringify({
      vulnerabilities: {
        'some-pkg': {
          name: 'some-pkg',
          severity: 'critical',
          via: [
            { source: 12345, name: 'GHSA-aaaa-bbbb-cccc', url: 'https://github.com/advisories/GHSA-aaaa-bbbb-cccc' },
            { source: 12346, name: 'CVE-2025-30066', url: 'https://nvd.nist.gov/vuln/detail/CVE-2025-30066' },
          ],
        },
        'other-pkg': {
          name: 'other-pkg',
          severity: 'high',
          via: [
            { source: 1, name: 'GHSA-dddd-eeee-ffff' },
          ],
        },
      },
      metadata: {
        vulnerabilities: { critical: 1, high: 1, moderate: 0, low: 0, info: 0, total: 2 },
      },
    });
    setExecImpl(() => {
      const err = new Error('npm audit found vulnerabilities') as Error & { stdout?: string };
      err.stdout = auditJson;
      throw err;
    });
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    const result = await syncNpmAudit(tmpDir);
    expect(result).not.toBeNull();
    expect(result!.critical).toBe(1);
    expect(result!.high).toBe(1);
    expect(result!.critical_cve_ids).toContain('CVE-2025-30066');
    expect(result!.high_cve_ids).toContain('GHSA-DDDD-EEEE-FFFF');
    expect(result!.audit_omit_dev).toBe(false);
  });

  it('threads opts.omitDev through to --omit=dev flag', async () => {
    setExecImpl(() => JSON.stringify({
      vulnerabilities: {},
      metadata: { vulnerabilities: { critical: 0, high: 0, moderate: 0, low: 0 } },
    }));
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    await syncNpmAudit(tmpDir, { omitDev: true });
    const firstCall = mockExecFile.mock.calls[0];
    expect(firstCall[0]).toBe('npm');
    expect(firstCall[1]).toEqual(['audit', '--json', '--omit=dev']);
  });

  it('returns null when local_path has no package.json', async () => {
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('returns null on malformed JSON (network-graceful)', async () => {
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    setExecImpl(() => 'not-json');
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
  });

  it('returns null and logs stderr on npm audit ENOLOCK error envelope (01f35f4a)', async () => {
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    const errPayload = JSON.stringify({
      error: {
        code: 'ENOLOCK',
        summary: 'This command requires an existing lockfile.',
      },
    });
    setExecImpl(() => {
      const err = new Error('npm audit failed') as Error & { stdout?: string };
      err.stdout = errPayload;
      throw err;
    });
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
    const stderr = stderrSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(stderr).toMatch(/ENOLOCK/);
  });

  it('returns null on npm audit string error envelope (01f35f4a)', async () => {
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    setExecImpl(() => JSON.stringify({ error: 'network unavailable' }));
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
    const stderr = stderrSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(stderr).toMatch(/network unavailable/);
  });

  it('returns null when metadata.vulnerabilities is missing (01f35f4a)', async () => {
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    setExecImpl(() => JSON.stringify({ message: 'unexpected shape', vulnerabilities: {} }));
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
    const stderr = stderrSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(stderr).toMatch(/missing metadata/);
  });

  it('returns null when npm exits non-zero with empty stdout (01f35f4a)', async () => {
    writeFileSync(join(tmpDir, 'package.json'), '{"name":"x"}');
    setExecImpl(() => {
      const err = new Error('npm EAI_AGAIN') as Error & { stdout?: string };
      err.stdout = '   \n';
      throw err;
    });
    const result = await syncNpmAudit(tmpDir);
    expect(result).toBeNull();
    expect(stderrSpy).toHaveBeenCalled();
  });
});

// ─── scanWorkflowActions ─────────────────────────────────────────────────

describe('scanWorkflowActions (per CISA Mar 2025 / OpenSSF 2024)', () => {
  function seedWorkflow(content: string, filename = 'ci.yml', baseDir = tmpDir): void {
    const dir = join(baseDir, '.github', 'workflows');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), content);
  }

  it('resolves each valid action once per scan and skips invalid identifiers', async () => {
    seedWorkflow(['uses: demo/action@v1', 'uses: demo/action@v1', 'uses: -invalid/action@v1'].join('\n'));
    setExecImpl(() => 'a'.repeat(40));
    expect(await scanWorkflowActions(tmpDir, { resolveShas: true })).toHaveLength(3);
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  it('deduplicates gh api calls across multiple repos sharing a WorkflowActionCache (aa8bb01d)', async () => {
    const repoA = join(tmpDir, 'repo-a');
    const repoB = join(tmpDir, 'repo-b');
    seedWorkflow('uses: actions/checkout@v4\n', 'ci.yml', repoA);
    seedWorkflow('uses: actions/checkout@v4\n', 'ci.yml', repoB);

    setExecImpl((_cmd, args) => {
      if (args.some(a => a.includes('/commits/'))) return 'abcdef0123456789abcdef0123456789abcdef01\n';
      return 'true\n';
    });

    const cache = createWorkflowActionCache();
    const [resA, resB] = await Promise.all([
      scanWorkflowActions(repoA, { resolveShas: true, cache }),
      scanWorkflowActions(repoB, { resolveShas: true, cache }),
    ]);

    expect(resA[0].resolved_sha).toBe('abcdef0123456789abcdef0123456789abcdef01');
    expect(resB[0].resolved_sha).toBe('abcdef0123456789abcdef0123456789abcdef01');
    // Only 2 gh api calls total (1 SHA resolve + 1 immutable publisher probe), NOT 4.
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  it('classifies pin_quality across the 5 tiers', async () => {
    seedWorkflow([
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@b39b52d1213e96004bfcb1c61a8a6fa8ab84f3e8',
      '      - uses: actions/setup-node@v4.2.0',
      '      - uses: actions/upload-artifact@v5',
      '      - uses: some/action@main',
    ].join('\n'));

    const refs = await scanWorkflowActions(tmpDir);
    expect(refs.length).toBe(4);
    const byRef = Object.fromEntries(refs.map(r => [r.action_ref, r]));
    expect(byRef['actions/checkout'].pin_quality).toBe('sha');
    expect(byRef['actions/checkout'].resolved_sha).toBe('b39b52d1213e96004bfcb1c61a8a6fa8ab84f3e8');
    expect(byRef['actions/setup-node'].pin_quality).toBe('mutable-semver');
    expect(byRef['actions/upload-artifact'].pin_quality).toBe('major');
    expect(byRef['some/action'].pin_quality).toBe('branch');
  });

  it('skips local actions (./.github/...) and bare refs', async () => {
    seedWorkflow([
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: ./.github/actions/local@x',
      '      - uses: noscope@main',
    ].join('\n'));
    const refs = await scanWorkflowActions(tmpDir);
    expect(refs.length).toBe(0);
  });

  it('returns [] when no .github/workflows directory exists', async () => {
    expect(await scanWorkflowActions(tmpDir)).toEqual([]);
  });

  it('resolves SHA via gh api when opts.resolveShas is set', async () => {
    seedWorkflow([
      'jobs:',
      '  test:',
      '    steps:',
      '      - uses: actions/checkout@v4',
    ].join('\n'));
    let call = 0;
    setExecImpl(() => {
      call++;
      return call === 1 ? 'abcdef0123456789abcdef0123456789abcdef01\n' : 'true\n';
    });
    const refs = await scanWorkflowActions(tmpDir, { resolveShas: true });
    expect(refs.length).toBe(1);
    expect(refs[0].resolved_sha).toBe('abcdef0123456789abcdef0123456789abcdef01');
    expect(refs[0].immutable_publisher).toBe(true);
    const ghCall = mockExecFile.mock.calls.find(c => c[0] === 'gh');
    expect(ghCall).toBeDefined();
  });
});

// ─── syncCiStatus ────────────────────────────────────────────────────────

describe('syncCiStatus (per Memon 2017 / Rehman 2023 / DORA 2024)', () => {
  it('computes pass_rate + consecutive_failures from last 10 runs', async () => {
    const runs = [
      { conclusion: 'failure', startedAt: '2026-05-21T10:00:00Z', url: 'u1' },
      { conclusion: 'failure', startedAt: '2026-05-21T09:00:00Z', url: 'u2' },
      { conclusion: 'success', startedAt: '2026-05-21T08:00:00Z', url: 'u3' },
      { conclusion: 'success', startedAt: '2026-05-21T07:00:00Z', url: 'u4' },
      { conclusion: 'cancelled', startedAt: '2026-05-21T06:00:00Z', url: 'u5' },
      { conclusion: 'success', startedAt: '2026-05-21T05:00:00Z', url: 'u6' },
    ];
    setExecImpl(() => JSON.stringify(runs));
    const result = await syncCiStatus('o', 'r');
    expect(result.pass_rate_last_10).toBeCloseTo(0.6, 2);
    expect(result.consecutive_failures).toBe(2);
    expect(result.status).toBe('failing');
    expect(result.url).toBe('u1');
  });

  it('returns passing when latest is success', async () => {
    const runs = [
      { conclusion: 'success', startedAt: '2026-05-21T10:00:00Z', url: 'u1' },
      { conclusion: 'success', startedAt: '2026-05-21T09:00:00Z', url: 'u2' },
    ];
    setExecImpl(() => JSON.stringify(runs));
    const result = await syncCiStatus('o', 'r');
    expect(result.status).toBe('passing');
    expect(result.consecutive_failures).toBe(0);
  });

  it('returns unknown for single red (per Memon 2017: 84% flake)', async () => {
    const runs = [
      { conclusion: 'failure', startedAt: '2026-05-21T10:00:00Z', url: 'u1' },
      { conclusion: 'success', startedAt: '2026-05-21T09:00:00Z', url: 'u2' },
    ];
    setExecImpl(() => JSON.stringify(runs));
    const result = await syncCiStatus('o', 'r');
    expect(result.status).toBe('unknown');
    expect(result.consecutive_failures).toBe(1);
  });

  it('returns no_workflow when run list is empty', async () => {
    setExecImpl(() => '[]');
    const result = await syncCiStatus('o', 'r');
    expect(result.status).toBe('no_workflow');
  });

  it('returns unknown on gh failure', async () => {
    setExecImpl(() => {
      throw new Error('gh command not found');
    });
    const result = await syncCiStatus('o', 'r');
    expect(result.status).toBe('unknown');
  });

  it('uses --limit 10 to bound the run list (per the kickoff spec)', async () => {
    setExecImpl(() => '[]');
    await syncCiStatus('o', 'r');
    const args = mockExecFile.mock.calls[0][1];
    const limitIdx = args.indexOf('--limit');
    expect(limitIdx).toBeGreaterThan(-1);
    expect(args[limitIdx + 1]).toBe('10');
  });

  const noSleep = { retry: { sleep: async () => undefined } };

  it('retries a TRANSIENT failure and succeeds on the second attempt (SYNC-PH-03)', async () => {
    let calls = 0;
    setExecImpl(() => {
      calls++;
      if (calls === 1) {
        const err = new Error('connect ETIMEDOUT 140.82.112.3:443') as Error & { code?: string };
        err.code = 'ETIMEDOUT';
        throw err;
      }
      return JSON.stringify([
        { conclusion: 'success', startedAt: '2026-05-21T10:00:00Z', url: 'u1' },
      ]);
    });

    const result = await syncCiStatus('o', 'r', noSleep);
    expect(calls).toBe(2);
    expect(result.status).toBe('passing');
    expect(result.transient).toBeUndefined();
  });

  it('reports a PERSISTENT transient failure distinctly (transient:true, status unknown) (SYNC-PH-03)', async () => {
    setExecImpl(() => {
      throw new Error('503 Service Unavailable');
    });

    const result = await syncCiStatus('o', 'r', noSleep);
    expect(result.status).toBe('unknown');
    expect(result.transient).toBe(true);
    expect(mockExecFile.mock.calls.length).toBe(3);
  });

  it('does NOT retry a non-transient failure (deterministic error) (SYNC-PH-03)', async () => {
    setExecImpl(() => {
      throw new Error('gh: command not found');
    });
    const result = await syncCiStatus('o', 'r', noSleep);
    expect(mockExecFile.mock.calls.length).toBe(1);
    expect(result.status).toBe('unknown');
    expect(result.transient).toBeUndefined();
  });
});

// ─── scanWorkflowPermissions ─────────────────────────────────────────────

describe('scanWorkflowPermissions (per Beyer 2016 SRE Workbook)', () => {
  function seedWorkflow(content: string, filename = 'ci.yml'): void {
    const dir = join(tmpDir, '.github', 'workflows');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, filename), content);
  }

  it('reports "default" when no permissions block at workflow root', () => {
    seedWorkflow([
      'name: CI',
      'on: push',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
    ].join('\n'));
    const result = scanWorkflowPermissions(tmpDir);
    expect(result.length).toBe(1);
    expect(result[0].permissions_json).toBe('default');
  });

  it('captures inline permissions: read-all as JSON', () => {
    seedWorkflow([
      'name: CI',
      'on: push',
      'permissions: read-all',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
    ].join('\n'));
    const result = scanWorkflowPermissions(tmpDir);
    expect(result.length).toBe(1);
    expect(JSON.parse(result[0].permissions_json)).toBe('read-all');
  });

  it('captures block-form permissions with specific scopes', () => {
    seedWorkflow([
      'name: Release',
      'permissions:',
      '  contents: read',
      '  id-token: write',
      'jobs:',
      '  publish:',
      '    runs-on: ubuntu-latest',
    ].join('\n'));
    const result = scanWorkflowPermissions(tmpDir);
    expect(result.length).toBe(1);
    expect(JSON.parse(result[0].permissions_json)).toEqual({
      contents: 'read',
      'id-token': 'write',
    });
  });

  it('normalizes inline flow-mapping permissions to the same object shape as block form (sync-A-005)', () => {
    seedWorkflow([
      'name: Release',
      'permissions: { contents: read, id-token: write }',
      'jobs:',
      '  publish:',
      '    runs-on: ubuntu-latest',
    ].join('\n'), 'inline.yml');
    const result = scanWorkflowPermissions(tmpDir);
    expect(result.length).toBe(1);
    const parsed = JSON.parse(result[0].permissions_json);
    expect(typeof parsed).toBe('object');
    expect(Array.isArray(parsed)).toBe(false);
    expect(parsed).toEqual({
      contents: 'read',
      'id-token': 'write',
    });
  });

  it('still stores inline keyword permissions (read-all) as a JSON string scalar (sync-A-005 other half)', () => {
    seedWorkflow([
      'name: CI',
      'permissions: write-all',
      'jobs:',
      '  test:',
      '    runs-on: ubuntu-latest',
    ].join('\n'), 'keyword.yml');
    const result = scanWorkflowPermissions(tmpDir);
    expect(result.length).toBe(1);
    expect(JSON.parse(result[0].permissions_json)).toBe('write-all');
  });
});

// ─── observeToolchain ────────────────────────────────────────────────────

describe('observeToolchain (per JetBrains 2025)', () => {
  it('captures node --version and rustc --version output', async () => {
    setExecImpl((cmd) => {
      if (cmd === 'node') return 'v22.4.0\n';
      if (cmd === 'rustc') return 'rustc 1.78.0 (a1b2c3d 2026-01-01)\n';
      throw new Error(`${cmd} not found`);
    });
    const observations = await observeToolchain(tmpDir, 'rig-A');
    const byTool = Object.fromEntries(observations.map(o => [o.tool, o.observed_version]));
    expect(byTool.node).toBe('22.4.0');
    expect(byTool.rust).toBe('1.78.0');
    expect(byTool.typescript).toBeUndefined();
  });

  it('returns [] when local_path does not exist', async () => {
    expect(await observeToolchain('/path/that/does/not/exist', 'rig-A')).toEqual([]);
  });
});

// ─── syncBuildHealthForRepo — CI metric facts + 01f35f4a no-0-vuln row ───

describe('syncBuildHealthForRepo orchestration', () => {
  beforeEach(() => {
    openDb(join(tmpDir, 'orch.db'));
  });
  afterEach(() => {
    closeDb();
  });

  it('replaces workflow snapshots only after a successful scan, including empty scans', async () => {
    const id = upsertRepo({ owner: 'o', name: 'wf' });
    const dir = join(tmpDir, '.github', 'workflows');
    const file = join(dir, 'ci.yml');
    mkdirSync(dir, { recursive: true });
    writeFileSync(file, 'permissions: read-all\nsteps:\n  - uses: actions/checkout@main\n');
    const sync = (local_path = tmpDir) => syncBuildHealthForRepo(id, { local_path }, { resolveShas: false });
    const count = () => ['actions', 'permissions'].map(kind =>
      getDb().prepare('SELECT * FROM repo_workflow_' + kind + ' WHERE repo_id = ?').all(id).length);
    expect((await sync()).errors).toEqual([]);
    expect(count()).toEqual([1, 1]);
    expect((await sync(join(tmpDir, 'unavailable'))).errors.length).toBeGreaterThan(0);
    await syncBuildHealthForRepo(id, {});
    expect(count()).toEqual([1, 1]);
    writeFileSync(file, 'permissions: read-all\nsteps:\n  - run: echo hi\n');
    getDb().exec("CREATE TRIGGER reject_perm BEFORE INSERT ON repo_workflow_permissions BEGIN SELECT RAISE(ABORT, 'fixture'); END");
    expect((await sync()).errors.join()).toContain('fixture');
    expect(count()).toEqual([1, 1]);
    getDb().exec('DROP TRIGGER reject_perm');
    await sync();
    expect(count()).toEqual([0, 1]);
    rmSync(dir, { recursive: true });
    writeFileSync(dir, 'not a directory');
    expect((await sync()).errors.length).toBeGreaterThan(0);
    expect(count()).toEqual([0, 1]);
    rmSync(dir);
    expect((await sync()).errors).toEqual([]);
    expect(count()).toEqual([0, 0]);
  });

  it('reports failed audit payloads with no history row', async () => {
    const id = upsertRepo({ owner: 'o', name: 'audit' });
    writeFileSync(join(tmpDir, 'package.json'), '{}');
    for (const payload of ['null', 'broken', '{}', '{"metadata":{}}', 'unavailable']) {
      setExecImpl(() => {
        if (payload === 'unavailable') throw new Error('npm unavailable');
        return payload;
      });
      const result = await syncBuildHealthForRepo(id, { local_path: tmpDir });
      expect(result.errors.join()).toContain('syncNpmAudit');
      expect(result.updated).not.toContain('dep_audit');
    }
  });

  it('preserves last passing status when the CI transport fails', async () => {
    const invalid = await syncBuildHealthForRepo(upsertRepo({ owner: 'o', name: 'invalid' }), {
      owner: 'bad owner', name: 'invalid',
    });
    expect(invalid.errors.join()).toContain('Invalid GitHub repository');
    const repo = { owner: 'o', name: 'ci' };
    const id = upsertRepo(repo);
    setExecImpl(() => '[{"conclusion":"success","url":"good"}]');
    await syncBuildHealthForRepo(id, repo);
    for (const result of ['invalid', '{}', 'offline', '503 Service Unavailable']) {
      setExecImpl(() => {
        if (result.startsWith('503')) throw new Error(result);
        if (result === 'offline') throw new Error('gh unavailable');
        return result;
      });
      expect((await syncBuildHealthForRepo(id, repo)).errors.join()).toContain('ci_status');
      expect(getDb().prepare('SELECT last_ci_status FROM repos WHERE id = ?').get(id))
        .toEqual({ last_ci_status: 'passing' });
    }
  });

  it('stamps ci.pass_rate_last_10 / consecutive_failures / runs_in_last_30d as repo_facts (SYNC-PH-02)', async () => {
    const repoId = upsertRepo({ owner: 'o', name: 'r' }) as number;
    const recent = new Date().toISOString();
    setExecImpl((cmd, args) => {
      if (cmd === 'gh' && args[0] === 'run' && args[1] === 'list') {
        return JSON.stringify([
          { conclusion: 'success', startedAt: recent, url: 'u1' },
          { conclusion: 'success', startedAt: recent, url: 'u2' },
        ]);
      }
      throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
    });

    await syncBuildHealthForRepo(repoId, { owner: 'o', name: 'r' });

    const db = getDb();
    const facts = Object.fromEntries(
      (db.prepare(
        "SELECT key, value FROM repo_facts WHERE repo_id = ? AND fact_type = 'ci'",
      ).all(repoId) as { key: string; value: string }[]).map(r => [r.key, r.value]),
    );

    expect(facts['pass_rate_last_10']).toBe('1');
    expect(facts['consecutive_failures']).toBe('0');
    expect(facts['runs_in_last_30d']).toBe('2');
  });

  it('does NOT insert a 0-vulnerability snapshot when npm audit returns ENOLOCK (01f35f4a)', async () => {
    const repoDir = join(tmpDir, 'no-lock-repo');
    mkdirSync(repoDir, { recursive: true });
    writeFileSync(join(repoDir, 'package.json'), '{"name":"no-lock"}');

    const repoId = upsertRepo({ owner: 'o', name: 'no-lock' }) as number;
    setExecImpl((cmd, args) => {
      if (cmd === 'npm' && args[0] === 'audit') {
        const err = new Error('ENOLOCK') as Error & { stdout?: string };
        err.stdout = JSON.stringify({ error: { code: 'ENOLOCK', summary: 'Requires lockfile' } });
        throw err;
      }
      throw new Error(`${cmd} unavailable`);
    });

    const summary = await syncBuildHealthForRepo(repoId, { local_path: repoDir });
    expect(summary.errors.join()).toContain('ENOLOCK');
    expect(summary.updated).not.toContain('dep_audit');

    const db = getDb();
    const histCount = (db.prepare('SELECT COUNT(*) AS c FROM repo_dep_audit_history WHERE repo_id = ?').get(repoId) as { c: number }).c;
    const stateRow = db.prepare('SELECT * FROM repo_dep_audit_state WHERE repo_id = ?').get(repoId);
    expect(histCount).toBe(0);
    expect(stateRow).toBeUndefined();
  });
});
