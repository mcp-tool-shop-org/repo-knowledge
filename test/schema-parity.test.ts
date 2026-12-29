/**
 * Schema & model parity contract suite (0f683eb7).
 *
 * Prevents silent drift between:
 *   1. Baseline `src/db/schema.sql` vs migrated DB (`openDb` at head schema)
 *   2. `PRAGMA table_info(repos)` vs `REPO_ROW_COLUMNS` / `decodeRepoRow`
 *   3. SQLite `CHECK(...)` enum constraints vs shared `src/db/enums.ts` tuples
 *   4. Centralized `resolveRepoByRef` lookup semantics
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  openDb, closeDb, getDb, upsertRepo, resolveRepoByRef,
  REPO_ROW_COLUMNS, decodeRepoRow,
  NOTE_TYPES, RELATION_TYPES, REPO_STATUSES,
  LIFECYCLE_STATUSES, PUBLISHER_METHODS, PUBLISHED_VERSION_CHANNELS,
  CI_STATUSES, PIN_QUALITIES,
} from '../src/db/init.js';
import { queryCount, queryOne, queryAll } from '../src/db/row-decoders.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_DIR = join(__dirname, '..', 'src', 'db');

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-schema-parity-'));
});

afterEach(() => {
  try { closeDb(); } catch { /* may not be open */ }
  rmSync(tmpDir, { recursive: true, force: true });
});

function extractCheckValues(sql: string, columnRegex: RegExp): string[] {
  const noComments = sql.replace(/--[^\r\n]*/g, '');
  const m = noComments.match(columnRegex);
  if (!m) throw new Error(`CHECK constraint not found for ${columnRegex}`);
  return [...m[1].matchAll(/'([^']+)'/g)].map(x => x[1]);
}

describe('schema.sql vs migrated DB parity (0f683eb7)', () => {
  it('baseline schema.sql repos columns match head migrated DB PRAGMA table_info(repos)', () => {
    // 1. Fresh DB initialized strictly from schema.sql alone
    const rawDb = new Database(join(tmpDir, 'raw.db'));
    rawDb.exec(readFileSync(join(DB_DIR, 'schema.sql'), 'utf-8'));
    const rawCols = (rawDb.prepare('PRAGMA table_info(repos)').all() as { name: string }[]).map(c => c.name);
    rawDb.close();

    // 2. Full openDb (baseline + migrations 002..011)
    openDb(join(tmpDir, 'migrated.db'));
    const headCols = (getDb().prepare('PRAGMA table_info(repos)').all() as { name: string }[]).map(c => c.name);

    expect(rawCols).toEqual(headCols);
    expect([...REPO_ROW_COLUMNS]).toEqual(headCols);
  });

  it('legacy v1 repos table (without migrations 006..008 columns) upgrades to identical columns', () => {
    // Build a genuine pre-006 v1 database with only the original 23 repos columns
    const legacyPath = join(tmpDir, 'legacy-v1.db');
    const legacy = new Database(legacyPath);
    const fullSchema = readFileSync(join(DB_DIR, 'schema.sql'), 'utf-8');
    // Strip the 10 migrated columns from the baseline CREATE TABLE repos block
    const v1Schema = fullSchema
      .replace(/^\s*lifecycle_status\b.*\n/gm, '')
      .replace(/^\s*deprecated_at\b.*\n/gm, '')
      .replace(/^\s*replaced_by_repo_id\b.*\n/gm, '')
      .replace(/^\s*npm_package_name\b.*\n/gm, '')
      .replace(/^\s*pypi_package_name\b.*\n/gm, '')
      .replace(/^\s*publisher_method\b.*\n/gm, '')
      .replace(/^\s*toolchain_pin\b.*\n/gm, '')
      .replace(/^\s*last_ci_status\b.*\n/gm, '')
      .replace(/^\s*last_ci_run_at\b.*\n/gm, '')
      .replace(/^\s*last_ci_url\b.*\n/gm, '')
      .replace(/,\s*\n\);/g, '\n);');
    legacy.exec(v1Schema);
    legacy.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')").run();
    legacy.close();

    const prevNoBackup = process.env.RK_NO_MIGRATION_BACKUP;
    process.env.RK_NO_MIGRATION_BACKUP = '1';
    try {
      openDb(legacyPath);
    } finally {
      if (prevNoBackup === undefined) delete process.env.RK_NO_MIGRATION_BACKUP;
      else process.env.RK_NO_MIGRATION_BACKUP = prevNoBackup;
    }

    const upgradedCols = (getDb().prepare('PRAGMA table_info(repos)').all() as { name: string }[]).map(c => c.name);
    expect(upgradedCols).toEqual([...REPO_ROW_COLUMNS]);
  });
});

