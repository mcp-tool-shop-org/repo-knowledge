/**
 * Dedicated vitest for src/sync/github.ts (STUDY-RK-024 + aa8bb01d async).
 *
 * HARD: GitHub metadata only. execFile is mocked so `gh repo list` /
 * `gh api …/releases` return canned JSON — never a live GitHub call, never
 * a source-tree checkout, never a Contents/blob fetch.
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
import { openDb, closeDb, upsertRepo, getRepo } from '../src/db/init.js';
import { fetchGitHubRepos, fetchReleases, syncGitHub } from '../src/sync/github.js';

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;

type ExecCallback = (err: Error | null, stdout?: string, stderr?: string) => void;

function setExecImpl(fn: (cmd: string, args: string[], opts?: unknown) => string): void {
  mockExecFile.mockImplementation((cmd: string, args: string[], opts: unknown, cb?: ExecCallback) => {
    const callback = (typeof opts === 'function' ? opts : cb) as ExecCallback;
    try {
      const out = fn(cmd, args, typeof opts === 'function' ? undefined : opts);
      callback(null, out, '');
    } catch (err) {
      const e = err as Error & { stdout?: string; stderr?: string };
      callback(e, e.stdout ?? '', e.stderr ?? '');
    }
  });
}

let tmpDir: string;
let stdoutSpy: ReturnType<typeof vi.spyOn>;
let stderrSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

function ghRepo(name: string, owner = 'org', extras: Record<string, unknown> = {}) {
  return {
    name,
    owner: { login: owner },
    description: extras.description ?? name,
    url: extras.url ?? `https://github.com/${owner}/${name}`,
    isPrivate: extras.isPrivate ?? false,
    isArchived: extras.isArchived ?? false,
    isFork: extras.isFork ?? false,
    defaultBranchRef: extras.defaultBranchRef ?? { name: 'main' },
    stargazerCount: extras.stargazerCount ?? 0,
    forkCount: extras.forkCount ?? 0,
    createdAt: extras.createdAt ?? null,
    updatedAt: extras.updatedAt ?? null,
    pushedAt: extras.pushedAt ?? null,
    primaryLanguage: extras.primaryLanguage ?? null,
    repositoryTopics: extras.repositoryTopics ?? [],
    licenseInfo: extras.licenseInfo ?? null,
    ...extras,
  };
}

function mockRepoList(payload: unknown) {
  setExecImpl((cmd, args) => {
    if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'list') {
      return typeof payload === 'string' ? payload : JSON.stringify(payload);
    }
    throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
  });
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-github-'));
  openDb(join(tmpDir, 'test.db'));
  mockExecFile.mockReset();
  stdoutSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  try { closeDb(); } catch { /* may not be open */ }
  rmSync(tmpDir, { recursive: true, force: true });
  stdoutSpy.mockRestore();
  stderrSpy.mockRestore();
  logSpy.mockRestore();
  errorSpy.mockRestore();
});

// ─── fetchGitHubRepos ─────────────────────────────────────────────────────

