/**
 * In-process MCP server integration & regression suite (43b3eeb0 + 5f007801 +
 * aa8bb01d + bc11f68c).
 *
 * Connects a real MCP SDK `Client` to `createMcpServer()` over `InMemoryTransport`
 * so every tool handler runs directly in the Vitest worker (giving full V8
 * coverage on `src/mcp/server.ts`) and proving the Node.js event loop stays
 * responsive during async `sync_repos`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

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
  upsertRepo, upsertTech, upsertNote, upsertFact, upsertPublishedVersion,
  addRelationship,
} from '../src/db/init.js';
import { seedControls } from '../src/audit/controls.js';
import { importAuditInline } from '../src/audit/import.js';
import { createMcpServer } from '../src/mcp/server.js';

const mockExecFile = execFile as unknown as ReturnType<typeof vi.fn>;

let tmpDir: string;
let origCwd: string;
let dbPath: string;
let client: Client;
let closePair: () => Promise<void>;
let stderrSpy: ReturnType<typeof vi.spyOn>;

async function callTool(name: string, args: Record<string, unknown> = {}) {
  return client.callTool({ name, arguments: args });
}

function parseToolJson(res: Awaited<ReturnType<typeof callTool>>): Record<string, unknown> {
  expect(res.isError).not.toBe(true);
  const content = res.content as Array<{ type: string; text: string }>;
  return JSON.parse(content[0].text) as Record<string, unknown>;
}

function toolText(res: Awaited<ReturnType<typeof callTool>>): string {
  const content = res.content as Array<{ type: string; text: string }>;
  return content[0]?.text ?? '';
}

beforeEach(async () => {
  origCwd = process.cwd();
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-mcp-inproc-'));
  dbPath = join(tmpDir, 'knowledge.db');
  writeFileSync(
    join(tmpDir, 'rk.config.json'),
    JSON.stringify({ dbPath, owners: [], localDirs: [], artifactsRoot: join(tmpDir, 'artifacts') }, null, 2),
  );
  process.chdir(tmpDir);
  openDb(dbPath);
  mockExecFile.mockReset();
  stderrSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);

  const { server } = createMcpServer({ openDatabase: false });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  client = new Client({ name: 'rk-inproc-test', version: '1.0.0' });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  closePair = async () => {
    await client.close();
    await server.close();
  };
});

afterEach(async () => {
  if (closePair) {
    try { await closePair(); } catch { /* best-effort */ }
  }
  try { closeDb(); } catch { /* already closed */ }
  process.chdir(origCwd);
  rmSync(tmpDir, { recursive: true, force: true });
  stderrSpy.mockRestore();
});

