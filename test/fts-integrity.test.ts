/**
 * FTS5 atomicity, empty-string trigger parity, and legacy-trigger auto-upgrade
 * regression tests (6874e9bd).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, closeDb, getDb, upsertRepo, upsertNote } from '../src/db/init.js';
import { rebuildIndex, search } from '../src/search/fts.js';
import { runFsck } from '../src/health/fsck.js';

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-fts-int-'));
});

afterEach(() => {
  try { closeDb(); } catch { /* may not be open */ }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('FTS5 rebuild atomicity & trigger parity (6874e9bd)', () => {
  it('rolls back DELETE FROM repo_search if rebuildIndex aborts mid-insert', () => {
    openDb(join(tmpDir, 'atomic.db'));
    const repoId = upsertRepo({ owner: 'acme', name: 'alpha', description: 'searchable-alpha-token' });
    upsertNote(repoId, 'thesis', 'thesis', 'alpha thesis content');
    const beforeCount = rebuildIndex();
    expect(beforeCount).toBeGreaterThanOrEqual(2);

    // Spy on db.prepare so DELETE FROM repo_search executes inside the
    // IMMEDIATE transaction, then the repo_docs SELECT throws mid-rebuild.
    const db = getDb();
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM repo_docs')) {
        throw new Error('simulated mid-rebuild failure');
      }
      return origPrepare(sql);
    }) as typeof db.prepare);

    try {
      expect(() => rebuildIndex()).toThrow(/simulated mid-rebuild failure/);
    } finally {
      prepareSpy.mockRestore();
    }

    // Because DELETE + INSERTs ran inside one IMMEDIATE transaction, prior rows survived!
    const hits = search('searchable-alpha-token');
    expect(hits.some(h => h.slug === 'acme/alpha')).toBe(true);
    const totalRows = (db.prepare('SELECT COUNT(*) AS c FROM repo_search').get() as { c: number }).c;
    expect(totalRows).toBe(beforeCount);
  });

  it('does not insert blank repo FTS rows on empty-string description/purpose and keeps fsck strict green', () => {
    openDb(join(tmpDir, 'empty-str.db'));
    upsertRepo({ owner: 'acme', name: 'blank-insert', local_path: tmpDir, description: '', purpose: '' });

    // Also update a populated repo back to empty strings
    upsertRepo({ owner: 'acme', name: 'cleared-update', local_path: tmpDir, description: 'initial text' });
    getDb().prepare("UPDATE repos SET description = '', purpose = '' WHERE slug = 'acme/cleared-update'").run();

    const blankFts = getDb().prepare(
      "SELECT COUNT(*) AS c FROM repo_search WHERE source_type = 'repo' AND slug IN ('acme/blank-insert', 'acme/cleared-update')",
    ).get() as { c: number };
    expect(blankFts.c).toBe(0);

    const fsck = runFsck({ strict: true });
    expect(fsck.checks.fts_row_count_mismatch.count).toBe(0);
    expect(fsck.exit_code).toBe(0);
  });

  it('auto-upgrades legacy repo FTS triggers and prunes stale blank rows on openDb', () => {
    const dbPath = join(tmpDir, 'legacy-fts.db');
    openDb(dbPath);
    const db = getDb();

    // Simulate a pre-fix DB with old triggers (lacking != '' guards) and a stale blank FTS row
    db.exec(`
      DROP TRIGGER IF EXISTS trg_repo_search_repos_insert;
      DROP TRIGGER IF EXISTS trg_repo_search_repos_update;
      CREATE TRIGGER trg_repo_search_repos_insert AFTER INSERT ON repos
      WHEN NEW.description IS NOT NULL OR NEW.purpose IS NOT NULL
      BEGIN
        INSERT INTO repo_search (slug, source_type, title, content)
        VALUES (NEW.slug, 'repo', NEW.name, COALESCE(NEW.description, '') || ' ' || COALESCE(NEW.purpose, ''));
      END;
      CREATE TRIGGER trg_repo_search_repos_update AFTER UPDATE OF name, description, purpose ON repos
      BEGIN
        DELETE FROM repo_search WHERE slug = OLD.slug AND source_type = 'repo';
        INSERT INTO repo_search (slug, source_type, title, content)
        SELECT NEW.slug, 'repo', NEW.name, COALESCE(NEW.description, '') || ' ' || COALESCE(NEW.purpose, '')
        WHERE NEW.description IS NOT NULL OR NEW.purpose IS NOT NULL;
      END;
    `);
    upsertRepo({ owner: 'acme', name: 'stale-blank', local_path: tmpDir, description: '', purpose: '' });
    const staleBefore = (db.prepare(
      "SELECT COUNT(*) AS c FROM repo_search WHERE source_type = 'repo' AND slug = 'acme/stale-blank'",
    ).get() as { c: number }).c;
    expect(staleBefore).toBe(1);
    closeDb();

    // Re-opening upgrades triggers and prunes the stale blank row automatically
    openDb(dbPath);
    const staleAfter = (getDb().prepare(
      "SELECT COUNT(*) AS c FROM repo_search WHERE source_type = 'repo' AND slug = 'acme/stale-blank'",
    ).get() as { c: number }).c;
    expect(staleAfter).toBe(0);

    const fsck = runFsck({ strict: true });
    expect(fsck.checks.fts_row_count_mismatch.count).toBe(0);
    expect(fsck.exit_code).toBe(0);
  });
});
