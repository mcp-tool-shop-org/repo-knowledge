---
title: CLI Usage
description: Complete guide to using the rk command-line interface.
sidebar:
  order: 2
---

## Core commands

### `rk init`

Initialize the workspace: creates config file, database directory, and seeds the 80-control audit catalog.

### `rk sync`

Full sync cycle: fetches GitHub org metadata, scans local directories, and rebuilds the FTS index.

```bash
# Sync a single org
rk sync --owners my-org

# Sync multiple orgs with local scanning
rk sync --owners org1,org2 --local /path/to/repos

# Cap local scan recursion (default: 4)
rk sync --owners my-org --local /path/to/repos --local-depth 4

# Include release history (slower)
rk sync --owners my-org --releases

# Include forked repos
rk sync --owners my-org --forks

# Archive repos absent from the GitHub listing
rk sync --owners my-org --prune-vanished
```

`--local-depth` sets the max recursion depth for `--local` scanning (default: `4`).

`--prune-vanished` archives repos absent from the GitHub listing. Without the flag, vanished repos are detected and warned only. Use only with a fully-scoped token.

### `rk scan <path>`

Scan a single local repository directory for tech fingerprints, docs, and facts.

```bash
rk scan /path/to/my-project
```

### `rk show <slug>`

Display full knowledge for a repo: metadata, tech stack, notes, relationships, and audit posture.

```bash
rk show my-org/my-repo
```

The Relationships section always appears. When no edges are stored it prints `No relationships recorded` — that is engine state (nothing mapped yet), not a verdict that the repo is isolated or enrichment-complete. `rk show` never invents relationship edges.

### `rk list`

List all repos with optional filters:

```bash
rk list                              # all repos
rk list --language typescript        # filter by language
rk list --shape mcp-server           # filter by app shape
rk list --status active              # filter by status
```

### `rk find <query>`

Full-text search across all indexed content: READMEs, changelogs, notes, descriptions. Use `--limit` (`-n`) to control the number of results (default: 10).

```bash
rk find "authentication middleware"
rk find "react component testing" --limit 20
```

### `rk related <slug>`

Show repos related to a given repo via mapped relationships.

```bash
rk related my-org/my-repo
rk related my-org/my-repo --json
```

When no edges are recorded, the text path prints `No relationships recorded for: <slug>` and exits successfully. `--json` emits `[]` so machine consumers never hit the human sentinel. Both are honest engine state (zero stored rows), not Isolated-OK folklore and not a finished enrichment signal.

MCP `related_repos` keeps the same empty collection as `{ "slug": "<slug>", "relationships": [] }` so agents can treat `[]` as incompleteness without a schema break.

### `rk note <slug>`

Add (or `--delete`) a note on a repo. `--type` (`-t`) is required. `--content` (`-c`) is required when adding, not when deleting. Optional: `--title` (defaults to the note type).

`--delete` deletes the note identified by `--type` + `--title` (the title default is the same as when adding).

Note types: `thesis`, `architecture`, `convention`, `warning`, `next_step`, `drift_risk`, `release_summary`, `command`, `pain_point`, `general`.

```bash
rk note my-org/my-repo --type thesis --content "Core auth service for all org APIs"
rk note my-org/my-repo -t warning -c "Rate limiter is hardcoded" --title "Rate limit config"
rk note my-org/my-repo --type thesis --title "..." --delete
```

### `rk relate <from> <type> <to>`

Record a relationship between two repos. Optional: `--note` to add context.

Types: `depends_on`, `related_to`, `supersedes`, `shares_domain_with`, `shares_package_with`, `companion_to`, `wraps`, `collaborated_in_mission`.

```bash
rk relate my-org/api-gateway depends_on my-org/auth-service
rk relate my-org/new-api supersedes my-org/legacy-api --note "Migration planned Q2"
```

### `rk stats`

Show database statistics: repo count, notes, docs, facts, relationships, audit runs.

### `rk reindex`

Rebuild the FTS5 full-text search index. Use when search results seem stale.

## Audit commands

### `rk audit seed-controls`

Seed or update the 80-control canonical audit catalog. Safe to run multiple times.

### `rk audit import <dir>`

Import audit results from a directory containing JSON contract files (`run.json` required; `controls.json`, `findings.json`, `metrics.json`, `artifacts.json` optional).

### `rk audit posture [slug]`

Show audit posture for one repo or the full portfolio. Posture levels: **healthy**, **needs_attention**, **critical**, **unknown**.

```bash
rk audit posture                     # portfolio overview
rk audit posture my-org/my-repo      # single repo
```

### `rk audit findings`

List open findings across the portfolio:

```bash
rk audit findings                    # all open findings
rk audit findings --severity critical
rk audit findings --domain secrets
```

