/**
 * MCP tool annotations: every registered tool must declare ALL FOUR explicit
 * boolean behavior hints (readOnlyHint / destructiveHint / idempotentHint /
 * openWorldHint) and `tools/list` must emit them.
 *
 * Why this exists (M8ven tool-annotation pass): an MCP client (an LLM) uses
 * these hints to decide whether a tool is safe to call speculatively, safe to
 * retry, or reaches outside the local database. A missing hint forces the
 * client into the conservative "treat as unknown / Caution" path; a WRONG
 * readOnlyHint (e.g. a scan/sync/ingest tool mislabelled read-only) is worse —
 * the client may call a mutating tool believing it is side-effect-free.
 *
 * This suite pins two invariants against the live server over JSON-RPC:
 *   1. 100% of registered tools expose all four hints as real booleans.
 *   2. The readOnlyHint value is behavior-accurate — true ONLY for strictly
 *      read-only query/search handlers (zero DB writes, zero file writes, zero
 *      subprocesses), and false for every scan/sync/ingest/mutate/write tool.
 *      The audit behind each classification is recorded inline below.
 *
 * Harness mirrors mcp-server.test.ts: the server module runs main() at load and
 * speaks newline-delimited JSON-RPC over stdio, so we always drive it via a
 * child process against an isolated temp DB (cwd + rk.config.json + RK_DB_PATH).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');
const MCP = join(ROOT, 'dist', 'mcp', 'server.js');

const HINTS = ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint'] as const;
type HintKey = typeof HINTS[number];

interface ToolAnnotations {
  readOnlyHint?: unknown;
  destructiveHint?: unknown;
  idempotentHint?: unknown;
  openWorldHint?: unknown;
}
interface ListedTool {
  name: string;
  annotations?: ToolAnnotations;
}

/**
 * Behavior-accurate readOnlyHint expectations, derived from a call-graph audit
 * of every handler (anti-"Caution" rule). true = strictly read-only; false =
 * the handler (or a helper it calls) writes the DB, writes files, spawns a
 * subprocess, or hits the network.
 *
 * The non-obvious writers (the ones that LOOK like reads) are called out:
 *   - audit_controls_list: auto-seeds audit_controls (INSERT OR REPLACE) when
 *     the catalog is empty — a conditional DB write.
 *   - db_fsck: writes one db_health_runs audit row per invocation.
 *   - sync_repos / sync_dogfood: fetch from GitHub + upsert rows (network +
 *     subprocess + DB writes).
 */
const READ_ONLY_TRUE = [
  'get_repo', 'find_repos', 'search_repos', 'related_repos', 'repos_by_stack',
  'repos_needing_work', 'repo_summary', 'knowledge_stats',
  'audit_posture', 'audit_portfolio', 'audit_findings', 'audit_detail', 'audit_unaudited',
  'health_feed', 'health_doctor', 'health_portfolio',
  'repo_diff', 'ops_runs', 'repo_versions', 'suggest_dogfood', 'audit_failing',
] as const;

const READ_ONLY_FALSE = [
  'add_repo_note', 'add_relationship',       // keyed DB upserts
  'sync_repos', 'sync_dogfood',              // network + subprocess + DB writes
  'audit_submit',                            // inserts a new audit run
  'audit_controls_list',                     // auto-seeds the control catalog
  'db_fsck',                                 // writes a db_health_runs row
  'archive_repo', 'delete_repo',             // lifecycle mutation / hard-delete
] as const;

const EXPECTED_TOOL_COUNT = READ_ONLY_TRUE.length + READ_ONLY_FALSE.length; // 30

let tmpDir: string;
let dbPath: string;

