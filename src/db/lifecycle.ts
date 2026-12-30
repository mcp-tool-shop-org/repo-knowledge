/**
 * SQLite durability & lifecycle operations:
 *   - read-only inspection (`openReadOnlyDb`, `inspectDbForDoctor`)
 *   - staged, rollback-safe restore (`restoreDatabase`)
 *
 * Extracted out of src/cli.ts so durability paths are directly unit-testable
 * in Vitest and `rk doctor` never mutates older databases in place.
 */
import Database from 'better-sqlite3';
import type { Database as DatabaseType } from 'better-sqlite3';
import { copyFileSync, existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { queryAll, queryOne } from './row-decoders.js';

export interface DoctorCheckItem {
  name: string;
  status: 'green' | 'red' | 'warn';
  detail: string;
}

export interface RestoreDatabaseOptions {
  /** Optional hook to close any active singleton handle before touching files. */
  closeActiveDb?: () => void;
  /** Injectable filesystem ops for deterministic rollback unit tests. */
  fsOps?: {
    copyFileSync?: typeof copyFileSync;
    renameSync?: typeof renameSync;
    rmSync?: typeof rmSync;
    existsSync?: typeof existsSync;
    mkdirSync?: typeof mkdirSync;
  };
}

/**
 * Open an existing SQLite database in strict read-only mode (`readonly: true`
 * + `PRAGMA query_only = ON`) so inspection commands can never run migrations,
 * create snapshot files, or mutate bytes on disk.
 */
export function openReadOnlyDb(dbPath: string): DatabaseType {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    db.pragma('query_only = ON');
    db.pragma('busy_timeout = 5000');
    return db;
  } catch (err) {
    try { db.close(); } catch { /* best-effort */ }
    throw err;
  }
}

function hasTable(db: DatabaseType, table: string): boolean {
  const row = queryOne<{ name: string }>(
    db,
    "SELECT name FROM sqlite_master WHERE type='table' AND name = ?",
    [table],
  );
  return row !== undefined;
}

/**
 * Read-only database inspection for `rk doctor`.
 *
 * Never calls `openDb`, never runs migrations, and never writes pre-migration
 * snapshots. Older schemas that lack `rigs`, `sync_runs`, or `db_health_runs`
 * emit warnings rather than errors.
 */
export function inspectDbForDoctor(
  dbPath: string,
  currentSchemaVersion: number,
  currentRigId: string,
): DoctorCheckItem[] {
  const checks: DoctorCheckItem[] = [];
  if (!existsSync(dbPath)) {
    checks.push({ name: 'schema version', status: 'red', detail: `database not found: ${dbPath}` });
    return checks;
  }

  let db: DatabaseType | undefined;
  try {
    db = openReadOnlyDb(dbPath);

    // 1. Schema version check
    if (!hasTable(db, 'meta')) {
      checks.push({ name: 'schema version', status: 'red', detail: 'no meta table (uninitialized or corrupt DB)' });
    } else {
      const row = queryOne<{ value: string }>(db, "SELECT value FROM meta WHERE key = 'schema_version'");
      const onDisk = row ? parseInt(row.value, 10) : NaN;
      if (!Number.isFinite(onDisk)) {
        checks.push({ name: 'schema version', status: 'red', detail: 'unreadable schema_version' });
      } else if (onDisk > currentSchemaVersion) {
        checks.push({
          name: 'schema version',
          status: 'red',
          detail: `on-disk v${onDisk} is NEWER than rk head v${currentSchemaVersion} — upgrade rk`,
        });
      } else if (onDisk < currentSchemaVersion) {
        checks.push({
          name: 'schema version',
          status: 'warn',
          detail: `on-disk v${onDisk} < head v${currentSchemaVersion} — migrations run on next open`,
        });
      } else {
        checks.push({ name: 'schema version', status: 'green', detail: `v${onDisk} (matches rk head)` });
      }
    }

    // 2. Current rig presence
    if (!hasTable(db, 'rigs')) {
      checks.push({
        name: 'rig',
        status: 'warn',
        detail: 'rigs table not present on this schema version — migrations run on next open',
      });
    } else {
      const rigs = queryAll<{ rig_id: string }>(db, 'SELECT rig_id FROM rigs ORDER BY rig_id');
      if (rigs.some((r) => r.rig_id === currentRigId)) {
        checks.push({ name: 'rig', status: 'green', detail: `current rig "${currentRigId}" registered` });
      } else {
        checks.push({
          name: 'rig',
          status: 'warn',
          detail: `current rig "${currentRigId}" not registered — run \`rk init-rig\``,
        });
      }
    }

    // 3. Last sync_runs status
    if (!hasTable(db, 'sync_runs')) {
      checks.push({
        name: 'last sync',
        status: 'warn',
        detail: 'sync_runs table not present on this schema version — migrations run on next open',
      });
    } else {
      const last = queryOne<{ id: number; started_at: string; finished_at: string | null; exit_code: number }>(
        db,
        'SELECT id, started_at, finished_at, exit_code FROM sync_runs ORDER BY started_at DESC, id DESC LIMIT 1',
      );
      if (!last) {
        checks.push({ name: 'last sync', status: 'warn', detail: 'no sync runs recorded yet — try `rk sync`' });
      } else {
        const done = last.finished_at !== null;
        const clean = last.exit_code === 0;
        checks.push({
          name: 'last sync',
          status: !done ? 'warn' : clean ? 'green' : 'red',
          detail: done
            ? `#${last.id} ${last.started_at} exit=${last.exit_code}`
            : `#${last.id} still pending (started ${last.started_at})`,
        });
      }
    }

    // 4. Last db_health_runs (fsck) status
    if (!hasTable(db, 'db_health_runs')) {
      checks.push({
        name: 'last fsck',
        status: 'warn',
        detail: 'db_health_runs table not present on this schema version — migrations run on next open',
      });
    } else {
      const last = queryOne<{ id: number; run_at: string; exit_code: number }>(
        db,
        'SELECT id, run_at, exit_code FROM db_health_runs ORDER BY run_at DESC, id DESC LIMIT 1',
      );
      if (!last) {
        checks.push({ name: 'last fsck', status: 'warn', detail: 'no fsck runs recorded yet — try `rk fsck`' });
      } else {
        checks.push({
          name: 'last fsck',
          status: last.exit_code === 0 ? 'green' : 'warn',
          detail: `#${last.id} ${last.run_at} exit=${last.exit_code}`,
        });
      }
    }
  } catch (e: unknown) {
    checks.push({
      name: 'db queries',
      status: 'red',
      detail: `could not query DB: ${(e as Error)?.message ?? String(e)}`,
    });
  } finally {
    try { db?.close(); } catch { /* best-effort */ }
  }

  return checks;
}