describe('MCP in-process correctness fixes (43b3eeb0 + 5f007801 + bc11f68c)', () => {
  it('registers all 30 MCP tools', async () => {
    const listed = await client.listTools();
    expect(listed.tools.length).toBe(30);
  });

  it('repo_versions supports github_release AND vsce channels (43b3eeb0)', async () => {
    const id = upsertRepo({ owner: 'acme', name: 'ext' });
    upsertPublishedVersion({ repo_id: id, channel: 'github_release', version: '1.0.0', source: 'gh_release' });
    upsertPublishedVersion({ repo_id: id, channel: 'vsce', version: '0.5.0', source: 'manual' });
    upsertPublishedVersion({ repo_id: id, channel: 'npm', version: '2.0.0', source: 'npm_view' });

    const gh = parseToolJson(await callTool('repo_versions', { slug: 'acme/ext', channel: 'github_release' }));
    expect(gh.count).toBe(1);
    expect((gh.versions as Array<{ channel: string; version: string }>)[0].version).toBe('1.0.0');

    const vsce = parseToolJson(await callTool('repo_versions', { slug: 'acme/ext', channel: 'vsce' }));
    expect(vsce.count).toBe(1);
    expect((vsce.versions as Array<{ channel: string; version: string }>)[0].version).toBe('0.5.0');
  });

  it('repos_needing_work(type=unaudited) queries audit_runs instead of missing repo_audits (43b3eeb0)', async () => {
    seedControls(getDb());
    upsertRepo({ owner: 'acme', name: 'audited-one', status: 'active' });
    upsertRepo({ owner: 'acme', name: 'unaudited-one', status: 'active' });
    importAuditInline({
      run: { slug: 'acme/audited-one', overall_status: 'pass', overall_posture: 'healthy' },
    });

    const out = parseToolJson(await callTool('repos_needing_work', { type: 'unaudited' }));
    const unaudited = out.unaudited as Array<{ slug: string }>;
    expect(unaudited.map(r => r.slug)).toContain('acme/unaudited-one');
    expect(unaudited.map(r => r.slug)).not.toContain('acme/audited-one');

    // Also cover 'stale', 'warnings', 'next_steps', and 'all' branches
    const id = upsertRepo({ owner: 'acme', name: 'warned-one', status: 'active' });
    upsertNote(id, 'warning', 'warn-title', 'watch out');
    upsertNote(id, 'next_step', 'next-title', 'ship it');
    const warned = parseToolJson(await callTool('repos_needing_work', { type: 'warnings' }));
    expect((warned.warnings as Array<{ slug: string }>).map(r => r.slug)).toContain('acme/warned-one');

    const stale = parseToolJson(await callTool('repos_needing_work', { type: 'stale' }));
    expect(Array.isArray(stale.stale)).toBe(true);

    const all = parseToolJson(await callTool('repos_needing_work', {}));
    expect((all.unaudited as unknown[]).length).toBeGreaterThanOrEqual(2);
    expect((all.next_steps as unknown[]).length).toBeGreaterThanOrEqual(1);
  });

  it('audit_controls_list auto-seeds on empty DB and still applies the domain filter (43b3eeb0)', async () => {
    // Fresh DB has 0 seeded controls — pre-fix bug returned all 80 controls unfiltered!
    const filtered = parseToolJson(await callTool('audit_controls_list', { domain: 'testing' }));
    const controls = filtered.controls as Array<{ domain: string }>;
    expect(filtered.count).toBeGreaterThan(0);
    expect(filtered.count).toBeLessThan(80);
    expect(controls.every(c => c.domain === 'testing')).toBe(true);

    const all = parseToolJson(await callTool('audit_controls_list', {}));
    expect(all.count).toBe(80);
  });

  it('returns uniform isError: true on not-found, ambiguity, invalid dates, and caught audit_submit errors (5f007801)', async () => {
    seedControls(getDb());
    upsertRepo({ owner: 'acme', name: 'widget' });
    upsertRepo({ owner: 'acme', name: 'widget-pro' });

    // Ambiguous partial slug returns isError: true across read + write tools
    for (const [tool, args] of [
      ['get_repo', { slug: 'widget' }],
      ['related_repos', { slug: 'widget' }],
      ['repo_summary', { slug: 'widget' }],
      ['audit_posture', { slug: 'widget' }],
      ['audit_detail', { slug: 'widget' }],
      ['health_doctor', { slug: 'widget' }],
      ['repo_diff', { slug: 'widget' }],
      ['archive_repo', { slug: 'widget' }],
      ['delete_repo', { slug: 'widget', confirm: true }],
      ['repo_versions', { slug: 'widget' }],
      ['add_repo_note', { slug: 'widget', note_type: 'thesis', content: 'x' }],
    ] as const) {
      const res = await callTool(tool, args as Record<string, unknown>);
      expect(res.isError, `${tool} ambiguous should set isError: true`).toBe(true);
      expect(toolText(res)).toMatch(/ambiguous/i);
    }

    // Unknown slug returns isError: true
    const nf = await callTool('get_repo', { slug: 'missing/repo' });
    expect(nf.isError).toBe(true);
    expect(toolText(nf)).toMatch(/not found/i);

    // Invalid date on repo_diff returns isError: true
    const badDate = await callTool('repo_diff', { slug: 'acme/widget', since: 'not-a-date' });
    expect(badDate.isError).toBe(true);
    expect(toolText(badDate)).toMatch(/Invalid since/i);

    // Caught error in audit_submit returns isError: true AND logs to stderr
    stderrSpy.mockClear();
    const badAudit = await callTool('audit_submit', {
      run: {
        slug: 'acme/widget',
        overall_status: 'pass',
        overall_posture: 'healthy',
      },
      controls: [{ control_id: 'NO-SUCH-CTRL', result: 'pass' }],
    });
    expect(badAudit.isError).toBe(true);
    expect(toolText(badAudit)).toMatch(/Audit submission failed/);
    const logged = stderrSpy.mock.calls.map(c => String(c[0])).join('\n');
    expect(logged).toMatch(/audit_submit ERROR/);

    // sync_repos blocks caller-supplied local_dirs (bc11f68c)
    const blockedDirs = await callTool('sync_repos', { local_dirs: '/etc' });
    expect(blockedDirs.isError).toBe(true);
    expect(toolText(blockedDirs)).toMatch(/CLI-only/i);

    // sync_dogfood blocks local_path
    const blockedDogfood = await callTool('sync_dogfood', { local_path: '/tmp/x' });
    expect(blockedDogfood.isError).toBe(true);
    expect(toolText(blockedDogfood)).toMatch(/CLI-only/i);
  });

  it('exercises remaining MCP tools cleanly in-process for full coverage', async () => {
    seedControls(getDb());
    const a = upsertRepo({ owner: 'acme', name: 'alpha', description: 'alpha-desc', status: 'active' });
    const b = upsertRepo({ owner: 'acme', name: 'beta', description: 'beta-desc', status: 'active' });
    upsertTech(a, { primary_language: 'TypeScript', frameworks: ['vitest'], runtime: 'node', app_shape: 'tool' });
    upsertFact(a, 'language', 'primary', 'TypeScript');
    upsertFact(a, 'framework', 'vitest', 'vitest');
    addRelationship(a, 'depends_on', b, 'uses beta');

    // Knowledge tools
    expect(parseToolJson(await callTool('get_repo', { slug: 'acme/alpha' })).slug).toBe('acme/alpha');
    expect(parseToolJson(await callTool('find_repos', { owner: 'acme' })).count).toBe(2);
    expect(parseToolJson(await callTool('search_repos', { query: 'alpha-desc' })).count).toBeGreaterThanOrEqual(1);
    expect((parseToolJson(await callTool('related_repos', { slug: 'acme/alpha' })).relationships as unknown[]).length).toBe(1);
    expect(parseToolJson(await callTool('repos_by_stack', { stack: 'typescript vitest' })).count).toBe(1);
    expect(toolText(await callTool('repo_summary', { slug: 'acme/alpha' }))).toContain('acme/alpha');
    expect(toolText(await callTool('add_repo_note', { slug: 'acme/alpha', note_type: 'thesis', content: 'core' }))).toContain('Note added');
    expect(toolText(await callTool('add_relationship', { from_slug: 'acme/beta', relation_type: 'companion_to', to_slug: 'acme/alpha' }))).toContain('Relationship added');
    expect((parseToolJson(await callTool('knowledge_stats', {})).repos as number)).toBe(2);

    // Audit tools
    const submittedRes = await callTool('audit_submit', {
      run: {
        slug: 'acme/alpha',
        overall_status: 'pass_with_findings',
        overall_posture: 'needs_attention',
      },
      controls: [{ control_id: 'TST-001', result: 'fail', notes: 'missing' }],
      findings: [{ domain: 'testing', title: 'Need tests', severity: 'high' }],
    });
    expect(submittedRes.isError).not.toBe(true);
    expect(toolText(submittedRes)).toContain('Audit submitted for acme/alpha');
    expect(parseToolJson(await callTool('audit_posture', { slug: 'acme/alpha' })).overall_posture).toBe('needs_attention');
    const portfolio = parseToolJson(await callTool('audit_portfolio', {}));
    expect(portfolio.audited_count).toBe(1);
    expect(portfolio.unaudited_count).toBe(1);
    expect(parseToolJson(await callTool('audit_findings', { severity: 'high' })).count).toBe(1);
    expect((parseToolJson(await callTool('audit_detail', { slug: 'acme/alpha' })).run as { overall_status: string }).overall_status).toBe('pass_with_findings');
    expect(parseToolJson(await callTool('audit_unaudited', {})).count).toBe(1);
    expect(parseToolJson(await callTool('audit_failing', { domain: 'testing' })).count).toBe(1);

    // Health & Ops tools
    expect(parseToolJson(await callTool('health_feed', {})).count).toBeTypeOf('number');
    expect(parseToolJson(await callTool('health_doctor', { slug: 'acme/alpha' })).slug).toBe('acme/alpha');
    expect(parseToolJson(await callTool('health_portfolio', {})).count).toBe(2);
    expect(parseToolJson(await callTool('db_fsck', {})).exit_code).toBe(0);
    expect(parseToolJson(await callTool('repo_diff', { slug: 'acme/alpha' })).slug).toBe('acme/alpha');
    expect(parseToolJson(await callTool('ops_runs', { kind: 'all' }))).toHaveProperty('fsck_runs');
    expect(parseToolJson(await callTool('suggest_dogfood', { repo: 'acme/alpha' }))).toHaveProperty('findings');

    // Lifecycle tools
    expect(toolText(await callTool('archive_repo', { slug: 'acme/beta', reason: 'done' }))).toContain('Archived: acme/beta');
    expect((await callTool('delete_repo', { slug: 'acme/beta', confirm: false })).isError).toBe(true);
    expect(parseToolJson(await callTool('delete_repo', { slug: 'acme/beta', confirm: true })).deleted).toBe(true);

    // Additional edge branches for MCP coverage
    expect(parseToolJson(await callTool('repos_by_stack', { stack: '   ' })).count).toBe(0);
    expect(parseToolJson(await callTool('ops_runs', { kind: 'fsck' }))).toHaveProperty('fsck_runs');
    expect(parseToolJson(await callTool('ops_runs', { kind: 'sync' }))).toHaveProperty('sync_runs');
    expect((await callTool('add_relationship', { from_slug: 'missing/a', relation_type: 'depends_on', to_slug: 'acme/alpha' })).isError).toBe(true);
    expect((await callTool('add_relationship', { from_slug: 'acme/alpha', relation_type: 'depends_on', to_slug: 'missing/b' })).isError).toBe(true);
    expect((await callTool('suggest_dogfood', {})).isError).toBe(true);
    expect((await callTool('suggest_dogfood', { repo: 'acme/alpha', surface: 'cli' })).isError).toBe(true);
    upsertRepo({ owner: 'acme', name: 'gamma' });
    expect(toolText(await callTool('audit_posture', { slug: 'acme/gamma' }))).toContain('not yet audited');
    expect(toolText(await callTool('audit_detail', { slug: 'acme/gamma' }))).toContain('not yet audited');
  });

  it('keeps the event loop responsive while sync_repos awaits a slow subprocess (aa8bb01d)', async () => {
    upsertRepo({ owner: 'acme', name: 'existing' });

    const order: string[] = [];
    let releaseGh!: () => void;
    const ghGate = new Promise<void>(resolve => { releaseGh = resolve; });

    mockExecFile.mockImplementation((_cmd: string, _args: string[], opts: unknown, cb?: (err: Error | null, stdout?: string, stderr?: string) => void) => {
      const callback = (typeof opts === 'function' ? opts : cb) as (err: Error | null, stdout?: string, stderr?: string) => void;
      ghGate.then(() => {
        callback(null, JSON.stringify([]), '');
      });
    });

    const syncPromise = callTool('sync_repos', { owners: 'acme' }).then(res => {
      order.push('sync_done');
      return res;
    });

    // Yield once so sync_repos enters its pending execFileAsync await
    await new Promise(resolve => setTimeout(resolve, 15));

    // Concurrent read MUST complete immediately without waiting for sync_repos!
    const statsRes = await callTool('knowledge_stats', {});
    order.push('stats_done');
    expect(parseToolJson(statsRes).repos).toBe(1);

    // Now let the slow subprocess complete
    releaseGh();
    const syncRes = await syncPromise;
    expect(syncRes.isError).not.toBe(true);
    expect(order).toEqual(['stats_done', 'sync_done']);
  });

  it('audit_portfolio includes unknown posture bucket so totals match grouped buckets (f5d95ebc)', async () => {
    seedControls(getDb());
    upsertRepo({ owner: 'acme', name: 'healthy-one' });
    upsertRepo({ owner: 'acme', name: 'unknown-one' });
    upsertRepo({ owner: 'acme', name: 'unaudited-one' });

    importAuditInline({
      run: { slug: 'acme/healthy-one', overall_status: 'pass', overall_posture: 'healthy' },
    });
    importAuditInline({
      run: { slug: 'acme/unknown-one', overall_status: 'incomplete', overall_posture: 'unknown' },
    });

    const portfolio = parseToolJson(await callTool('audit_portfolio', {}));
    const byPosture = portfolio.by_posture as Record<string, Array<{ slug: string }>>;
    expect(portfolio.audited_count).toBe(2);
    expect(portfolio.unaudited_count).toBe(1);
    expect(byPosture.healthy.map(r => r.slug)).toEqual(['acme/healthy-one']);
    expect(byPosture.unknown.map(r => r.slug)).toEqual(['acme/unknown-one']);
    const groupedTotal =
      byPosture.critical.length +
      byPosture.needs_attention.length +
      byPosture.healthy.length +
      byPosture.unknown.length;
    expect(groupedTotal).toBe(portfolio.audited_count);
  });

  it('audit_submit surfaces domain normalization warnings matching CLI behavior (f5d95ebc)', async () => {
    seedControls(getDb());
    upsertRepo({ owner: 'acme', name: 'drift-repo' });

    const res = await callTool('audit_submit', {
      run: {
        slug: 'acme/drift-repo',
        overall_status: 'pass_with_findings',
        overall_posture: 'needs_attention',
      },
      findings: [
        { domain: 'documentation', title: 'Missing API docs', severity: 'low' },
      ],
    });
    expect(res.isError).not.toBe(true);
    const text = toolText(res);
    expect(text).toContain('Audit submitted for acme/drift-repo');
    expect(text).toContain('Warnings (1):');
    expect(text).toContain('unknown domain "documentation"');
    expect(text).toContain('code_quality');
  });

  it('audit_detail includes loaded artifacts instead of dropping them (eea717bd)', async () => {
    seedControls(getDb());
    upsertRepo({ owner: 'acme', name: 'artifact-repo' });

    importAuditInline({
      run: { slug: 'acme/artifact-repo', overall_status: 'pass', overall_posture: 'healthy' },
      artifacts: [
        {
          artifact_type: 'eslint_report',
          path: 'reports/eslint.json',
          checksum: 'sha256:abc123',
          generated_by: 'eslint',
          format: 'json',
          size_bytes: 2048,
        },
      ],
    });

    const detail = parseToolJson(await callTool('audit_detail', { slug: 'acme/artifact-repo' }));
    const artifacts = detail.artifacts as Array<{
      artifact_type: string;
      path: string;
      checksum: string | null;
      generated_by: string | null;
      format: string | null;
      size_bytes: number | null;
    }>;
    expect(Array.isArray(artifacts)).toBe(true);
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0]).toEqual({
      artifact_type: 'eslint_report',
      path: 'reports/eslint.json',
      checksum: 'sha256:abc123',
      generated_by: 'eslint',
      format: 'json',
      size_bytes: 2048,
    });
  });
});