/** Drive the server: initialize handshake + tools/list, return the tools. */
function listToolsFull(): { tools: ListedTool[]; status: number | null; stderr: string } {
  const rpc = (obj: Record<string, unknown>): string => JSON.stringify(obj) + '\n';
  const input = [
    rpc({
      jsonrpc: '2.0', id: 0, method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'rk-test', version: '0.0.0' },
      },
    }),
    rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  ].join('');

  const res = spawnSync('node', [MCP], {
    encoding: 'utf-8',
    timeout: 20000,
    cwd: tmpDir,
    input,
    env: { ...process.env, RK_DB_PATH: dbPath, NO_COLOR: '1' },
  });

  const tools: ListedTool[] = [];
  for (const raw of (res.stdout || '').split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line) as { id?: number; result?: { tools?: ListedTool[] } };
      if (msg.id === 1 && msg.result?.tools) tools.push(...msg.result.tools);
    } catch { /* non-JSON log noise on stdout — ignore */ }
  }
  return { tools, status: res.status, stderr: res.stderr || '' };
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(ROOT, '.tmp-mcp-ann-'));
  dbPath = join(tmpDir, 'knowledge.db');
  writeFileSync(
    join(tmpDir, 'rk.config.json'),
    JSON.stringify({ dbPath, owners: [], localDirs: [], artifactsRoot: join(tmpDir, 'artifacts') }, null, 2),
    'utf-8',
  );
});

afterEach(() => {
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('MCP tool annotations — all four behavior hints on 100% of tools', () => {
  if (!existsSync(MCP)) {
    it.skip('dist/mcp/server.js not built — skip', () => {});
    return;
  }

  it('tools/list emits all four explicit boolean hints on every registered tool', () => {
    const { tools, status } = listToolsFull();
    expect(status === 0 || status === null).toBe(true);

    // Sanity: we actually got a tool list back.
    expect(tools.length).toBeGreaterThanOrEqual(EXPECTED_TOOL_COUNT);

    // 100% coverage: every tool carries an annotations block whose four hints
    // are all real booleans (not undefined, not a string "true").
    const offenders: string[] = [];
    for (const tool of tools) {
      const a = tool.annotations ?? {};
      const missing = HINTS.filter((h: HintKey) => typeof a[h] !== 'boolean');
      if (missing.length) offenders.push(`${tool.name}: missing/!boolean [${missing.join(', ')}]`);
    }
    expect(offenders, `tools missing explicit boolean hints:\n${offenders.join('\n')}`).toEqual([]);
  });

  it('declares annotations for exactly the known registered tool set', () => {
    const { tools } = listToolsFull();
    const got = tools.map((t) => t.name).sort();
    const expected = [...READ_ONLY_TRUE, ...READ_ONLY_FALSE].sort();
    expect(got).toEqual(expected);
  });

  it('readOnlyHint is behavior-accurate: true only for strict read-only handlers (anti-Caution)', () => {
    const { tools } = listToolsFull();
    const byName = new Map(tools.map((t) => [t.name, t]));

    for (const name of READ_ONLY_TRUE) {
      const a = byName.get(name)?.annotations;
      expect(a, `tool ${name} not found in tools/list`).toBeDefined();
      expect(a!.readOnlyHint, `${name} should be readOnlyHint:true`).toBe(true);
    }

    for (const name of READ_ONLY_FALSE) {
      const a = byName.get(name)?.annotations;
      expect(a, `tool ${name} not found in tools/list`).toBeDefined();
      expect(a!.readOnlyHint, `${name} writes/syncs/execs — must be readOnlyHint:false`).toBe(false);
    }
  });

  it('a read-only tool is never flagged destructive; writers that refresh external state are open-world', () => {
    const { tools } = listToolsFull();
    const byName = new Map(tools.map((t) => [t.name, t.annotations]));

    // destructiveHint is only meaningful when readOnlyHint===false, but a
    // read-only tool must never advertise destructive updates.
    for (const name of READ_ONLY_TRUE) {
      expect(byName.get(name)?.destructiveHint, `${name} is read-only; destructiveHint must be false`).toBe(false);
    }

    // delete_repo is the one hard-delete (irreversible FK cascade).
    expect(byName.get('delete_repo')?.destructiveHint, 'delete_repo is a hard-delete').toBe(true);
    // archive_repo is the reversible alternative — not destructive.
    expect(byName.get('archive_repo')?.destructiveHint, 'archive_repo is reversible').toBe(false);

    // The sync tools reach GitHub (network/subprocess) → open world. Every
    // other tool's domain is the local SQLite DB → closed world.
    expect(byName.get('sync_repos')?.openWorldHint).toBe(true);
    expect(byName.get('sync_dogfood')?.openWorldHint).toBe(true);
    for (const name of READ_ONLY_TRUE) {
      expect(byName.get(name)?.openWorldHint, `${name} is DB-only; openWorldHint must be false`).toBe(false);
    }
  });
});
