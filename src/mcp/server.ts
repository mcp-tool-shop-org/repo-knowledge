#!/usr/bin/env node
/**
 * repo-knowledge MCP server
 *
 * Exposes the knowledge catalog to Claude and other MCP clients.
 * Exports a side-effect-free `createMcpServer(options)` factory for
 * programmatic embedding and in-process Vitest tests, and only binds
 * `StdioServerTransport` when launched directly (or via `startMcpServer()`).
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import {
  openDb, closeDb, getDb, getRepo, findRepos, getRelated,
  getStats, upsertNote,
  addRelationship as addRel,
  archiveRepoBySlug, deleteRepoBySlug,
  listPublishedVersions,
  listDbHealthRuns, listSyncRuns,
  resolveRepoByRef,
  NOTE_TYPES, RELATION_TYPES, REPO_STATUSES, PUBLISHED_VERSION_CHANNELS,
} from '../db/init.js';
import type { RepoFilters, RepoRow } from '../db/init.js';
import { queryAll, queryCount } from '../db/row-decoders.js';
import { searchRepos } from '../search/fts.js';
import { fullSync } from '../sync/index.js';
import { syncDogfood } from '../sync/dogfood.js';
import { suggestByRepo, suggestBySurface } from '../sync/dogfood-suggest.js';
import { seedControls, DOMAINS } from '../audit/controls.js';
import type { Domain } from '../audit/controls.js';
import { importAuditInline } from '../audit/import.js';
import {
  getLatestAudit, getAuditPosture, getPortfolioPosture,
  findByAuditStatus, getOpenFindings,
} from '../audit/queries.js';
import {
  buildFeed,
  buildRepoDoctor,
  buildHealthTable,
  runFsck,
  getRepoDiff,
} from '../health/index.js';
import { resolveConfig } from '../config.js';
import type { RkConfig } from '../config.js';

const require = createRequire(import.meta.url);
const { version: pkgVersion } = require('../../package.json') as { version: string };

const DOMAINS_TUPLE = DOMAINS as [Domain, ...Domain[]];
const CHANNELS_TUPLE = PUBLISHED_VERSION_CHANNELS as unknown as [string, ...string[]];

type ToolTextResult = {
  isError?: true;
  content: [{ type: 'text'; text: string }];
};

function okResponse(text: string): ToolTextResult {
  return { content: [{ type: 'text' as const, text }] };
}

function errorResponse(text: string): ToolTextResult {
  return { isError: true as const, content: [{ type: 'text' as const, text }] };
}

function notFoundMessage(slug: string): string {
  return `Repo "${slug}" not found. Use find_repos (with no filters to list all) to see indexed repos, or sync_repos to fetch new ones from configured owners.`;
}

function ambiguousMessage(slug: string, candidates: string[]): string {
  return `Ambiguous slug "${slug}" matches ${candidates.length} repos: ${candidates.join(', ')}. Pass the full slug to disambiguate.`;
}

function resolveRepoOrError(
  slug: string,
): { ok: true; id: number; canonical: string; repo: RepoRow } | { ok: false; response: ToolTextResult } {
  const lookup = resolveRepoByRef(slug);
  if (lookup.status === 'not_found') {
    return { ok: false, response: errorResponse(notFoundMessage(slug)) };
  }
  if (lookup.status === 'ambiguous') {
    return { ok: false, response: errorResponse(ambiguousMessage(slug, lookup.matches.map((m) => m.slug))) };
  }
  return { ok: true, id: lookup.repo.id, canonical: lookup.repo.slug, repo: lookup.repo };
}

function tryParse(json: string | null | undefined): unknown {
  if (!json) return null;
  try { return JSON.parse(json); } catch { return json; }
}

function redactArgs(args: unknown): string {
  if (args == null || typeof args !== 'object') return '{}';
  const out: string[] = [];
  for (const [k, v] of Object.entries(args as Record<string, unknown>)) {
    let preview: string;
    if (typeof v === 'string') {
      preview = v.length > 40 ? `"${v.slice(0, 40)}…"` : `"${v}"`;
    } else if (typeof v === 'number' || typeof v === 'boolean' || v == null) {
      preview = String(v);
    } else {
      preview = Array.isArray(v) ? `[${v.length}]` : '{…}';
    }
    out.push(`${k}=${preview}`);
  }
  return `{${out.join(', ')}}`;
}

export interface CreateMcpServerOptions {
  /** Override resolved config (e.g. `{ dbPath }` for isolated tests). */
  config?: Partial<RkConfig>;
  /**
   * When true (default), opens `config.dbPath` via `openDb()`.
   * Set false if the caller has already opened the DB handle.
   */
  openDatabase?: boolean;
}

export interface CreatedMcpServer {
  server: McpServer;
  config: RkConfig;
  close: () => Promise<void>;
}