/**
 * Rollback-safe database restore:
 *   1. Copy `backupPath` to a sibling temporary file BEFORE touching the live
 *      database or its `-wal` / `-shm` sidecars.
 *   2. Verify the staged copy via read-only `PRAGMA integrity_check`.
 *   3. Move any live `-wal` and `-shm` sidecars to temporary rollback paths.
 *   4. Atomically rename the staged file over `targetDbPath`.
 *   5. On rename failure: restore moved sidecars and clean up the staged file
 *      so uncheckpointed WAL transactions remain intact.
 *   6. On rename success: remove the moved sidecar rollback backups.
 */
export function restoreDatabase(
  backupPath: string,
  targetDbPath: string,
  opts: RestoreDatabaseOptions = {},
): void {
  const f = {
    copyFileSync: opts.fsOps?.copyFileSync ?? copyFileSync,
    renameSync: opts.fsOps?.renameSync ?? renameSync,
    rmSync: opts.fsOps?.rmSync ?? rmSync,
    existsSync: opts.fsOps?.existsSync ?? existsSync,
    mkdirSync: opts.fsOps?.mkdirSync ?? mkdirSync,
  };

  const dbDir = dirname(targetDbPath);
  if (!f.existsSync(dbDir)) f.mkdirSync(dbDir, { recursive: true });
  opts.closeActiveDb?.();

  const stamp = `${Date.now()}-${process.pid}`;
  const tmpPath = `${targetDbPath}.restore-${stamp}`;

  // Step 1: Stage copy before modifying anything live.
  try {
    f.copyFileSync(backupPath, tmpPath);
  } catch (e: unknown) {
    if (f.existsSync(tmpPath)) f.rmSync(tmpPath, { force: true });
    throw new Error(`Restore copy failed — live DB and WAL unchanged: ${(e as Error).message}`, { cause: e });
  }

  // Step 2: Verify integrity of the staged backup copy read-only.
  let probe: DatabaseType | undefined;
  try {
    probe = openReadOnlyDb(tmpPath);
    const res = queryOne<{ integrity_check: string }>(probe, 'PRAGMA integrity_check');
    if (!res || res.integrity_check !== 'ok') {
      throw new Error(`staged backup failed integrity_check: ${res?.integrity_check ?? 'empty'}`);
    }
  } catch (e: unknown) {
    try { probe?.close(); } catch { /* best-effort */ }
    if (f.existsSync(tmpPath)) f.rmSync(tmpPath, { force: true });
    throw new Error(`Restore verification failed — live DB and WAL unchanged: ${(e as Error).message}`, { cause: e });
  } finally {
    try { probe?.close(); } catch { /* best-effort */ }
  }

  // Step 3: Move live WAL/SHM sidecars to rollback paths (not deleted yet!).
  const movedSidecars: Array<{ orig: string; backup: string }> = [];
  try {
    for (const sidecar of [`${targetDbPath}-wal`, `${targetDbPath}-shm`]) {
      if (f.existsSync(sidecar)) {
        const sidecarBackup = `${sidecar}.rollback-${stamp}`;
        f.renameSync(sidecar, sidecarBackup);
        movedSidecars.push({ orig: sidecar, backup: sidecarBackup });
      }
    }

    // Step 4: Atomically replace live DB with staged backup.
    f.renameSync(tmpPath, targetDbPath);
  } catch (e: unknown) {
    // Roll back moved sidecars so uncheckpointed WAL transactions survive.
    for (const { orig, backup } of movedSidecars.reverse()) {
      try {
        if (f.existsSync(backup) && !f.existsSync(orig)) {
          f.renameSync(backup, orig);
        }
      } catch { /* best-effort rollback */ }
    }
    try {
      if (f.existsSync(tmpPath)) f.rmSync(tmpPath, { force: true });
    } catch { /* best-effort */ }
    throw new Error(`Restore swap failed — live DB and WAL restored: ${(e as Error).message}`, { cause: e });
  }

  // Step 5: Rename succeeded — drop moved rollback sidecars.
  for (const { backup } of movedSidecars) {
    try {
      if (f.existsSync(backup)) f.rmSync(backup, { force: true });
    } catch { /* best-effort cleanup */ }
  }
}
