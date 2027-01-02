---
title: Operations
description: Day-to-day operations, backup, recovery, and troubleshooting.
sidebar:
  order: 5
---

## Daily operations

```bash
# Sync repos and rebuild FTS index
rk sync --owners my-org --local /path/to/repos

# Rebuild full-text search if results seem stale
rk reindex

# Check database health
rk stats
```

## Database backup

The knowledge database is a local SQLite file (default: `data/knowledge.db`). Snapshot and restore it with the first-class CLI — `rk backup` writes a vacuumed copy; do not treat a live-file `cp` as the primary path.

```bash
# Vacuumed snapshot under data/backups/
rk backup

# Or write the snapshot to an explicit path
rk backup --out /path/to/knowledge-backup.db
```

`rk backup [--out <path>]` uses SQLite `VACUUM INTO` to write a consistent single-file snapshot under `data/backups/` (or `--out`).

```bash
# Schema-validated restore (confirm-gated; `--yes` skips the prompt)
rk restore data/backups/<timestamp>.db
rk restore data/backups/<timestamp>.db --yes
```

`rk restore <path> [--yes]` schema-validates the snapshot, is confirm-gated, swaps the live database atomically (temp-then-rename), and clears WAL sidecars so a stale WAL cannot replay over the restored file. It refuses a backup whose `schema_version` is newer than this rk build.

## Recovery

If you have a snapshot, restore it with `rk restore <path>` (see above). If the database becomes corrupt and you have no snapshot, or you need a fresh start:

```bash
# Delete the corrupt database and its sidecars together (only for a full wipe — never delete -wal/-shm on their own)
rm data/knowledge.db data/knowledge.db-wal data/knowledge.db-shm

# Re-initialize and seed controls
rk init

# Re-sync from GitHub and local repos
rk sync --owners my-org --local /path/to/repos
```

All data is reconstructable from GitHub metadata and local repo scans. Manually-added notes and relationships will need to be re-entered unless you have a backup.

## Migrations

Schema migrations run automatically when any CLI command or MCP server starts. The current version is tracked in the `meta` table.

If a migration fails:

1. Check the schema version: `sqlite3 data/knowledge.db "SELECT * FROM meta WHERE key = 'schema_version';"`
2. Review migration SQL files in `src/db/`
3. If unrecoverable, delete the database and re-sync

## Troubleshooting

### `gh` not authenticated

```
Error: gh auth status failed
```

Run `gh auth login` and follow the prompts. The `gh` CLI must be authenticated for GitHub sync.

### `better-sqlite3` build fails

```
Error: Could not locate the bindings file
```

`better-sqlite3` installs via the vendor dual path `prebuild-install || node-gyp rebuild --release`: use a matching prebuild when one is available, otherwise compile from source. A prebuild miss (unsupported Node ABI, arch, or runtime) is expected to fall through to `node-gyp`. That is not a claim that prebuilds cover every platform.

This package's `engines.node` is `>=22.12`. The addon's own `engines` list (see the locked `better-sqlite3` package) is vendor majors, not a coverage table. Do not treat those majors as a prebuild matrix.

Install C/C++ build tools when the compile path runs:
- **Ubuntu:** `sudo apt install build-essential`
- **macOS:** `xcode-select --install`
- **Windows:** Install Visual Studio Build Tools

See the [better-sqlite3 troubleshooting guide](https://github.com/WiseLibs/better-sqlite3/blob/master/docs/troubleshooting.md).

### Database locked

```
Error: SQLITE_BUSY: database is locked
```

Another process holds an open write lock on the database (`rk` waits up to 5 seconds via `busy_timeout` before failing). Wait for or close other `rk` CLI sessions and MCP server instances, then retry.

**Never manually delete `-wal` or `-shm` sidecar files** while recovering a locked database — deleting `-wal` discards uncheckpointed transactions and can corrupt the database file.

If the lock persists after all writer processes have exited, safely checkpoint the WAL or create a clean snapshot:

```bash
# Flush and truncate the WAL once no other writers are running
sqlite3 data/knowledge.db "PRAGMA wal_checkpoint(TRUNCATE);"

# Or take a consistent SQLite backup before inspecting further
sqlite3 data/knowledge.db ".backup data/knowledge-recovery.db"
```

### FTS index out of date

If search results don't match expected content:

```bash
rk reindex
```