/**
 * Create and wire a repo-knowledge McpServer instance without binding stdio.
 * Safe to import in Vitest or embed with `InMemoryTransport`.
 */
export function createMcpServer(options: CreateMcpServerOptions = {}): CreatedMcpServer {
  const config = resolveConfig(options.config);
  const shouldOpenDb = options.openDatabase ?? true;
  if (shouldOpenDb) {
    openDb(config.dbPath);
  }

  const server = new McpServer({
    name: 'repo-knowledge',
    version: pkgVersion,
    description: 'Repo knowledge system — structured catalog with full-text search',
  });

  // Wrap server.tool so every handler logs tool name + redacted args on entry
  // and any thrown error to stderr (stdout stays reserved for JSON-RPC).
  const rawTool = server.tool.bind(server);
  server.tool = ((...regArgs: unknown[]) => {
    const name = typeof regArgs[0] === 'string' ? regArgs[0] : '<unknown>';
    const handlerIdx = regArgs.length - 1;
    const handler = regArgs[handlerIdx];
    if (typeof handler === 'function') {
      const orig = handler as (...a: unknown[]) => unknown;
      regArgs[handlerIdx] = async (...callArgs: unknown[]) => {
        console.error(`[mcp] tool=${name} args=${redactArgs(callArgs[0])}`);
        try {
          return await orig(...callArgs);
        } catch (e: unknown) {
          const message = e instanceof Error ? e.message : String(e);
          console.error(`[mcp] tool=${name} ERROR: ${message}`);
          throw e;
        }
      };
    }
    return (rawTool as (...a: unknown[]) => unknown)(...regArgs);
  }) as typeof server.tool;

  // ─── get_repo ────────────────────────────────────────────────────────────────
  server.tool(
    'get_repo',
    'Get full knowledge dump for a repo. Includes tech, notes, facts, releases, relationships.',
    { slug: z.string().describe('Repo slug (owner/name) or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;

      const repo = getRepo(resolved.canonical);
      if (!repo) return errorResponse(notFoundMessage(slug));

      if (repo.tech?.frameworks && typeof repo.tech.frameworks === 'string') {
        try { repo.tech.frameworks = JSON.parse(repo.tech.frameworks); } catch { /* ignore */ }
      }
      if (repo.tech?.platform_targets && typeof repo.tech.platform_targets === 'string') {
        try { repo.tech.platform_targets = JSON.parse(repo.tech.platform_targets); } catch { /* ignore */ }
      }
      if (repo.tech?.languages && typeof repo.tech.languages === 'string') {
        try { repo.tech.languages = JSON.parse(repo.tech.languages); } catch { /* ignore */ }
      }

      const docs = (repo.docs || []).map((d) => ({
        path: d.path,
        doc_type: d.doc_type,
        title: d.title,
        summary: d.summary,
        last_indexed_at: d.last_indexed_at,
      }));

      const { local_path, forge_vault_path, ...rest } = repo;
      const host_local =
        local_path != null || forge_vault_path != null
          ? { local_path: local_path ?? null, forge_vault_path: forge_vault_path ?? null }
          : undefined;

      return okResponse(JSON.stringify({ ...rest, host_local, docs }, null, 2));
    },
  );

  // ─── find_repos ──────────────────────────────────────────────────────────────
  server.tool(
    'find_repos',
    'Filter repos by owner, status, category, language, framework, or app shape.',
    {
      owner: z.string().optional().describe('GitHub owner'),
      status: z.enum(REPO_STATUSES as unknown as [string, ...string[]]).optional(),
      category: z.string().optional().describe('product | tool | library | experiment | blueprint | marketing'),
      language: z.string().optional().describe('Primary language'),
      framework: z.string().optional().describe('Framework name'),
      app_shape: z.string().optional().describe('cli | desktop | web | library | mcp-server | api | game'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (filters) => {
      const repos = findRepos(filters as RepoFilters);
      const summary = repos.map((r) => ({
        slug: r.slug,
        description: r.description,
        status: r.status,
        category: r.category,
        language: r.primary_language,
        shape: r.app_shape,
      }));
      return okResponse(JSON.stringify({ count: repos.length, repos: summary }, null, 2));
    },
  );

  // ─── search_repos ────────────────────────────────────────────────────────────
  server.tool(
    'search_repos',
    'Full-text search across all indexed content: docs, notes, repo descriptions. Use this when you remember a concept but not the repo name.',
    {
      query: z.string().describe('Search query (natural language or keywords)'),
      limit: z.number().int().min(1).max(100).optional().default(10).describe('Max results (1–100)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ query, limit }) => {
      const results = searchRepos(query, { limit });
      return okResponse(JSON.stringify({ query, count: results.length, results }, null, 2));
    },
  );

  // ─── related_repos ───────────────────────────────────────────────────────────
  server.tool(
    'related_repos',
    'Show repos related to a given repo (dependencies, companions, successors, etc).',
    { slug: z.string().describe('Repo slug or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const related = getRelated(resolved.id);
      return okResponse(JSON.stringify({ slug: resolved.canonical, relationships: related }, null, 2));
    },
  );

  // ─── repos_by_stack ──────────────────────────────────────────────────────────
  server.tool(
    'repos_by_stack',
    'Find repos using a specific tech stack combination. Example: "tauri react" or "python mcp".',
    {
      stack: z.string().min(1).describe('Space-separated tech terms to match'),
      limit: z.number().int().min(1).max(100).optional().default(100).describe('Max repos to return (1–100)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ stack, limit }) => {
      const terms = stack.toLowerCase().split(/\s+/).filter(Boolean);
      if (terms.length === 0) {
        return okResponse(JSON.stringify({
          stack,
          count: 0,
          repos: [],
          hint: 'Provide one or more tech terms, e.g. "tauri react" or "python mcp".',
        }, null, 2));
      }
      const db = getDb();

      const allRepos = queryAll<{
        id: number;
        slug: string;
        description: string | null;
        status: string | null;
        primary_language: string | null;
        frameworks: string | null;
        runtime: string | null;
        app_shape: string | null;
        package_manager: string | null;
      }>(db, `
        SELECT r.id, r.slug, r.description, r.status,
               t.primary_language, t.frameworks, t.runtime, t.app_shape, t.package_manager
        FROM repos r
        LEFT JOIN repo_tech t ON t.repo_id = r.id
      `);

      const allMatches = allRepos.filter((r) => {
        const haystack = [
          r.primary_language, r.frameworks, r.runtime, r.app_shape, r.package_manager,
        ].filter(Boolean).join(' ').toLowerCase();
        return terms.every((term) => haystack.includes(term));
      });

      const matches = allMatches.slice(0, limit);

      return okResponse(JSON.stringify({
        stack,
        count: allMatches.length,
        returned: matches.length,
        repos: matches.map((r) => ({
          slug: r.slug,
          description: r.description,
          status: r.status,
          language: r.primary_language,
          shape: r.app_shape,
          frameworks: tryParse(r.frameworks),
        })),
      }, null, 2));
    },
  );

  // ─── repos_needing_work ──────────────────────────────────────────────────────
  server.tool(
    'repos_needing_work',
    'Find repos that need attention: unaudited, stale, have warnings, or need next steps.',
    {
      type: z.enum(['stale', 'unaudited', 'warnings', 'next_steps', 'all']).optional().default('all')
        .describe('What kind of work to look for'),
      limit: z.number().int().min(1).max(100).optional().default(100).describe('Max rows per category (1–100)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ type, limit }) => {
      const db = getDb();
      const results: Record<string, unknown[]> = {};

      if (type === 'all' || type === 'stale') {
        results.stale = queryAll(db, `
          SELECT slug, pushed_at, status FROM repos
          WHERE pushed_at < datetime('now', '-60 days') AND status = 'active'
          ORDER BY pushed_at ASC
          LIMIT ?
        `, [limit]);
      }

      if (type === 'all' || type === 'unaudited') {
        // Query audit_runs (where importAudit / importAuditInline write), matching audit_unaudited.
        results.unaudited = queryAll(db, `
          SELECT r.slug, r.status FROM repos r
          WHERE NOT EXISTS (SELECT 1 FROM audit_runs a WHERE a.repo_id = r.id)
          AND r.status != 'archived'
          ORDER BY r.slug
          LIMIT ?
        `, [limit]);
      }

      if (type === 'all' || type === 'warnings') {
        results.warnings = queryAll(db, `
          SELECT r.slug, n.title, n.content FROM repo_notes n
          JOIN repos r ON r.id = n.repo_id
          WHERE n.note_type IN ('warning', 'drift_risk', 'pain_point')
          ORDER BY n.updated_at DESC
          LIMIT ?
        `, [limit]);
      }

      if (type === 'all' || type === 'next_steps') {
        results.next_steps = queryAll(db, `
          SELECT r.slug, n.title, n.content FROM repo_notes n
          JOIN repos r ON r.id = n.repo_id
          WHERE n.note_type = 'next_step'
          ORDER BY n.updated_at DESC
          LIMIT ?
        `, [limit]);
      }

      return okResponse(JSON.stringify(results, null, 2));
    },
  );

  // ─── repo_summary ────────────────────────────────────────────────────────────
  server.tool(
    'repo_summary',
    'Compact one-paragraph summary of a repo: what it is, what stack, what state, what is next.',
    { slug: z.string().describe('Repo slug or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;

      const repo = getRepo(resolved.canonical);
      if (!repo) return errorResponse(notFoundMessage(slug));

      const fwsRaw = repo.tech?.frameworks;
      const fwsParsed = Array.isArray(fwsRaw) ? fwsRaw : tryParse(fwsRaw as string | null | undefined);
      const fws: string[] = Array.isArray(fwsParsed) ? (fwsParsed as string[]) : [];
      const nextStep = repo.notes?.find((n) => n.note_type === 'next_step');
      const thesis = repo.notes?.find((n) => n.note_type === 'thesis');
      const warnings = repo.notes?.filter(
        (n) => n.note_type === 'warning' || n.note_type === 'drift_risk',
      ) || [];
      const latestRelease = repo.releases?.[0];

      const parts: string[] = [];
      parts.push(`**${repo.slug}** — ${repo.description || 'no description'}`);
      if (thesis) parts.push(`Thesis: ${thesis.content}`);
      parts.push(`Stack: ${repo.tech?.primary_language || '?'} ${fws.length ? '+ ' + fws.join(', ') : ''} (${repo.tech?.app_shape || '?'})`);
      parts.push(`Status: ${repo.status}${repo.stage ? ' / ' + repo.stage : ''}`);
      if (latestRelease) parts.push(`Latest release: ${latestRelease.tag} (${latestRelease.published_at || 'n/a'})`);
      if (nextStep) parts.push(`Next: ${nextStep.content}`);
      if (warnings.length) parts.push(`Warnings: ${warnings.map((w) => w.content).join('; ')}`);

      return okResponse(parts.join('\n'));
    },
  );

  // ─── add_repo_note ───────────────────────────────────────────────────────────
  server.tool(
    'add_repo_note',
    'Add a knowledge note to a repo. Use for thesis, architecture, warnings, next steps, etc.',
    {
      slug: z.string().describe('Repo slug or partial name'),
      note_type: z.enum(NOTE_TYPES as unknown as [string, ...string[]]),
      title: z.string().optional().describe('Short note title'),
      content: z.string().describe('Note content'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug, note_type, title, content }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;

      upsertNote(resolved.id, note_type, title || note_type, content);
      return okResponse(`Note added to ${resolved.canonical} [${note_type}]: ${title || note_type}`);
    },
  );

  // ─── add_relationship ────────────────────────────────────────────────────────
  server.tool(
    'add_relationship',
    'Record a relationship between two repos.',
    {
      from_slug: z.string().describe('Source repo slug'),
      relation_type: z.enum(RELATION_TYPES as unknown as [string, ...string[]]),
      to_slug: z.string().describe('Target repo slug'),
      note: z.string().optional().describe('Optional context about the relationship'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ from_slug, relation_type, to_slug, note }) => {
      const fromResolved = resolveRepoOrError(from_slug);
      if (!fromResolved.ok) return fromResolved.response;
      const toResolved = resolveRepoOrError(to_slug);
      if (!toResolved.ok) return toResolved.response;

      addRel(fromResolved.id, relation_type, toResolved.id, note);
      return okResponse(`Relationship added: ${fromResolved.canonical} ${relation_type} ${toResolved.canonical}`);
    },
  );

  // ─── knowledge_stats ─────────────────────────────────────────────────────────
  server.tool(
    'knowledge_stats',
    'Show database statistics: counts of repos, notes, docs, facts, releases, relationships.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => {
      const stats = getStats();
      return okResponse(JSON.stringify(stats, null, 2));
    },
  );

  // ─── sync_repos ──────────────────────────────────────────────────────────────
  server.tool(
    'sync_repos',
    'Trigger a full sync: GitHub metadata + configured local repo directories with incremental search updates. Local directory overrides are CLI-only.',
    {
      owners: z.string().optional().default('')
        .describe('Comma-separated GitHub owners'),
      local_dirs: z.string().optional()
        .describe('Unsupported over MCP (CLI-only). Omit to sync configured localDirs.'),
      include_releases: z.boolean().optional().default(false)
        .describe('Also sync releases (slower)'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async ({ owners, local_dirs, include_releases }) => {
      if (local_dirs !== undefined) {
        return errorResponse('Local directory overrides are CLI-only. Omit local_dirs to sync configured localDirs.');
      }
      const syncOwners = owners ? owners.split(',').filter(Boolean) : config.owners;

      const result = await fullSync({
        dbPath: config.dbPath,
        owners: syncOwners,
        localDirs: config.localDirs,
        includeReleases: include_releases,
      });
      return okResponse(JSON.stringify({
        stats: result.stats,
        github_errors: result.github.errors.length,
        local_errors: result.local.errors.length,
        vanished: result.github.vanished,
      }, null, 2));
    },
  );

  // ─── sync_dogfood ────────────────────────────────────────────────────────────
  server.tool(
    'sync_dogfood',
    'Sync dogfood evidence from dogfood-lab/testing-os into repo_facts. One-way read — testing-os remains write authority.',
    {
      local_path: z.string().optional()
        .describe('Unsupported over MCP. Omit to fetch public evidence.'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async ({ local_path }) => {
      if (local_path !== undefined) {
        return errorResponse('Local checkout sync is CLI-only.');
      }
      const result = await syncDogfood({});
      return okResponse(JSON.stringify(result, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // AUDIT TOOLS
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── audit_posture ───────────────────────────────────────────────────────────
  server.tool(
    'audit_posture',
    'Get audit posture for a repo: last audit date, status, open findings by severity, failed domains, pass rate.',
    { slug: z.string().describe('Repo slug or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const posture = getAuditPosture(resolved.id);
      if (!posture) return okResponse(`${resolved.canonical}: not yet audited`);
      return okResponse(JSON.stringify({ slug: resolved.canonical, ...posture }, null, 2));
    },
  );

  // ─── audit_portfolio ─────────────────────────────────────────────────────────
  server.tool(
    'audit_portfolio',
    'Portfolio-wide audit posture: all repos with their latest audit status, grouped by posture (critical/needs_attention/healthy/unknown/unaudited).',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => {
      const portfolio = getPortfolioPosture();
      const audited = portfolio.filter((r) => r.overall_posture);
      const unaudited = portfolio.filter((r) => !r.overall_posture);

      return okResponse(JSON.stringify({
        audited_count: audited.length,
        unaudited_count: unaudited.length,
        by_posture: {
          critical: audited.filter((r) => r.overall_posture === 'critical'),
          needs_attention: audited.filter((r) => r.overall_posture === 'needs_attention'),
          healthy: audited.filter((r) => r.overall_posture === 'healthy'),
          unknown: audited.filter((r) => r.overall_posture === 'unknown'),
        },
        unaudited: unaudited.map((r) => r.slug),
      }, null, 2));
    },
  );

  // ─── audit_findings ──────────────────────────────────────────────────────────
  server.tool(
    'audit_findings',
    'List open audit findings across the portfolio. Filter by severity or domain.',
    {
      severity: z.enum(['critical', 'high', 'medium', 'low', 'info']).optional(),
      domain: z.enum(DOMAINS_TUPLE).optional(),
      limit: z.number().int().min(1).max(100).optional().default(30),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async (filters) => {
      const findings = getOpenFindings(filters);
      return okResponse(JSON.stringify({
        count: findings.length,
        findings: findings.map((f) => ({
          slug: f.slug,
          severity: f.severity,
          domain: f.domain,
          title: f.title,
          remediation: f.remediation,
          status: f.status,
        })),
      }, null, 2));
    },
  );

  // ─── audit_detail ────────────────────────────────────────────────────────────
  server.tool(
    'audit_detail',
    'Get the full latest audit for a repo: all control results, findings, metrics, and artifacts.',
    { slug: z.string().describe('Repo slug or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const audit = getLatestAudit(resolved.id);
      if (!audit) return okResponse(`${resolved.canonical}: not yet audited`);

      const response = {
        run: {
          id: audit.id, slug: audit.slug, overall_status: audit.overall_status,
          overall_posture: audit.overall_posture, scope_level: audit.scope_level,
          started_at: audit.started_at, commit_sha: audit.commit_sha,
          summary: audit.summary, blocking_release: !!audit.blocking_release,
        },
        controls: (audit.controls || []).map((c) => ({
          id: c.control_id, domain: c.domain, title: c.control_title,
          result: c.result, notes: c.notes, measured_value: c.measured_value,
        })),
        findings: (audit.findings || []).map((f) => ({
          severity: f.severity, domain: f.domain, title: f.title,
          status: f.status, location: f.location, remediation: f.remediation,
        })),
        metrics: audit.metrics,
        artifacts: (audit.artifacts || []).map((a) => ({
          artifact_type: a.artifact_type,
          path: a.path,
          checksum: a.checksum,
          generated_by: a.generated_by,
          format: a.format,
          size_bytes: a.size_bytes,
        })),
      };

      return okResponse(JSON.stringify(response, null, 2));
    },
  );

  // ─── audit_submit ────────────────────────────────────────────────────────────
  server.tool(
    'audit_submit',
    'Submit audit results for a repo. This is the primary ingestion tool for Claude auditors. Accepts the full audit payload: run metadata, control results, findings, and metrics.',
    {
      run: z.object({
        slug: z.string(),
        commit_sha: z.string().optional(),
        branch: z.string().optional(),
        auditor: z.string().optional().default('claude'),
        scope_level: z.enum(['core', 'full', 'deep']).optional().default('core'),
        overall_status: z.enum(['pass', 'pass_with_findings', 'fail', 'incomplete']),
        overall_posture: z.enum(['healthy', 'needs_attention', 'critical', 'unknown']),
        domains_checked: z.array(z.string()).optional(),
        summary: z.string().optional(),
        blocking_release: z.boolean().optional().default(false),
        started_at: z.string().optional(),
        completed_at: z.string().optional(),
      }),
      controls: z.array(z.object({
        control_id: z.string(),
        result: z.enum(['pass', 'fail', 'warn', 'not_applicable', 'not_run', 'error']),
        notes: z.string().optional(),
        tool_source: z.string().optional(),
        measured_value: z.string().optional(),
      })).optional(),
      findings: z.array(z.object({
        domain: z.string(),
        control_id: z.string().optional(),
        title: z.string(),
        description: z.string().optional(),
        severity: z.enum(['critical', 'high', 'medium', 'low', 'info']),
        confidence: z.enum(['high', 'medium', 'low']).optional().default('high'),
        status: z.enum(['open', 'in_progress', 'fixed', 'accepted_risk', 'false_positive', 'mitigated']).optional().default('open'),
        location: z.string().optional(),
        tool_source: z.string().optional(),
        remediation: z.string().optional(),
        cve_id: z.string().optional(),
        cvss_score: z.number().optional(),
      })).optional(),
      metrics: z.object({
        critical_count: z.number().optional().default(0),
        high_count: z.number().optional().default(0),
        medium_count: z.number().optional().default(0),
        low_count: z.number().optional().default(0),
        info_count: z.number().optional().default(0),
        coverage_percent: z.number().optional(),
        test_count: z.number().optional(),
        outdated_dependencies: z.number().optional(),
        vulnerable_dependencies: z.number().optional(),
        secrets_found: z.number().optional().default(0),
        sbom_present: z.boolean().optional().default(false),
        backup_plan_present: z.boolean().optional().default(false),
        license_issues: z.number().optional().default(0),
        controls_passed: z.number().optional().default(0),
        controls_failed: z.number().optional().default(0),
        controls_warned: z.number().optional().default(0),
        controls_skipped: z.number().optional().default(0),
        controls_total: z.number().optional().default(0),
        pass_rate: z.number().optional(),
      }).optional(),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async ({ run, controls, findings, metrics }) => {
      try {
        const result = importAuditInline({ run, controls, findings, metrics });
        const summary = `Audit submitted for ${run.slug}: run #${result.runId}, ${result.controls} controls, ${result.findings} findings`;
        if (result.warnings?.length) {
          const warningLines = result.warnings.map((w) => `- ${w}`).join('\n');
          return okResponse(`${summary}\nWarnings (${result.warnings.length}):\n${warningLines}`);
        }
        return okResponse(summary);
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[mcp] tool=audit_submit ERROR: ${message}`);
        return errorResponse(`Audit submission failed: ${message}`);
      }
    },
  );

  // ─── audit_controls_list ─────────────────────────────────────────────────────
  server.tool(
    'audit_controls_list',
    'List all canonical audit controls, optionally filtered by domain. Use this to know what control IDs to reference when submitting audit results.',
    {
      domain: z.enum(DOMAINS_TUPLE).optional().describe('Filter to a specific domain'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ domain }) => {
      const db = getDb();
      interface ControlRow {
        id: string;
        domain: string;
        title: string;
        severity: string;
        automated: number;
        tool_hint: string | null;
      }

      // Seed only when audit_controls itself is empty, then apply any domain filter.
      const totalControls = queryCount(db, 'SELECT COUNT(*) AS c FROM audit_controls');
      if (totalControls === 0) {
        seedControls(db);
      }

      const controls = domain
        ? queryAll<ControlRow>(db, 'SELECT * FROM audit_controls WHERE domain = ? ORDER BY id', [domain])
        : queryAll<ControlRow>(db, 'SELECT * FROM audit_controls ORDER BY domain, id');

      return okResponse(JSON.stringify({
        count: controls.length,
        controls: controls.map((c) => ({
          id: c.id,
          domain: c.domain,
          title: c.title,
          severity: c.severity,
          automated: !!c.automated,
          tool_hint: c.tool_hint,
        })),
      }, null, 2));
    },
  );

  // ─── audit_unaudited ─────────────────────────────────────────────────────────
  server.tool(
    'audit_unaudited',
    'List repos that have no audit runs yet.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => {
      const repos = findByAuditStatus({ unaudited: true });
      return okResponse(JSON.stringify({
        count: repos.length,
        repos: repos.map((r) => ({
          slug: r.slug,
          language: r.primary_language,
          shape: r.app_shape,
          status: r.status,
        })),
      }, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // BUILD-HEALTH TOOLS (MCP-001) — DB-only reads, no network refresh
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── health_feed ─────────────────────────────────────────────────────────────
  server.tool(
    'health_feed',
    'Build-health change feed across the whole portfolio: audit deltas, newly-unpinned actions, broken CI streaks, toolchain drift. DB-only read (no registry/network refresh) — reflects state as of the last `rk sync`.',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => {
      const events = buildFeed();
      return okResponse(JSON.stringify({ count: events.length, events }, null, 2));
    },
  );

  // ─── health_doctor ───────────────────────────────────────────────────────────
  server.tool(
    'health_doctor',
    'Single-repo build-health deep dive: CI, declared/observed toolchain + drift, dep-audit (with CVE IDs) and history, workflow actions + permissions. DB-only read (no network refresh).',
    { slug: z.string().describe('Repo slug or partial name') },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const report = buildRepoDoctor(resolved.canonical);
      if (!report) return errorResponse(notFoundMessage(slug));
      return okResponse(JSON.stringify(report, null, 2));
    },
  );

  // ─── health_portfolio ────────────────────────────────────────────────────────
  server.tool(
    'health_portfolio',
    'Portfolio health rollup — one row per repo with CI / dep / action-pin health grades + toolchain-drift flag and inline detail. DB-only read (no network refresh).',
    {},
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async () => {
      const rows = buildHealthTable();
      return okResponse(JSON.stringify({ count: rows.length, rows }, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // OPERATIONAL HYGIENE TOOLS (MCP-002)
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── db_fsck ─────────────────────────────────────────────────────────────────
  server.tool(
    'db_fsck',
    'Run the DB-integrity checker: orphan rows, broken relationships, missing local paths, FTS row-count mismatch, invalid lifecycle status, incomplete sync runs. SIDE EFFECT: writes one db_health_runs audit row per call (the run_id is returned). Pass strict=true to make any dirty check yield exit_code=1 (CI gate).',
    {
      strict: z.boolean().optional().default(false)
        .describe('When true, any non-zero check count yields exit_code=1 (default: informational, exit_code always 0)'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    async ({ strict }) => {
      const report = runFsck({ strict });
      return okResponse(JSON.stringify(report, null, 2));
    },
  );

  // ─── repo_diff ───────────────────────────────────────────────────────────────
  server.tool(
    'repo_diff',
    'Per-repo DB-entry change history within a time window: notes added, audit runs, dep-audit severity deltas, published versions. Default window is the last 7 days. DB-only read.',
    {
      slug: z.string().describe('Repo slug or partial name'),
      since: z.string().optional()
        .describe('Lower bound (inclusive), e.g. "2026-06-01" or an ISO timestamp. Defaults to 7 days before `until`.'),
      until: z.string().optional()
        .describe('Upper bound (inclusive), e.g. "2026-06-20". Defaults to now. A date-only value covers the whole day.'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug, since, until }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      try {
        const report = getRepoDiff(resolved.canonical, { since, until });
        if (!report) return errorResponse(notFoundMessage(slug));
        return okResponse(JSON.stringify(report, null, 2));
      } catch (e: unknown) {
        const message = e instanceof Error ? e.message : String(e);
        console.error(`[mcp] tool=repo_diff ERROR: ${message}`);
        return errorResponse(message);
      }
    },
  );

  // ─── ops_runs ────────────────────────────────────────────────────────────────
  server.tool(
    'ops_runs',
    'List recent operational run rows: db_health_runs (fsck) and/or sync_runs. Read-only audit trail. Use kind to scope to one table.',
    {
      kind: z.enum(['fsck', 'sync', 'all']).optional().default('all')
        .describe('Which run trail to return (default: all)'),
      limit: z.number().int().min(1).max(100).optional().default(20)
        .describe('Max rows per trail (1–100)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ kind, limit }) => {
      const out: Record<string, unknown> = {};
      if (kind === 'all' || kind === 'fsck') out.fsck_runs = listDbHealthRuns(limit);
      if (kind === 'all' || kind === 'sync') out.sync_runs = listSyncRuns(limit);
      return okResponse(JSON.stringify(out, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // LIFECYCLE MUTATION TOOLS (MCP-004)
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── archive_repo ────────────────────────────────────────────────────────────
  server.tool(
    'archive_repo',
    'Mark a repo archived (lifecycle_status=archived, deprecated_at=now). Preserves all notes/findings — this is the reversible alternative to delete_repo. If reason is given it is recorded as a warning note. Re-archiving is idempotent (re-confirms deprecated_at).',
    {
      slug: z.string().describe('Repo slug or partial name'),
      reason: z.string().optional().describe('Reason for archiving (recorded as a warning note)'),
    },
    { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug, reason }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const result = archiveRepoBySlug(resolved.canonical, { reason });
      if (!result.archived) return errorResponse(notFoundMessage(slug));
      if (reason) {
        upsertNote(resolved.id, 'warning', 'Archived', `Archived: ${reason}`);
      }
      return okResponse(`Archived: ${resolved.canonical}${reason ? ` (reason recorded)` : ''}`);
    },
  );

  // ─── delete_repo ─────────────────────────────────────────────────────────────
  server.tool(
    'delete_repo',
    'HARD-DELETE a repo and all related rows (notes, facts, docs, relationships, audit runs — FK cascade). IRREVERSIBLE. There is no interactive prompt over MCP, so `confirm` MUST be literally true to proceed; any other value refuses. Prefer archive_repo when you only want to mark a repo dead.',
    {
      slug: z.string().describe('Repo slug or partial name'),
      confirm: z.boolean().describe('Must be literally true to proceed — the explicit gate for this irreversible action'),
    },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    async ({ slug, confirm }) => {
      if (confirm !== true) {
        return errorResponse(
          `Refused: delete_repo is irreversible and requires confirm=true. Re-call with { "slug": "${slug}", "confirm": true } to proceed, or use archive_repo to mark the repo dead without deleting it.`,
        );
      }
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const result = deleteRepoBySlug(resolved.canonical);
      if (!result.deleted) return errorResponse(notFoundMessage(slug));
      return okResponse(JSON.stringify({ deleted: true, slug: resolved.canonical, cascaded_rows: result.cascaded_rows }, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // PUBLISH-VERSIONS TOOL (MCP-005)
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── repo_versions ───────────────────────────────────────────────────────────
  server.tool(
    'repo_versions',
    'List published versions recorded for a repo, grouped per channel (npm / pypi / github_release / vsce). READ-ONLY — unlike `rk versions --refresh`, the MCP variant does NOT hit registries; it reports the rows already in the DB as of the last sync.',
    {
      slug: z.string().describe('Repo slug or partial name'),
      channel: z.enum(CHANNELS_TUPLE).optional().describe('Filter to one channel (npm, pypi, github_release, vsce)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ slug, channel }) => {
      const resolved = resolveRepoOrError(slug);
      if (!resolved.ok) return resolved.response;
      const rows = listPublishedVersions(resolved.id);
      const filtered = channel ? rows.filter((r) => r.channel === channel) : rows;
      return okResponse(JSON.stringify({
        slug: resolved.canonical,
        channel: channel ?? null,
        count: filtered.length,
        versions: filtered,
      }, null, 2));
    },
  );

  // ═══════════════════════════════════════════════════════════════════════════════
  // DOGFOOD + AUDIT-DRILL TOOLS (MCP-006)
  // ═══════════════════════════════════════════════════════════════════════════════

  // ─── suggest_dogfood ─────────────────────────────────────────────────────────
  server.tool(
    'suggest_dogfood',
    'Get dogfood intelligence suggestions (findings, patterns, recommendations, doctrine) for a repo OR a product surface. Specify EXACTLY ONE of repo / surface.',
    {
      repo: z.string().optional().describe('Repo slug (e.g. mcp-tool-shop-org/shipcheck)'),
      surface: z.string().optional().describe('Product surface (e.g. cli, mcp-server, desktop)'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ repo, surface }) => {
      if (repo && surface) {
        return errorResponse('Error: specify only one of repo or surface, not both.');
      }
      if (!repo && !surface) {
        return errorResponse('Error: specify repo <slug> or surface <surface>.');
      }
      const result = repo ? suggestByRepo(repo) : suggestBySurface(surface!);
      return okResponse(JSON.stringify({ for: repo ?? surface, ...result }, null, 2));
    },
  );

  // ─── audit_failing ───────────────────────────────────────────────────────────
  server.tool(
    'audit_failing',
    'List repos whose LATEST audit has failing controls in a given domain. Returns each failing control id + title + notes per repo.',
    {
      domain: z.enum(DOMAINS_TUPLE).describe('Audit domain to filter failing controls by'),
    },
    { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async ({ domain }) => {
      const rows = findByAuditStatus({ domain_failing: domain });
      return okResponse(JSON.stringify({ domain, count: rows.length, failing: rows }, null, 2));
    },
  );

  return {
    server,
    config,
    close: async () => {
      await server.close();
      if (shouldOpenDb) {
        try { closeDb(); } catch { /* idempotent */ }
      }
    },
  };
}

/**
 * Boot the MCP server on stdio (used when invoked directly or via `rk mcp`).
 */
export async function startMcpServer(options: CreateMcpServerOptions = {}): Promise<void> {
  const { server } = createMcpServer(options);
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error('repo-knowledge MCP server running on stdio');

  const shutdown = (signal: NodeJS.Signals): void => {
    process.stderr.write(`repo-knowledge MCP server received ${signal}, shutting down\n`);
    try { closeDb(); } catch { /* idempotent best-effort */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

function isDirectEntrypoint(): boolean {
  const arg1 = process.argv[1];
  if (!arg1) return false;
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url));
    const entryPath = realpathSync(arg1);
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === entryPath.toLowerCase()
      : selfPath === entryPath;
  } catch {
    return false;
  }
}

if (isDirectEntrypoint()) {
  startMcpServer().catch((e: unknown) => {
    console.error('Fatal:', e);
    process.exit(1);
  });
}
