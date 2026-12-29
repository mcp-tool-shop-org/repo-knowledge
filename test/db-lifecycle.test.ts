/**
 * SQLite handle lifecycle, read-only doctor inspection, and rollback-safe
 * restore tests (d2a0c793).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import {
  mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync,
  readdirSync, existsSync, renameSync,
} from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import {
  openDb, closeDb, getDb, upsertRepo, getRepo, CURRENT_SCHEMA_VERSION,
} from '../src/db/init.js';
import {
  openReadOnlyDb, inspectDbForDoctor, restoreDatabase,
} from '../src/db/lifecycle.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DB_DIR = join(__dirname, '..', 'src', 'db');

let tmpDir: string;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), 'rk-lifecycle-'));
});

afterEach(() => {
  try { closeDb(); } catch { /* may not be open */ }
  rmSync(tmpDir, { recursive: true, force: true });
});

describe('staged openDb handle lifecycle (d2a0c793)', () => {
  it('closes local handle and leaves getDb() uninitialized when openDb fails mid-init', () => {
    // Write a corrupt (non-SQLite) file that will fail when PRAGMA / schema runs
    const corruptPath = join(tmpDir, 'corrupt.db');
    writeFileSync(corruptPath, 'NOT A VALID SQLITE DATABASE FILE AT ALL', 'utf-8');

    expect(() => openDb(corruptPath)).toThrow();
    expect(() => getDb()).toThrow(/not initialized/i);
  });

  it('closes local handle when openDb rejects a newer on-disk schema version', () => {
    const futurePath = join(tmpDir, 'future.db');
    openDb(futurePath);
    getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '999')").run();
    closeDb();

    expect(() => openDb(futurePath)).toThrow(/newer than this rk build/i);
    expect(() => getDb()).toThrow(/not initialized/i);
  });
});

describe('strict read-only inspectDbForDoctor (d2a0c793)', () => {
  it('inspects an older v1 DB read-only without migrating or creating backup snapshots', () => {
    const legacyDir = join(tmpDir, 'legacy');
    mkdirSync(legacyDir, { recursive: true });
    const legacyPath = join(legacyDir, 'knowledge.db');

    const raw = new Database(legacyPath);
    raw.exec(readFileSync(join(DB_DIR, 'schema.sql'), 'utf-8'));
    raw.prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '1')").run();
    raw.pragma('journal_mode = DELETE');
    raw.close();

    const bytesBefore = readFileSync(legacyPath);
    const filesBefore = readdirSync(legacyDir).sort();

    const checks = inspectDbForDoctor(legacyPath, CURRENT_SCHEMA_VERSION, 'test-rig');
    const schemaCheck = checks.find(c => c.name === 'schema version');
    expect(schemaCheck?.status).toBe('warn');
    expect(schemaCheck?.detail).toMatch(/on-disk v1 < head/);

    // Zero new backup/snapshot/WAL files and byte-identical DB on disk!
    expect(readdirSync(legacyDir).sort()).toEqual(filesBefore);
    expect(Buffer.compare(readFileSync(legacyPath), bytesBefore)).toBe(0);

    // Confirm on-disk schema_version is still '1'
    const ro = openReadOnlyDb(legacyPath);
    const v = (ro.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as { value: string }).value;
    ro.close();
    expect(v).toBe('1');
  });

  it('reports red when database does not exist', () => {
    const checks = inspectDbForDoctor(join(tmpDir, 'missing.db'), CURRENT_SCHEMA_VERSION, 'test-rig');
    expect(checks).toHaveLength(1);
    expect(checks[0].status).toBe('red');
    expect(checks[0].detail).toMatch(/not found/i);
  });

  it('reports green checks on an up-to-date healthy DB with registered rig', () => {
    const dbPath = join(tmpDir, 'healthy.db');
    openDb(dbPath);
    getDb().prepare("INSERT INTO rigs (rig_id, hostname) VALUES ('rig-1', 'host-1')").run();
    getDb().prepare("INSERT INTO sync_runs (started_at, finished_at, exit_code) VALUES (datetime('now'), datetime('now'), 0)").run();
    getDb().prepare("INSERT INTO db_health_runs (run_at, exit_code) VALUES (datetime('now'), 0)").run();
    closeDb();

    const checks = inspectDbForDoctor(dbPath, CURRENT_SCHEMA_VERSION, 'rig-1');
    expect(checks.every(c => c.status === 'green')).toBe(true);
  });

  it('reports red for missing meta table or newer schema, and warn for missing optional tables or unregistered rig', () => {
    // 1. Empty SQLite DB with no meta table
    const barePath = join(tmpDir, 'bare.db');
    const bare = new Database(barePath);
    bare.exec('CREATE TABLE dummy (id INTEGER)');
    bare.close();
    const bareChecks = inspectDbForDoctor(barePath, CURRENT_SCHEMA_VERSION, 'rig-1');
    expect(bareChecks.find(c => c.name === 'schema version')?.status).toBe('red');
    expect(bareChecks.find(c => c.name === 'rig')?.status).toBe('warn');
    expect(bareChecks.find(c => c.name === 'last sync')?.status).toBe('warn');
    expect(bareChecks.find(c => c.name === 'last fsck')?.status).toBe('warn');

    // 2. Newer schema_version + unregistered rig + pending sync_run + non-zero fsck
    const newerPath = join(tmpDir, 'newer.db');
    openDb(newerPath);
    getDb().prepare("INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', '999')").run();
    getDb().prepare("INSERT INTO sync_runs (started_at, finished_at, exit_code) VALUES (datetime('now'), NULL, 0)").run();
    getDb().prepare("INSERT INTO db_health_runs (run_at, exit_code) VALUES (datetime('now'), 1)").run();
    closeDb();

    const newerChecks = inspectDbForDoctor(newerPath, CURRENT_SCHEMA_VERSION, 'unregistered-rig');
    expect(newerChecks.find(c => c.name === 'schema version')?.status).toBe('red');
    expect(newerChecks.find(c => c.name === 'rig')?.status).toBe('warn');
    expect(newerChecks.find(c => c.name === 'last sync')?.status).toBe('warn');
    expect(newerChecks.find(c => c.name === 'last fsck')?.status).toBe('warn');
  });

  it('reports error when restoreDatabase fails during initial copy', () => {
    const livePath = join(tmpDir, 'live-copy-fail.db');
    openDb(livePath);
    closeDb();
    expect(() => restoreDatabase(join(tmpDir, 'no-such-backup.db'), livePath)).toThrow(/Restore copy failed/i);
  });
});

