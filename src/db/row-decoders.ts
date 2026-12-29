/**
 * Typed SQLite query helpers and runtime row decoders.
 *
 * Centralizes `better-sqlite3` statement typing and runtime shape validation
 * so callers never rely on unvalidated `.get() as` / `.all() as` casts that
 * hide schema-to-TypeScript drift.
 */
import type { Database as DatabaseType } from 'better-sqlite3';

export type RowDecoder<T> = (raw: unknown) => T;

/**
 * Exact ordered list of columns on the `repos` table at head schema (v11).
 * Verified against `PRAGMA table_info(repos)` by test/schema-parity.test.ts.
 */
export const REPO_ROW_COLUMNS = [
  'id',
  'owner',
  'name',
  'slug',
  'github_url',
  'local_path',
  'description',
  'purpose',
  'category',
  'status',
  'stage',
  'visibility',
  'archived',
  'default_branch',
  'stars',
  'forks',
  'open_issues',
  'license',
  'created_at',
  'updated_at',
  'pushed_at',
  'synced_at',
  'forge_vault_path',
  'lifecycle_status',
  'deprecated_at',
  'replaced_by_repo_id',
  'npm_package_name',
  'pypi_package_name',
  'publisher_method',
  'toolchain_pin',
  'last_ci_status',
  'last_ci_run_at',
  'last_ci_url',
] as const;

export interface RepoRow {
  id: number;
  owner: string;
  name: string;
  slug: string;
  github_url: string | null;
  local_path: string | null;
  description: string | null;
  purpose: string | null;
  category: string | null;
  status: string | null;
  stage: string | null;
  visibility: string | null;
  archived: number | null;
  default_branch: string | null;
  stars: number | null;
  forks: number | null;
  open_issues: number | null;
  license: string | null;
  created_at: string | null;
  updated_at: string | null;
  pushed_at: string | null;
  synced_at: string | null;
  forge_vault_path: string | null;
  lifecycle_status: string | null;
  deprecated_at: string | null;
  replaced_by_repo_id: number | null;
  npm_package_name: string | null;
  pypi_package_name: string | null;
  publisher_method: string | null;
  toolchain_pin: string | null;
  last_ci_status: string | null;
  last_ci_run_at: string | null;
  last_ci_url: string | null;
}

function asRecord(raw: unknown, label: string): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`Expected object row for ${label}, got ${raw === null ? 'null' : typeof raw}`);
  }
  return raw as Record<string, unknown>;
}

function reqString(rec: Record<string, unknown>, key: string, label: string): string {
  const v = rec[key];
  if (typeof v !== 'string') {
    throw new Error(`Invalid ${label}.${key}: expected string, got ${typeof v}`);
  }
  return v;
}

function reqNumber(rec: Record<string, unknown>, key: string, label: string): number {
  const v = rec[key];
  if (typeof v !== 'number') {
    throw new Error(`Invalid ${label}.${key}: expected number, got ${typeof v}`);
  }
  return v;
}

function optString(rec: Record<string, unknown>, key: string, label: string): string | null {
  const v = rec[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') {
    throw new Error(`Invalid ${label}.${key}: expected string|null, got ${typeof v}`);
  }
  return v;
}

function optNumber(rec: Record<string, unknown>, key: string, label: string): number | null {
  const v = rec[key];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'number') {
    throw new Error(`Invalid ${label}.${key}: expected number|null, got ${typeof v}`);
  }
  return v;
}

/**
 * Runtime decoder for `repos` rows. Validates required identity fields and
 * normalizes every migrated column (`replaced_by_repo_id`, `toolchain_pin`,
 * `last_ci_status`, etc.) to `T | null`.
 */
export function decodeRepoRow(raw: unknown): RepoRow {
  const r = asRecord(raw, 'repos');
  return {
    id: reqNumber(r, 'id', 'repos'),
    owner: reqString(r, 'owner', 'repos'),
    name: reqString(r, 'name', 'repos'),
    slug: reqString(r, 'slug', 'repos'),
    github_url: optString(r, 'github_url', 'repos'),
    local_path: optString(r, 'local_path', 'repos'),
    description: optString(r, 'description', 'repos'),
    purpose: optString(r, 'purpose', 'repos'),
    category: optString(r, 'category', 'repos'),
    status: optString(r, 'status', 'repos'),
    stage: optString(r, 'stage', 'repos'),
    visibility: optString(r, 'visibility', 'repos'),
    archived: optNumber(r, 'archived', 'repos'),
    default_branch: optString(r, 'default_branch', 'repos'),
    stars: optNumber(r, 'stars', 'repos'),
    forks: optNumber(r, 'forks', 'repos'),
    open_issues: optNumber(r, 'open_issues', 'repos'),
    license: optString(r, 'license', 'repos'),
    created_at: optString(r, 'created_at', 'repos'),
    updated_at: optString(r, 'updated_at', 'repos'),
    pushed_at: optString(r, 'pushed_at', 'repos'),
    synced_at: optString(r, 'synced_at', 'repos'),
    forge_vault_path: optString(r, 'forge_vault_path', 'repos'),
    lifecycle_status: optString(r, 'lifecycle_status', 'repos'),
    deprecated_at: optString(r, 'deprecated_at', 'repos'),
    replaced_by_repo_id: optNumber(r, 'replaced_by_repo_id', 'repos'),
    npm_package_name: optString(r, 'npm_package_name', 'repos'),
    pypi_package_name: optString(r, 'pypi_package_name', 'repos'),
    publisher_method: optString(r, 'publisher_method', 'repos'),
    toolchain_pin: optString(r, 'toolchain_pin', 'repos'),
    last_ci_status: optString(r, 'last_ci_status', 'repos'),
    last_ci_run_at: optString(r, 'last_ci_run_at', 'repos'),
    last_ci_url: optString(r, 'last_ci_url', 'repos'),
  };
}

/**
 * Execute a SQL query returning at most one typed row, optionally validated
 * through a runtime decoder.
 */
export function queryOne<T>(
  db: DatabaseType,
  sql: string,
  params: readonly unknown[] = [],
  decode?: RowDecoder<T>,
): T | undefined {
  const stmt = db.prepare<unknown[], T>(sql);
  const row = stmt.get(...params);
  if (row === undefined) return undefined;
  return decode ? decode(row) : row;
}

/**
 * Execute a SQL query returning all typed rows, optionally validated through
 * a runtime decoder.
 */
export function queryAll<T>(
  db: DatabaseType,
  sql: string,
  params: readonly unknown[] = [],
  decode?: RowDecoder<T>,
): T[] {
  const stmt = db.prepare<unknown[], T>(sql);
  const rows = stmt.all(...params);
  return decode ? rows.map(decode) : rows;
}

/**
 * Execute a scalar COUNT(*) query returning a guaranteed finite number.
 * Supports aliases `c`, `count`, `n`, or `indexed`.
 */
export function queryCount(
  db: DatabaseType,
  sql: string,
  params: readonly unknown[] = [],
): number {
  const row = queryOne<Record<string, unknown>>(db, sql, params);
  if (!row) return 0;
  for (const key of ['c', 'count', 'n', 'indexed']) {
    const val = row[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  const first = Object.values(row)[0];
  if (typeof first === 'number' && Number.isFinite(first)) return first;
  throw new Error(`Expected numeric count from query, got ${JSON.stringify(row)}`);
}