### `rk audit controls`

List canonical controls, optionally filtered by domain:

```bash
rk audit controls
rk audit controls --domain security_sast
```

### `rk audit unaudited`

List repos that have never been audited.

### `rk audit failing <domain>`

List repos that have failing controls in a specific domain.

## Sync commands

### `rk sync-dogfood`

Sync dogfood evidence from dogfood-lab/testing-os into repo facts. One-way read — testing-os remains the write authority.

```bash
# Fetch from GitHub raw URLs (default)
rk sync-dogfood

# Use a local testing-os checkout
rk sync-dogfood --local /path/to/testing-os
```

### `rk suggest-dogfood`

Get dogfood intelligence suggestions for a repo or a product surface. Specify exactly one of `--repo` or `--surface`.

```bash
rk suggest-dogfood --repo mcp-tool-shop-org/shipcheck
rk suggest-dogfood --surface cli
```

## Lifecycle commands

### `rk delete <slug>`

Hard-delete a repo and all child rows (cascade). Irreversible. Pass `--yes` (`-y`) to skip the confirmation prompt.

```bash
rk delete my-org/old-repo
rk delete my-org/old-repo --yes
```

### `rk archive <slug>`

Mark a repo archived (`lifecycle_status=archived`). Preserves notes and findings. Optional: `--reason` (recorded as a warning note).

```bash
rk archive my-org/old-repo --reason "Superseded by my-org/new-repo"
```

### `rk verify-local`

Verify each repo `local_path` exists on the current rig. Optional: `--rig` (default: `RK_RIG_ID` env or hostname), `--strict` (exit non-zero if any drift detected).

```bash
rk verify-local
rk verify-local --rig my-rig --strict
```

### `rk init-rig`

Register the current rig in the rigs table. Optional: `--id` (default: `RK_RIG_ID` env or hostname), `--hostname` (default: OS hostname), `--root` (default: cwd).

```bash
rk init-rig
rk init-rig --id studio --hostname studio-box --root /path/to/workspace
```

### `rk prune`

Hard-delete repos archived longer than `--days` (default: `30`). Without `--apply`, candidates are listed only. Pass `--dry-run` to show candidates without deleting, or `--apply` to delete. Do not combine `--dry-run` and `--apply`.

```bash
rk prune --days 30
rk prune --days 30 --apply
```

## Publish-state commands

**Publish-state is not a registry publish.** These commands read npm / PyPI / GitHub Releases and update local inventory. They do not `npm publish` or upload packages. MCP `repo_versions` is DB-only (no network refresh); CLI `rk versions --refresh` may GET registries.

### `rk versions <slug>`

Show the cross-channel published-version dashboard (`npm`, `pypi`, `github_release`, `vsce`). Optional: `--refresh` (sync from registries before rendering), `--strict` (exit non-zero if the `--refresh` sync surfaced errors), `--channel` (`npm|pypi|github_release|vsce`).

```bash
rk versions my-org/my-repo
rk versions my-org/my-repo --refresh --channel npm
```

### `rk drift <slug>`

Compare source-of-truth version (`package.json` / `pyproject.toml`) vs registry latest. Optional: `--strict` (exit non-zero if any drift detected).

```bash
rk drift my-org/my-repo
rk drift my-org/my-repo --strict
```

### `rk bind-package <slug>`

Bind npm / PyPI package names and `publisher_method` on a repo. Specify at least one of `--npm`, `--pypi`, `--publisher-method`. Publisher methods: `pypi_trusted`, `pypi_token`, `npm_token`, `npm_trusted`, `github_release_only`, `none`.

```bash
rk bind-package my-org/my-repo --npm @scope/my-repo
rk bind-package my-org/my-repo --pypi my-repo --publisher-method pypi_trusted
```

## Health commands

### `rk health` / `rk health feed`

Change feed since last sync (default `health` surface). Optional: `--refresh` (run build-health sync before rendering), `--strict` (exit non-zero if the `--refresh` sync surfaced errors), `--rig`, `--json`.

```bash
rk health
rk health feed --json
```

### `rk health doctor <slug>`

Single-repo deep-dive: dep audit, CI, actions, and toolchain. Optional: `--refresh`, `--strict`, `--rig`, `--json`.

```bash
rk health doctor my-org/my-repo
rk health doctor my-org/my-repo --json
```

### `rk health table`

Portfolio health table. JSON is the default output (`--json` is accepted explicitly). Optional: `--refresh`, `--strict`, `--rig`, `--json`, `--text` (pretty-text instead of JSON).

```bash
rk health table
rk health table --json
rk health table --text
```

## Operational commands

### `rk owners`

Manage the `rk.config.json` owners list:

```bash
rk owners list
rk owners add my-org
rk owners remove my-org
```

### `rk fsck`

Run DB integrity checks and write a `db_health_runs` audit row. Optional: `--strict` (exit non-zero if any check returns count > 0), `--json`.

```bash
rk fsck
rk fsck --strict --json
```

### `rk diff <slug>`

Show DB-entry change history for a repo over a time window (notes, audit runs, dep-audit snapshots, published versions). Optional: `--since` (default: 7 days ago), `--until` (default: now), `--json`.

```bash
rk diff my-org/my-repo
rk diff my-org/my-repo --since 2026-06-01 --json
```

### `rk runs`

List recent operational runs (`db_health_runs` from `rk fsck`, `sync_runs` from `rk sync`). Optional: `--db-health`, `--sync`, `--limit` (default: `10`), `--json`.

```bash
rk runs
rk runs --sync --limit 5 --json
```

## Backup, restore, and preflight

### `rk backup`

Snapshot the database to a vacuumed copy under `data/backups/` (or `--out`).

```bash
rk backup
rk backup --out /path/to/snapshot.db
```

### `rk restore <path>`

Restore the database from a backup file. Confirm-gated; refuses a newer-schema backup. Pass `--yes` (`-y`) to skip the confirmation prompt.

```bash
rk restore data/backups/snapshot.db
rk restore /path/to/snapshot.db --yes
```

### `rk doctor`

Environment preflight: config, DB, schema version, `gh` auth, current rig, recent sync/fsck runs. Distinct from `rk health doctor <slug>`. Optional: `--json`, `--strict` (exit non-zero when any check is red).

```bash
rk doctor
rk doctor --json --strict
```

### `rk config` / `rk config show`

Show the resolved effective config with per-field provenance. Optional: `--json`.

```bash
rk config
rk config show --json
```

### `rk config validate`

Validate `rk.config.json`. Exits non-zero on placeholder owners, bad shapes, or unresolvable paths. Optional: `--json`.

```bash
rk config validate
```

## Classification

### `rk classify <slug>`

Set curated status, stage, and category. These fields are not populated by `sync` or `scan`. Status: `active`, `paused`, `archived`, `unknown`. Category: `product`, `tool`, `library`, `experiment`, `blueprint`, `marketing`. Pass `""` to clear `stage` or `category`.

```bash
rk classify my-org/my-repo --status active --stage shipped --category tool
rk classify my-org/my-repo --stage ""
```

## Games commands

### `rk games score <worklist>`

Score a REMEDIATION-WORKLIST.md file and display a leaderboard. The scoring engine parses the markdown table and awards points for fixed findings.

```bash
rk games score REMEDIATION-WORKLIST.md
rk games score REMEDIATION-WORKLIST.md --json
rk games score REMEDIATION-WORKLIST.md --markdown
```

## MCP and gateway commands

### `rk mcp`

Start the 30-tool `repo-knowledge` MCP server over stdio (reads `rk.config.json` from the working directory, or `RK_DB_PATH` from the environment).

```bash
rk mcp
```

### `rk compass`

Emit a Tool Compass (`v2.6.0+`) progressive semantic MCP gateway manifest — or an MCP client snippet when `--client` is passed — to stdout (never writes to disk).

- `--mode <dev-bench|solo|full-studio>` — server bundle preset (default: `dev-bench`)
- `--servers <csv>` — explicit comma-separated subset (`knowledge`, `intern`, `polyglot`, `storyboard`, `world`, `voice`, `humor`, `jam`)
- `--embedder <ollama|npu|openai-compatible|hash>` — embedding backend (default: `ollama`; `npu` targets `http://127.0.0.1:11491` with `bge-base-en-v1.5`)
- `--embed-url <url>` / `--embed-model <model>` — custom embedding endpoint or model
- `--inline-schemas <0..10>` — top-N matches that inline full JSON schemas (default: `2`)
- `--db-path <path>` — inject `RK_DB_PATH` into the `knowledge` backend environment
- `--local` / `--local-server-path <path>` — point `knowledge` at a local `dist/cli.js mcp` build
- `--client <claude|antigravity|cursor|vscode>` — emit MCP client snippet instead of gateway manifest
- `--runner <npx|uvx|python|docker>` — Tool Compass launcher for `--client` (default: `npx`)
- `--config-path <path>` / `--server-name <name>` — `TOOL_COMPASS_CONFIG` path and client manifest key

```bash
rk compass --mode dev-bench > compass_config.json
rk compass --client claude --runner npx --config-path ./compass_config.json
```

## Global options

| Option | Description |
|--------|-------------|
| `--version` | Show the current version |
| `--debug` | Show stack traces and verbose output on errors |
| `--help` | Show help for any command |