describe('rollback-safe restoreDatabase (d2a0c793)', () => {
  it('replaces live DB cleanly and removes stale WAL/SHM sidecars on success', () => {
    const backupPath = join(tmpDir, 'backup.db');
    const livePath = join(tmpDir, 'live.db');

    openDb(backupPath);
    upsertRepo({ owner: 'acme', name: 'from-backup' });
    closeDb();

    openDb(livePath);
    upsertRepo({ owner: 'acme', name: 'from-live' });
    closeDb();

    // Plant synthetic WAL/SHM sidecars to verify cleanup
    writeFileSync(`${livePath}-wal`, 'stale-wal', 'utf-8');
    writeFileSync(`${livePath}-shm`, 'stale-shm', 'utf-8');

    restoreDatabase(backupPath, livePath);

    expect(existsSync(`${livePath}-wal`)).toBe(false);
    expect(existsSync(`${livePath}-shm`)).toBe(false);

    openDb(livePath);
    expect(getRepo('acme/from-backup')).not.toBeNull();
    expect(getRepo('acme/from-live')).toBeNull();
  });

  it('leaves live DB and WAL untouched when backup fails integrity check', () => {
    const livePath = join(tmpDir, 'live.db');
    openDb(livePath);
    upsertRepo({ owner: 'acme', name: 'precious' });
    closeDb();

    writeFileSync(`${livePath}-wal`, 'uncheckpointed-wal', 'utf-8');
    const badBackup = join(tmpDir, 'corrupt-backup.db');
    writeFileSync(badBackup, 'corrupt bytes', 'utf-8');

    expect(() => restoreDatabase(badBackup, livePath)).toThrow(/Restore verification failed/i);
    expect(readFileSync(`${livePath}-wal`, 'utf-8')).toBe('uncheckpointed-wal');
    // Clean up fake wal before opening livePath
    rmSync(`${livePath}-wal`);
    openDb(livePath);
    expect(getRepo('acme/precious')).not.toBeNull();
  });

  it('rolls back moved WAL/SHM sidecars when the final rename fails', () => {
    const backupPath = join(tmpDir, 'backup.db');
    const livePath = join(tmpDir, 'live.db');

    openDb(backupPath);
    upsertRepo({ owner: 'acme', name: 'backup-repo' });
    closeDb();

    openDb(livePath);
    upsertRepo({ owner: 'acme', name: 'live-repo' });
    closeDb();

    writeFileSync(`${livePath}-wal`, 'live-wal-bytes', 'utf-8');
    writeFileSync(`${livePath}-shm`, 'live-shm-bytes', 'utf-8');

    // Inject a rename failure specifically on the final target swap (tmpPath -> livePath)
    let swapAttempted = false;
    expect(() => restoreDatabase(backupPath, livePath, {
      fsOps: {
        renameSync(from, to) {
          if (String(to) === livePath) {
            swapAttempted = true;
            throw new Error('EXDEV: simulated cross-device rename failure');
          }
          return renameSync(from, to);
        },
      },
    })).toThrow(/Restore swap failed/i);

    expect(swapAttempted).toBe(true);
    // Sidecars were restored to their original paths!
    expect(existsSync(`${livePath}-wal`)).toBe(true);
    expect(readFileSync(`${livePath}-wal`, 'utf-8')).toBe('live-wal-bytes');
    expect(existsSync(`${livePath}-shm`)).toBe(true);
    expect(readFileSync(`${livePath}-shm`, 'utf-8')).toBe('live-shm-bytes');
  });
});
