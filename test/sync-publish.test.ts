/**
 * F-TS-FT2 (Sync publish workers): exercises the sync helpers in
 * src/sync/publish.ts with mocked child_process.execFile and global.fetch.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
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
  openDb, closeDb, getDb,
  upsertRepo,
  setRepoPackageNames,
  getLatestPublishedVersion,
  listPublishedVersions,
} from '../src/db/init.js';
import {
  syncNpmVersion,
  syncPyPIVersion,
  syncGitHubReleases,
  syncPublishStateForRepo,
} from '../src/sync/publish.js';

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;
type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

function setExecImpl(fn: (cmd: string, args: readonly string[]) => string): void {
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
let dbPath: string;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let fetchSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-sync-publish-'));
  dbPath = join(tmpDir, 'sync.db');
  openDb(dbPath);
  mockExecFile.mockReset();
  stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
    throw new Error('fetch not configured for this test');
  });
});

afterEach(() => {
  closeDb();
  rmSync(tmpDir, { recursive: true, force: true });
  stderrSpy.mockRestore();
  fetchSpy.mockRestore();
});

// ─── syncNpmVersion ────────────────────────────────────────────────────────

describe('syncNpmVersion (F-TS-FT2)', () => {
  const packument = (time: Record<string, string>) => ({
    ok: true,
    status: 200,
    json: async () => ({ name: '@scope/pkg', time }),
  }) as Response;

  it('parses the registry `time` object, skips created/modified, returns versions newest-first', async () => {
    fetchSpy.mockResolvedValueOnce(packument({
      created: '2026-01-01T00:00:00Z',
      modified: '2026-03-25T00:00:00Z',
      '1.0.0': '2026-01-01T00:00:00Z',
      '1.0.1': '2026-02-01T00:00:00Z',
      '1.0.2': '2026-03-25T00:00:00Z',
    }));

    const versions = await syncNpmVersion('@mcptoolshop/repo-knowledge');

    expect(versions.length).toBe(3);
    expect(versions[0].version).toBe('1.0.2');
    expect(versions[2].version).toBe('1.0.0');
    expect(versions.map(v => v.version)).not.toContain('created');
    expect(versions.map(v => v.version)).not.toContain('modified');
    expect(versions.every(v => v.channel === 'npm')).toBe(true);
    expect(versions.every(v => v.source === 'npm_view')).toBe(true);
  });

  it('hits the registry HTTP API, not a subprocess', async () => {
    fetchSpy.mockResolvedValueOnce(packument({
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-01T00:00:00Z',
      '1.0.0': '2026-01-01T00:00:00Z',
    }));

    await syncNpmVersion('@dogfood-lab/ai-crucible');

    expect(fetchSpy).toHaveBeenCalledWith(
      'https://registry.npmjs.org/@dogfood-lab/ai-crucible',
      expect.any(Object),
    );
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('returns [] and logs to stderr on registry HTTP error (404)', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ error: 'Not found' }),
    } as Response);

    const versions = await syncNpmVersion('@nonexistent/package');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('returns [] and logs to stderr when fetch itself throws', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNRESET'));

    const versions = await syncNpmVersion('@scope/pkg');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('handles a packument whose time map has no real versions yet', async () => {
    fetchSpy.mockResolvedValueOnce(packument({
      created: '2026-01-01T00:00:00Z',
      modified: '2026-01-01T00:00:00Z',
    }));
    const versions = await syncNpmVersion('@brand-new/package');
    expect(versions).toEqual([]);
  });

  it('handles a packument missing the `time` object entirely (placeholder)', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({ name: '@scope/pkg' }),
    } as Response);
    const versions = await syncNpmVersion('@scope/pkg');
    expect(versions).toEqual([]);
  });

  it('rejects invalid npm package name shape with stderr log (no fetch)', async () => {
    const versions = await syncNpmVersion('bad name with spaces');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('handles malformed JSON from the registry (treats as empty)', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => { throw new Error('Unexpected token'); },
    } as unknown as Response);
    const versions = await syncNpmVersion('@scope/pkg');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });
});

// ─── syncPyPIVersion ──────────────────────────────────────────────────────

describe('syncPyPIVersion (F-TS-FT2)', () => {
  it('parses PyPI JSON shape — versions from `releases` keys with upload_time_iso_8601', async () => {
    const pypiJson = {
      info: { name: 'repo-knowledge' },
      releases: {
        '1.0.0': [{ upload_time_iso_8601: '2026-01-01T00:00:00.000000Z' }],
        '1.0.1': [{ upload_time_iso_8601: '2026-02-01T00:00:00.000000Z' }],
        '1.0.2': [{ upload_time_iso_8601: '2026-03-25T00:00:00.000000Z' }],
      },
    };
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => pypiJson,
    } as Response);

    const versions = await syncPyPIVersion('repo-knowledge');

    expect(versions.length).toBe(3);
    const allVersions = versions.map(v => v.version);
    expect(allVersions).toContain('1.0.0');
    expect(allVersions).toContain('1.0.1');
    expect(allVersions).toContain('1.0.2');
    expect(versions.every(v => v.channel === 'pypi')).toBe(true);
  });

  it('returns [] and logs to stderr on PyPI 404', async () => {
    fetchSpy.mockResolvedValueOnce({
      ok: false,
      status: 404,
      json: async () => ({ message: 'Not Found' }),
    } as Response);

    const versions = await syncPyPIVersion('no-such-package');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('returns [] and logs to stderr when fetch itself throws', async () => {
    fetchSpy.mockRejectedValueOnce(new Error('ECONNRESET'));

    const versions = await syncPyPIVersion('repo-knowledge');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('handles releases with empty dist arrays (yanked versions) gracefully', async () => {
    const pypiJson = {
      info: { name: 'p' },
      releases: {
        '0.1.0': [],
        '0.2.0': [{ upload_time_iso_8601: '2026-02-01T00:00:00Z' }],
      },
    };
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => pypiJson,
    } as Response);

    const versions = await syncPyPIVersion('p');
    expect(versions.map(v => v.version).sort()).toEqual(['0.1.0', '0.2.0']);
    const yanked = versions.find(v => v.version === '0.1.0');
    expect(yanked!.published_at).toBeNull();
  });

  it('rejects invalid PyPI package name shape', async () => {
    const versions = await syncPyPIVersion('bad name');
    expect(versions).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });
});

// ─── syncGitHubReleases ───────────────────────────────────────────────────

describe('syncGitHubReleases (F-TS-FT2)', () => {
  it('parses gh release list output and strips leading `v` from tagName', async () => {
    const ghJson = JSON.stringify([
      { tagName: 'v1.0.2', publishedAt: '2026-03-25T10:00:00Z', name: '1.0.2' },
      { tagName: 'v1.0.1', publishedAt: '2026-02-01T10:00:00Z', name: '1.0.1' },
      { tagName: 'v1.0.0', publishedAt: '2026-01-01T10:00:00Z', name: '1.0.0' },
    ]);
    setExecImpl(() => ghJson);

    const releases = await syncGitHubReleases('mcp-tool-shop-org', 'repo-knowledge');

    expect(releases.length).toBe(3);
    expect(releases.every(r => !r.version.startsWith('v'))).toBe(true);
    const tags = releases.map(r => r.version);
    expect(tags).toContain('1.0.0');
    expect(tags).toContain('1.0.1');
    expect(tags).toContain('1.0.2');
    expect(releases.every(r => r.channel === 'github_release')).toBe(true);
    expect(releases.every(r => r.source === 'gh_release')).toBe(true);
  });

  it('returns [] and logs to stderr on gh failure', async () => {
    setExecImpl(() => {
      throw new Error('gh: command not found');
    });

    const releases = await syncGitHubReleases('o', 'r');
    expect(releases).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('handles empty release list', async () => {
    setExecImpl(() => '[]');
    const releases = await syncGitHubReleases('o', 'empty');
    expect(releases).toEqual([]);
  });

  it('handles invalid JSON from gh (logs and returns [])', async () => {
    setExecImpl(() => 'not json');
    const releases = await syncGitHubReleases('o', 'r');
    expect(releases).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });

  it('rejects invalid GitHub owner shape', async () => {
    const releases = await syncGitHubReleases('bad owner with spaces', 'r');
    expect(releases).toEqual([]);
    expect(stderrSpy).toHaveBeenCalled();
  });
});

// ─── syncPublishStateForRepo ──────────────────────────────────────────────

describe('syncPublishStateForRepo (F-TS-FT2)', () => {
  it('upserts npm versions when npm_package_name binding is set', async () => {
    const repoId = upsertRepo({ owner: 'mcp-tool-shop-org', name: 'repo-knowledge' }) as number;
    setRepoPackageNames('mcp-tool-shop-org/repo-knowledge', {
      npm: '@mcptoolshop/repo-knowledge',
    });

    setExecImpl((_file, args) => {
      if (args.includes('release')) return '[]';
      return '';
    });
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        name: '@mcptoolshop/repo-knowledge',
        time: {
          created: '2026-01-01T00:00:00Z',
          modified: '2026-03-25T00:00:00Z',
          '1.0.5': '2026-03-25T00:00:00Z',
        },
      }),
    } as Response);

    const summary = await syncPublishStateForRepo(repoId, {
      owner: 'mcp-tool-shop-org',
      name: 'repo-knowledge',
      npm_package_name: '@mcptoolshop/repo-knowledge',
    });

    expect(summary.updated).toBeGreaterThan(0);
    const latest = getLatestPublishedVersion(repoId, 'npm');
    expect(latest).not.toBeNull();
    expect(latest!.version).toBe('1.0.5');
  });

  it('upserts pypi versions when pypi_package_name binding is set', async () => {
    const repoId = upsertRepo({ owner: 'o', name: 'r' }) as number;

    setExecImpl(() => '[]');

    const pypiJson = {
      info: { name: 'r' },
      releases: { '0.1.0': [{ upload_time_iso_8601: '2026-01-01T00:00:00Z' }] },
    };
    fetchSpy.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => pypiJson,
    } as Response);

    const summary = await syncPublishStateForRepo(repoId, {
      owner: 'o',
      name: 'r',
      pypi_package_name: 'r',
    });

    expect(summary.updated).toBeGreaterThan(0);
    const latest = getLatestPublishedVersion(repoId, 'pypi');
    expect(latest!.version).toBe('0.1.0');
  });

  it('upserts github_release versions whenever owner+name are present', async () => {
    const repoId = upsertRepo({ owner: 'mcp-tool-shop-org', name: 'repo-knowledge' }) as number;
    const ghJson = JSON.stringify([
      { tagName: 'v1.0.5', publishedAt: '2026-03-25T10:00:00Z', name: '1.0.5' },
    ]);
    setExecImpl(() => ghJson);

    const summary = await syncPublishStateForRepo(repoId, {
      owner: 'mcp-tool-shop-org',
      name: 'repo-knowledge',
    });

    expect(summary.updated).toBeGreaterThan(0);
    const latest = getLatestPublishedVersion(repoId, 'github_release');
    expect(latest).not.toBeNull();
    expect(latest!.version).toBe('1.0.5');
  });

  it('does not crash when no bindings + no owner/name (returns updated=0)', async () => {
    const repoId = upsertRepo({ owner: 'o', name: 'unbound' }) as number;
    const summary = await syncPublishStateForRepo(repoId, {});
    expect(summary.updated).toBe(0);
    expect(summary.errors).toEqual([]);
  });

  it('collects per-channel errors without throwing when one channel fails', async () => {
    const repoId = upsertRepo({ owner: 'o', name: 'r' }) as number;
    setExecImpl((_file, args) => {
      if (args.includes('release')) return '[]';
      return '';
    });
    fetchSpy.mockRejectedValue(new Error('npm registry unreachable'));

    const summary = await syncPublishStateForRepo(repoId, {
      owner: 'o',
      name: 'r',
      npm_package_name: '@scope/r',
    });

    expect(summary).toBeDefined();
    expect(summary.errors.join()).toContain('npm registry unreachable');
  });

  it('surfaces exhausted registry retries in the caller error list', async () => {
    fetchSpy.mockImplementation(async () => new Response('', { status: 503 }));
    const errors: string[] = [];
    const opts = { errors, retry: { attempts: 2, baseDelayMs: 0 } };
    expect(await syncNpmVersion('fixture', opts)).toEqual([]);
    expect(await syncPyPIVersion('fixture', opts)).toEqual([]);
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toContain('transient failure after 2 attempts');
  });

  it('reports invalid payloads on each refresh channel and never stamps partial data', async () => {
    const repoId = upsertRepo({ owner: 'o', name: 'r' });
    const repo = { owner: 'o', name: 'r', npm_package_name: 'r', pypi_package_name: 'r' };
    setExecImpl(() => '{}');
    for (const payload of ['null', 'broken']) {
      fetchSpy.mockImplementation(async () => new Response(payload));
      const summary = await syncPublishStateForRepo(repoId, repo);
      expect(summary.updated).toBe(0);
      expect(summary.errors).toHaveLength(3);
    }
    fetchSpy.mockImplementation(async () => new Response('{}'));
    expect((await syncPublishStateForRepo(repoId, repo)).errors.join()).toContain('releases');
  });

  it('persists multi-channel version writes in a single SQLite transaction (cde8f789)', async () => {
    const repoId = upsertRepo({ owner: 'mcp-tool-shop-org', name: 'batch' }) as number;
    const ghJson = JSON.stringify([
      { tagName: 'v1.0.0', publishedAt: '2026-01-01T00:00:00Z', name: '1.0.0' },
      { tagName: 'v1.1.0', publishedAt: '2026-02-01T00:00:00Z', name: '1.1.0' },
    ]);
    setExecImpl(() => ghJson);
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        name: '@mcptoolshop/batch',
        time: {
          created: '2026-01-01T00:00:00Z',
          modified: '2026-03-01T00:00:00Z',
          '1.0.0': '2026-01-01T00:00:00Z',
          '1.1.0': '2026-02-01T00:00:00Z',
          '1.2.0': '2026-03-01T00:00:00Z',
        },
      }),
    } as Response);

    const txSpy = vi.spyOn(getDb(), 'transaction');
    const summary = await syncPublishStateForRepo(repoId, {
      owner: 'mcp-tool-shop-org',
      name: 'batch',
      npm_package_name: '@mcptoolshop/batch',
    });
    expect(txSpy).toHaveBeenCalledTimes(1);
    expect(summary.updated).toBe(5);
    expect(listPublishedVersions(repoId)).toHaveLength(5);
    txSpy.mockRestore();
  });
});

// ─── DB writes via published-version sync ─────────────────────────────────

describe('Sync end-to-end writes (F-TS-FT2)', () => {
  it('listPublishedVersions reflects rows written by syncPublishStateForRepo', async () => {
    const repoId = upsertRepo({ owner: 'mcp-tool-shop-org', name: 'r' }) as number;
    setExecImpl((_file, args) => {
      if (args.includes('release')) return '[]';
      return '';
    });
    fetchSpy.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        name: '@mcptoolshop/r',
        time: {
          created: '2026-01-01T00:00:00Z',
          modified: '2026-03-25T00:00:00Z',
          '1.0.0': '2026-01-01T00:00:00Z',
          '1.0.1': '2026-02-01T00:00:00Z',
        },
      }),
    } as Response);

    await syncPublishStateForRepo(repoId, {
      owner: 'mcp-tool-shop-org',
      name: 'r',
      npm_package_name: '@mcptoolshop/r',
    });

    const all = listPublishedVersions(repoId);
    const npmRows = all.filter(r => r.channel === 'npm');
    expect(npmRows.length).toBe(2);
  });
});

it.each(['-invalid', '.', '..'])('rejects invalid remote segment %s before I/O', async value => {
  expect(await syncGitHubReleases(value, 'sample')).toEqual([]);
  expect(await syncNpmVersion(value)).toEqual([]);
  expect(await syncPyPIVersion(value)).toEqual([]);
  expect(mockExecFile).not.toHaveBeenCalled();
  expect(fetchSpy).not.toHaveBeenCalled();
});