describe('fetchGitHubRepos', () => {
  it('maps a mocked gh repo list JSON array into GitHubRepo records', async () => {
    mockRepoList([
      ghRepo('catalog', 'acme', {
        description: 'metadata catalog',
        isPrivate: false,
        stargazerCount: 3,
        forkCount: 1,
        defaultBranchRef: { name: 'trunk' },
        primaryLanguage: { name: 'TypeScript' },
        repositoryTopics: ['mcp', { name: 'catalog' }],
        licenseInfo: { spdxId: 'MIT', key: 'mit' },
        createdAt: '2026-01-01T00:00:00Z',
        updatedAt: '2026-02-01T00:00:00Z',
        pushedAt: '2026-03-01T00:00:00Z',
      }),
    ]);

    const repos = await fetchGitHubRepos('acme');

    expect(mockExecFile).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['repo', 'list', 'acme', '--limit', '200', '--json']),
      expect.objectContaining({ encoding: 'utf-8' }),
      expect.any(Function),
    );
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({
      owner: 'acme',
      name: 'catalog',
      github_url: 'https://github.com/acme/catalog',
      description: 'metadata catalog',
      visibility: 'public',
      archived: false,
      is_fork: false,
      default_branch: 'trunk',
      stars: 3,
      forks: 1,
      license: 'MIT',
      topics: ['mcp', 'catalog'],
      primary_language: 'TypeScript',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-02-01T00:00:00Z',
      pushed_at: '2026-03-01T00:00:00Z',
    });
    expect(repos[0].languages).toEqual({});
  });

  it('honors opts.limit on the gh argv and maps isPrivate → visibility private', async () => {
    mockRepoList([ghRepo('secret', 'acme', { isPrivate: true })]);

    const repos = await fetchGitHubRepos('acme', { limit: 25 });

    const argv = mockExecFile.mock.calls[0][1] as string[];
    expect(argv).toContain('--limit');
    expect(argv[argv.indexOf('--limit') + 1]).toBe('25');
    expect(repos[0].visibility).toBe('private');
  });

  it('falls back to licenseInfo.key and default_branch main when optional fields are absent', async () => {
    mockRepoList([
      {
        name: 'bare',
        owner: {},
        isPrivate: false,
        licenseInfo: { key: 'apache-2.0' },
      },
    ]);

    const repos = await fetchGitHubRepos('acme');
    expect(repos[0].owner).toBe('acme');
    expect(repos[0].license).toBe('apache-2.0');
    expect(repos[0].default_branch).toBe('main');
    expect(repos[0].topics).toEqual([]);
    expect(repos[0].primary_language).toBeNull();
  });

  it('degrades to [] and logs stderr when gh returns malformed JSON (F-DB-017)', async () => {
    mockRepoList('not-json{');

    const repos = await fetchGitHubRepos('acme');
    expect(repos).toEqual([]);
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Failed to parse repos JSON for acme/);
  });

  it('degrades to [] when gh returns a JSON object instead of an array', async () => {
    mockRepoList({ name: 'not-an-array' });

    const repos = await fetchGitHubRepos('acme');
    expect(repos).toEqual([]);
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/expected array, got object/);
  });

  it('degrades to [] when execFile fails (ambient gh failure)', async () => {
    setExecImpl(() => {
      throw new Error('gh: command not found');
    });

    const repos = await fetchGitHubRepos('acme');
    expect(repos).toEqual([]);
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Failed to fetch repos for acme/);
  });
});

// ─── validateGhIdentifier (via public wrappers) ───────────────────────────