describe('SQL CHECK constraints vs src/db/enums.ts parity (0f683eb7)', () => {
  it('shared enum tuples match SQL CHECK constraints across schema.sql and migrations', () => {
    const schemaSql = readFileSync(join(DB_DIR, 'schema.sql'), 'utf-8');
    const mig006 = readFileSync(join(DB_DIR, 'migration-006-lifecycle-paths.sql'), 'utf-8');
    const mig007 = readFileSync(join(DB_DIR, 'migration-007-publish-state.sql'), 'utf-8');
    const mig008 = readFileSync(join(DB_DIR, 'migration-008-build-health.sql'), 'utf-8');
    const mig009 = readFileSync(join(DB_DIR, 'migration-009-build-health-extensions.sql'), 'utf-8');
    const mig011 = readFileSync(join(DB_DIR, 'migration-011-cross-tool-vocab.sql'), 'utf-8');

    expect(extractCheckValues(schemaSql, /note_type\s+TEXT\s+NOT NULL\s+CHECK\s*\(\s*note_type\s+IN\s*\(([^)]+)\)/s))
      .toEqual([...NOTE_TYPES]);
    expect(extractCheckValues(schemaSql, /relation_type\s+TEXT\s+NOT NULL\s+CHECK\s*\(\s*relation_type\s+IN\s*\(([^)]+)\)/s))
      .toEqual([...RELATION_TYPES]);
    expect(extractCheckValues(mig011, /relation_type\s+TEXT\s+NOT NULL\s+CHECK\s*\(\s*relation_type\s+IN\s*\(([^)]+)\)/s))
      .toEqual([...RELATION_TYPES]);
    expect(extractCheckValues(schemaSql, /status\s+TEXT\s+DEFAULT\s+'unknown'\s+CHECK\s*\(\s*status\s+IN\s*\(([^)]+)\)/s))
      .toEqual([...REPO_STATUSES]);

    // App-layer enums documented in migrations 006..009 must match the single-source tuples in src/db/enums.ts
    for (const v of LIFECYCLE_STATUSES) expect(mig006).toContain(v);
    for (const v of PUBLISHER_METHODS) expect(mig007).toContain(v);
    for (const v of PUBLISHED_VERSION_CHANNELS) expect(mig007).toContain(v);
    for (const v of CI_STATUSES) expect(mig008).toContain(v);
    for (const v of PIN_QUALITIES) expect(mig009).toContain(v);
  });
});

describe('decodeRepoRow, typed query helpers & resolveRepoByRef (0f683eb7)', () => {
  it('decodes valid RepoRow and rejects malformed shapes', () => {
    openDb(join(tmpDir, 'decode.db'));
    upsertRepo({ owner: 'acme', name: 'tool', description: 'desc' });
    const row = queryOne(getDb(), 'SELECT * FROM repos WHERE slug = ?', ['acme/tool'], decodeRepoRow);
    expect(row).toBeDefined();
    expect(row!.slug).toBe('acme/tool');
    expect(row!.replaced_by_repo_id).toBeNull();
    expect(row!.last_ci_status).toBeNull();

    expect(() => decodeRepoRow(null)).toThrow(/Expected object row/);
    expect(() => decodeRepoRow({ id: 'bad', owner: 'a', name: 'b', slug: 'a/b' })).toThrow(/Invalid repos\.id/);
    expect(() => decodeRepoRow({ id: 1, owner: 123, name: 'b', slug: 'a/b' })).toThrow(/Invalid repos\.owner/);
    expect(() => decodeRepoRow({ id: 1, owner: 'a', name: 'b', slug: 'a/b', stars: 'many' })).toThrow(/Invalid repos\.stars/);
    expect(() => decodeRepoRow({ id: 1, owner: 'a', name: 'b', slug: 'a/b', description: 99 })).toThrow(/Invalid repos\.description/);

    expect(queryCount(getDb(), 'SELECT COUNT(*) AS c FROM repos')).toBe(1);
    expect(queryCount(getDb(), 'SELECT COUNT(*) AS total FROM repos')).toBe(1);
    expect(queryAll(getDb(), 'SELECT * FROM repos', [], decodeRepoRow)).toHaveLength(1);
  });

  it('resolveRepoByRef handles exact match, unique partial, ambiguous partial, and not_found', () => {
    openDb(join(tmpDir, 'resolve.db'));
    upsertRepo({ owner: 'acme', name: 'alpha' });
    upsertRepo({ owner: 'acme', name: 'widget' });
    upsertRepo({ owner: 'acme', name: 'widget-pro' });

    const exact = resolveRepoByRef('acme/widget');
    expect(exact.status).toBe('found');
    if (exact.status === 'found') expect(exact.repo.slug).toBe('acme/widget');

    const unique = resolveRepoByRef('alph');
    expect(unique.status).toBe('found');
    if (unique.status === 'found') expect(unique.repo.slug).toBe('acme/alpha');

    const ambiguous = resolveRepoByRef('widget');
    expect(ambiguous.status).toBe('ambiguous');
    if (ambiguous.status === 'ambiguous') {
      expect(ambiguous.matches.map(m => m.slug)).toEqual(['acme/widget', 'acme/widget-pro']);
    }

    const missing = resolveRepoByRef('nonexistent-xyz');
    expect(missing.status).toBe('not_found');
  });
});