describe('validateGhIdentifier (via fetchGitHubRepos / fetchReleases)', () => {
  it('rejects an owner containing spaces before gh is spawned', async () => {
    await expect(fetchGitHubRepos('bad owner')).rejects.toThrow(/Invalid GitHub owner/);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('rejects an owner containing a semicolon', async () => {
    await expect(fetchGitHubRepos('org;rm')).rejects.toThrow(/Invalid GitHub owner/);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('rejects an empty owner', async () => {
    await expect(fetchGitHubRepos('')).rejects.toThrow(/GitHub owner is required/);
    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('allows A-Z / a-z / 0-9 / "." / "-" / "_" owners through to gh', async () => {
    mockRepoList([]);
    expect(await fetchGitHubRepos('Acme_org.1-2')).toEqual([]);
    expect(mockExecFile).toHaveBeenCalledWith(
      'gh',
      expect.arrayContaining(['repo', 'list', 'Acme_org.1-2']),
      expect.any(Object),
      expect.any(Function),
    );
  });

  it('fetchReleases rejects a spaced name without throwing (caught → [])', async () => {
    const releases = await fetchReleases('acme', 'bad name');
    expect(releases).toEqual([]);
    expect(mockExecFile).not.toHaveBeenCalled();
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Invalid GitHub name/);
  });

  it('fetchReleases rejects a semicolon in owner without throwing', async () => {
    const releases = await fetchReleases('acme;id', 'repo');
    expect(releases).toEqual([]);
    expect(mockExecFile).not.toHaveBeenCalled();
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Invalid GitHub owner/);
  });
});

// ─── fetchReleases ────────────────────────────────────────────────────────

describe('fetchReleases', () => {
  it('parses gh --jq one-object-per-line metadata (no source blobs)', async () => {
    setExecImpl((cmd, args) => {
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/acme/catalog/releases') {
        expect(args).toContain('--jq');
        return [
          JSON.stringify({
            tag_name: 'v1.2.0',
            name: '1.2.0',
            body: 'notes',
            prerelease: false,
            published_at: '2026-04-01T00:00:00Z',
          }),
          JSON.stringify({
            tag_name: 'v1.1.0-rc',
            name: 'rc',
            body: '',
            prerelease: true,
            published_at: '2026-03-01T00:00:00Z',
          }),
        ].join('\n');
      }
      throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
    });

    const releases = await fetchReleases('acme', 'catalog');
    expect(releases).toEqual([
      {
        tag: 'v1.2.0',
        title: '1.2.0',
        body: 'notes',
        prerelease: false,
        published_at: '2026-04-01T00:00:00Z',
      },
      {
        tag: 'v1.1.0-rc',
        title: 'rc',
        body: '',
        prerelease: true,
        published_at: '2026-03-01T00:00:00Z',
      },
    ]);
  });

  it('skips a single malformed line and keeps the rest (F-DB-018)', async () => {
    setExecImpl(() =>
      [
        '{"tag_name":"v1.0.0","name":"ok","body":"","prerelease":false,"published_at":"2026-01-01T00:00:00Z"}',
        'not-json',
        '{"tag_name":"v0.9.0","name":"older","body":"","prerelease":false,"published_at":"2025-12-01T00:00:00Z"}',
      ].join('\n'),
    );

    const releases = await fetchReleases('acme', 'catalog');
    expect(releases.map((r) => r.tag)).toEqual(['v1.0.0', 'v0.9.0']);
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Skipped malformed release JSON line for acme\/catalog/);
  });

  it('returns [] on blank gh output', async () => {
    setExecImpl(() => '   \n');
    expect(await fetchReleases('acme', 'catalog')).toEqual([]);
  });

  it('returns [] and logs stderr when gh api throws', async () => {
    setExecImpl(() => {
      throw new Error('HTTP 404');
    });
    expect(await fetchReleases('acme', 'catalog')).toEqual([]);
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/Failed to fetch releases for acme\/catalog/);
  });
});

// ─── syncGitHub ───────────────────────────────────────────────────────────

describe('syncGitHub', () => {
  it('upserts metadata repos, topics, and primary-language facts from mocked gh JSON', async () => {
    mockRepoList([
      ghRepo('catalog', 'acme', {
        description: 'synced',
        primaryLanguage: { name: 'TypeScript' },
        repositoryTopics: ['mcp'],
      }),
    ]);

    const result = await syncGitHub(['acme']);
    expect(result.synced).toBe(1);
    expect(result.skipped).toBe(0);
    expect(result.errors).toEqual([]);
    expect(result.vanished).toEqual([]);

    const repo = getRepo('acme/catalog');
    expect(repo).not.toBeNull();
    expect(repo!.description).toBe('synced');
    expect(repo!.topics).toContain('mcp');
    const lang = (repo!.facts as Array<{ fact_type: string; key: string; value: string }>)
      .find((f) => f.fact_type === 'language' && f.key === 'primary');
    expect(lang?.value).toBe('TypeScript');
  });

  it('skips forks unless includeForks is set', async () => {
    mockRepoList([
      ghRepo('lib', 'acme'),
      ghRepo('forked', 'acme', { isFork: true }),
    ]);

    const skipped = await syncGitHub(['acme']);
    expect(skipped.synced).toBe(1);
    expect(skipped.skipped).toBe(1);
    expect(getRepo('acme/lib')).not.toBeNull();
    expect(getRepo('acme/forked')).toBeNull();

    mockExecFile.mockClear();
    mockRepoList([
      ghRepo('lib', 'acme'),
      ghRepo('forked', 'acme', { isFork: true }),
    ]);
    const included = await syncGitHub(['acme'], { includeForks: true });
    expect(included.synced).toBe(2);
    expect(included.skipped).toBe(0);
    expect(getRepo('acme/forked')).not.toBeNull();
  });

  it('does not call fetchReleases unless includeReleases is set', async () => {
    mockRepoList([ghRepo('catalog', 'acme')]);

    await syncGitHub(['acme']);

    const apiCalls = mockExecFile.mock.calls.filter(
      (c) => c[0] === 'gh' && Array.isArray(c[1]) && (c[1] as string[])[0] === 'api',
    );
    expect(apiCalls).toHaveLength(0);
    expect(getRepo('acme/catalog')!.releases).toEqual([]);
  });

  it('fetches release metadata and upserts it when includeReleases is true', async () => {
    setExecImpl((cmd, args) => {
      if (cmd === 'gh' && args[0] === 'repo' && args[1] === 'list') {
        return JSON.stringify([ghRepo('catalog', 'acme')]);
      }
      if (cmd === 'gh' && args[0] === 'api' && args[1] === 'repos/acme/catalog/releases') {
        expect(args).toEqual(expect.arrayContaining(['--jq']));
        return JSON.stringify({
          tag_name: 'v2.0.0',
          name: 'two',
          body: 'release notes (metadata, not a source blob)',
          prerelease: false,
          published_at: '2026-05-01T00:00:00Z',
        });
      }
      throw new Error(`unexpected exec: ${cmd} ${args.join(' ')}`);
    });

    const result = await syncGitHub(['acme'], { includeReleases: true });
    expect(result.synced).toBe(1);
    expect(result.errors).toEqual([]);

    const releases = getRepo('acme/catalog')!.releases as Array<{ tag: string; title: string }>;
    expect(releases).toHaveLength(1);
    expect(releases[0].tag).toBe('v2.0.0');
    expect(releases[0].title).toBe('two');
  });

  it('DEFAULT (no pruneVanished) detects vanished slugs but does not archive them', async () => {
    upsertRepo({ owner: 'acme', name: 'still-here', status: 'active' });
    upsertRepo({ owner: 'acme', name: 'gone', status: 'active' });
    mockRepoList([ghRepo('still-here', 'acme')]);

    const result = await syncGitHub(['acme']);
    expect(result.vanished).toContain('acme/gone');
    expect(getRepo('acme/gone')!.lifecycle_status).toBe('active');
    expect(getRepo('acme/gone')!.deprecated_at).toBeNull();
  });

  it('archives vanished public repos only when pruneVanished is true', async () => {
    upsertRepo({ owner: 'acme', name: 'still-here', status: 'active', visibility: 'public' });
    upsertRepo({ owner: 'acme', name: 'gone', status: 'active', visibility: 'public' });
    mockRepoList([ghRepo('still-here', 'acme')]);

    const result = await syncGitHub(['acme'], { pruneVanished: true });
    expect(result.synced).toBe(1);
    expect(result.vanished).toContain('acme/gone');
    expect(getRepo('acme/still-here')!.lifecycle_status).toBe('active');
    expect(getRepo('acme/gone')!.lifecycle_status).toBe('archived');
    expect(getRepo('acme/gone')!.deprecated_at).not.toBeNull();
  });

  it('treats an empty listing as ambient failure — no vanish detection, no archive', async () => {
    upsertRepo({ owner: 'acme', name: 'kept', status: 'active' });
    mockRepoList([]);

    const result = await syncGitHub(['acme'], { pruneVanished: true });
    expect(result.vanished).toEqual([]);
    expect(getRepo('acme/kept')!.lifecycle_status).toBe('active');
  });

  it('does not archive a recorded-private vanished repo even under pruneVanished', async () => {
    upsertRepo({ owner: 'acme', name: 'visible', status: 'active', visibility: 'public' });
    upsertRepo({ owner: 'acme', name: 'hidden', status: 'active', visibility: 'private' });
    mockRepoList([ghRepo('visible', 'acme')]);

    const result = await syncGitHub(['acme'], { pruneVanished: true });
    expect(result.vanished).toContain('acme/hidden');
    expect(getRepo('acme/hidden')!.lifecycle_status).toBe('active');
  });

  it('does not treat case-only slug drift as vanished (sync-A-004)', async () => {
    upsertRepo({ owner: 'Acme', name: 'Catalog', status: 'active', visibility: 'public' });
    mockRepoList([ghRepo('catalog', 'Acme')]);

    const result = await syncGitHub(['Acme'], { pruneVanished: true });
    expect(result.vanished).toEqual([]);
    expect(getRepo('Acme/Catalog')!.lifecycle_status).toBe('active');
  });

  it('suppresses pruneVanished archival when the listing hits the limit (SYNC-PH-04)', async () => {
    upsertRepo({ owner: 'acme', name: 'p1', status: 'active' });
    upsertRepo({ owner: 'acme', name: 'p2', status: 'active' });
    upsertRepo({ owner: 'acme', name: 'past-cutoff', status: 'active' });
    mockRepoList([ghRepo('p1', 'acme'), ghRepo('p2', 'acme')]);

    await syncGitHub(['acme'], { pruneVanished: true, limit: 2 });
    expect(getRepo('acme/past-cutoff')!.lifecycle_status).toBe('active');
    const stderr = errorSpy.mock.calls.map((c) => String(c[0])).join('\n');
    expect(stderr).toMatch(/truncated/i);
  });

  it('writes progress to stderr, never stdout', async () => {
    mockRepoList([ghRepo('catalog', 'acme')]);
    await syncGitHub(['acme']);

    const stderrLines = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(stderrLines.some((l) => l.includes('Syncing acme...'))).toBe(true);
    expect(stderrSpy.mock.calls.map((c) => String(c[0]))).toContain('.');
    expect(stdoutSpy.mock.calls.map((c) => String(c[0]))).not.toContain('.');
    expect(logSpy).not.toHaveBeenCalled();
  });
});
