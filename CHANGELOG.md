# Changelog

## [Unreleased]

## [2.3.2] - 2026-12-29

### Fixed
- **Stale workflow pruning & non-zero strict sync/doctor errors (`#63`):** Removed deleted GitHub Actions workflows from persisted health scores and surfaced partial sync failures with non-zero exit codes in strict gates and `doctor` (`90.79%` patch coverage; WS05 verified `0 P0 / 0 P1`).

## [2.3.1] - 2026-12-29

### Security & Reliability
- **SQLite/FTS5 safety, MCP error handling & audit accuracy (`#61`):** Fixed FTS5 rebuild/trigger synchronization, SQLite lifecycle cleanup, MCP server error handling and test coverage (`715/715` tests), and failed npm audit reporting so errored audits never record zero vulnerabilities.
- **Schema/MCP/docs parity & async non-blocking sync (`#61`):** Aligned TypeScript interfaces, Zod schemas, MCP tool docs, and switched sync operations to non-blocking async paths.

### Accessibility
- **Docs site WCAG 2.2 AA (`@mcptoolshop/site-theme@^2.4.2`, `#61`):** Upgraded `site/` to `@mcptoolshop/site-theme@^2.4.2`, fixed Starlight search button contrast/label, and verified keyboard-scrollable handbook tables across all 15 tables.

## [2.3.0] - 2026-12-29

### Security & Compatibility
- **MCP `sync_dogfood` restricts local checkout execution (`#59`):** `src/mcp/server.ts` now rejects arbitrary local checkout paths on the `sync_dogfood` MCP tool so untrusted tool callers cannot execute scripts from arbitrary paths. Trusted local checkout syncing remains supported directly via the `rk` CLI; MCP callers relying on local checkout paths should migrate to CLI invocations.
- **`gh` CLI & API input validation (`#59`):** Validated remote owner/repo segments and switched GitHub sync/publish/build-health subprocess calls to safe `argv` arrays (`src/sync/github.ts`, `publish.ts`, `build-health.ts`, `scripts/sync-releases.cjs`).
- **Dependency hygiene (`#59`):** Refreshed root and `site/` lockfiles (`0` npm audit vulnerabilities across both trees).

### Performance
- **Batched SQLite queries & incremental FTS5 updates (`#59`):** Eliminated query waterfalls and unbatched writes across health table and local/dogfood sync paths, cached per-scan build-health lookups, removed redundant FTS5 rebuilds, and narrowed FTS triggers (`migration-005-fts-triggers.sql`).

### Accessibility
- **Docs site WCAG 2.2 AA (`#59`):** Upgraded `@mcptoolshop/site-theme` to `2.4.1`, raised Starlight light-mode contrast (`7.68:1`), fixed 320px reflow across all 10 routes, added named keyboard-scrollable code regions, and verified with `site/check-a11y.mjs`.

## [2.2.1] - 2026-12-16

### Changed
- **The build moves from tsup to tsdown ([#32](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/32)).** tsup 8.5.1, its last release, forces `baseUrl` into its declaration build, which TypeScript 6 fails as deprecated (TS5101), and that build calls the classic compiler API, which `typescript@7` does not ship. tsdown emits the same package shape with `test/build-output.test.ts` pinning output invariants. Building from source needs Node 22.18+, tsdown's floor; the published package still runs on Node 20+, and CI tests it on Node 20 and 22 against a build made on Node 22.

## [2.2.0] - 2026-12-13

### Added
- **Tool Compass (`v2.6.0+`) progressive semantic gateway integration (`rk compass` & `src/compass.ts`)** — pure in-memory manifest and MCP client snippet builders (`buildCompassConfig`, `buildCompassClientConfig`, `runCompassCliArgs`, `KNOWLEDGE_COMPASS_BACKEND`, `KNOWLEDGE_COMPASS_KEYWORDS`) supporting `dev-bench`, `solo`, and `full-studio` presets (plus `--servers <csv>`), `ollama` / `npu` (`127.0.0.1:11491`) / `openai-compatible` / `hash` embedders, and `claude` / `antigravity` / `cursor` / `vscode` client snippets across `npx`, `uvx`, `python`, and `docker` runners. The 30-tool MCP surface remains unchanged.
- **`rk mcp` CLI subcommand** — launches the 30-tool stdio MCP server directly from the `rk` binary (`rk mcp` / `npx -y -p @mcptoolshop/repo-knowledge rk mcp`).

## [2.1.4] - 2026-12-08

### Security
- Added OpenSSF Scorecard workflow and OpenSSF Best Practices passing badge ([#53](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/53), [#55](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/55)).
- Hardened GitHub Actions workflows with SHA-pinned actions, dependency pinning, security/contributing docs, input validation, and property-based fuzzing via `fast-check` ([#54](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/54)).

### Fixed
- Fixed `release.yml` `needs:` dependencies on `publish-npm` and `publish-release` to include `verify` so `needs.verify.outputs.*` resolve on tag pushes.

## [2.1.3] - 2026-12-06

### Fixed
- Added behavior-accurate 4-hint `ToolAnnotations` across all 30 MCP tools ([#51](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/51)).
- Added M8ven Live Score badge ([#50](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/50)), cleared `minimatch`/`cross-spawn`/`site/` advisories ([#44, #45, #47, #49]), and pinned Atlas 1.28.0 ([#48](https://github.com/mcp-tool-shop-org/repo-knowledge/pull/48)).

## [2.1.2] - 2026-11-08

Patch release: two behaviour fixes, a working build under TypeScript 6, and a dependency security refresh. No breaking changes.

### Fixed

- **`rk audit import` no longer drops a whole audit batch over one unknown finding domain.** A finding whose domain is not one of the 19 allowed values (for example `documentation`, which the dogfood swarm emitted for docs findings) used to abort the entire import, so none of the findings in that batch were saved. The unknown domain is now stored as `code_quality` and reported as a warning: in the `rk audit import` summary, on stderr, and in the import result. A finding with no domain at all is still rejected as malformed.
- **The related-repos result is honest when there is nothing to show.** `rk show` now always prints the Relationships section and says `No relationships recorded` when a repo has no edges, instead of leaving the heading out. The MCP `related_repos` tool still returns `{ "relationships": [] }`. An empty result means nothing is recorded, not that the repo has been checked and is isolated.
- **The build runs again under TypeScript 6.** The declaration (DTS) step of the `tsup` build was failing on a deprecated option that tsup injects; it is now handled for the declaration pass only, so `npm run typecheck` still flags deprecated options in `tsconfig.json`.

### Security

- Dependency refresh clears every advisory `npm audit` reported, including the production chain through the MCP SDK (`proxy-addr`, `hono`, `body-parser`, `path-to-regexp`, `qs`, `zod`, `fast-uri`, `ip-address`, `nanoid`, `@hono/node-server`) and `devalue`. Development-only tools were updated too (`vite`, `vitest`, `postcss`, `source-map-js`, `esbuild`, `minimatch`). `npm audit` now reports 0 vulnerabilities.

### Changed

- CI: runs on every pull request, uploads coverage to Codecov, and checks the Atlas repository map (pinned to 1.24.0). The coverage floor is raised to the measured level (lines 52, branches 48, functions 61; target 90). Test fixtures no longer contain home-directory paths.
- Docs: handbook and README clean-ups (no machine-specific paths, `rk backup`/`rk restore` in the operations guide, clearer install notes). Research notes for STUDY-RK-0xx added to `research/`.

## [2.1.1] - 2026-06-22

Patch release: a cross-platform fix for npm version sync plus two CLI gap-closers. No breaking changes.

### Fixed

- **`rk versions --refresh` now syncs the npm channel on Windows.** The npm version worker shelled out to `npm view`, which is unspawnable via `execFileSync` on Windows — npm is a `.cmd` shim, so a bare name throws `ENOENT` (PATHEXT resolves only through a shell) and naming `npm.cmd` throws `EINVAL` under the Node CVE-2024-27980 mitigation. The npm channel therefore only ever refreshed on POSIX. It now reads the registry packument's `time` object over HTTP (`registry.npmjs.org/<name>`) with the shared transient-retry helper — no subprocess, no PATH/CLI dependency — matching the existing PyPI worker. `rk health`'s `npm audit` + `npx` toolchain probes (which genuinely need the CLI) now spawn through a shell on Windows only, while POSIX keeps its no-shell, injection-proof path.

### Added

- **`rk classify <slug>`** — set the curated lifecycle fields `--status` (`active`/`paused`/`archived`/`unknown`), `--stage` (free-form, e.g. `shipped`), and `--category` (`product`/`tool`/`library`/`experiment`/`blueprint`/`marketing`). These columns are populated by neither `sync` nor `scan` (the GitHub metadata shape carries none of them), so without this command every repo sat at `status='unknown'`. Status and category are enum-validated; `""` clears `stage`/`category`.
- **`rk note --delete`** — retire a superseded note by its `--type` + `--title` key (the same key `note` dedupes on). Notes were previously append/replace-only with no removal path. `--content` is now optional (required only when adding).

## [2.1.0] - 2026-06-20

Dogfood-swarm release: a full four-stage health pass (bug/security → proactive → humanization → visual) plus a feature wave. No breaking changes — every v2.0.0 callsite continues to work. Tests **377 → 515**.

### Added

- **MCP surface 19 → 30 tools.** Health: `health_feed`, `health_doctor`, `health_portfolio`. Operational hygiene: `db_fsck` (discloses its `db_health_runs` write), `repo_diff`, `ops_runs`. Lifecycle: `archive_repo` (canonical-slug echo + optional reason note), `delete_repo` (explicit `confirm: true` gate — the only irreversible MCP op). Publish: `repo_versions`. Dogfood/audit: `suggest_dogfood` (repo/surface mutual-exclusion), `audit_failing` (domain enum). All are reads over already-exported builders; none triggers a network refresh.
- **`--json` on the core query commands** — `list`, `find`, `show`, `related`, `stats`, and the five `audit` reads now emit parseable JSON (a not-found slug emits `{error:"not_found"}` + exit 1, so a `jq` pipeline never gets empty input).
- **`rk backup` / `rk restore`** — first-class DB snapshots (`VACUUM INTO`); restore validates `schema_version`, is confirm-gated, swaps atomically (temp-then-rename), and clears WAL sidecars so a stale WAL can't replay over the restored file.
- **Auto-snapshot before migrations** — `openDb()` snapshots a pre-existing DB to `data/backups/` before the migration ladder runs (skipped for fresh DBs and when `RK_NO_MIGRATION_BACKUP` is set).
- **`rk doctor`** — environment preflight (config, DB, schema-version, `gh auth`, rig, recent runs) with `--json` / `--strict`. **`rk config` / `rk config validate`** — print/validate the resolved config (flags the `your-github-org` placeholder).
- **Terminal color** — `rk health table`, `rk show` posture, and the `rk games` leaderboard render conventional status color; auto-disabled when piped, on `NO_COLOR`/`TERM=dumb`, and over the MCP stdio channel.
- `src/sync/swarm.ts` — swarm control-plane sync. `rk sync-dogfood --local <path>` also reads `swarms/control-plane.db` (read-only) and mirrors the latest run per repo into `repo_facts` (one `dogfood.swarm.finding` per finding + eight `dogfood.swarm` rollups). Re-sync replaces a repo's swarm facts. On rigs where the YAML intelligence store was never populated, this is the only dogfood intelligence source.
- CLI `sync-dogfood` output gains a `Swarm control-plane:` section.

### Fixed

- **Migration durability** — migration-011's `DROP`+`RECREATE` and the idempotent ADD-COLUMN runner are now transaction-wrapped; a crash mid-migration can no longer strand the relationship graph or brick the DB in a no-progress loop. A pre-fix stranded state is detected and recovered.
- **Vanished-repo archival is now opt-in** (`rk sync --prune-vanished`). Listing-absence is ambiguous (a private repo invisible to an under-scoped token looks identical to a deleted one), so a routine `rk sync` only detects-and-warns rather than soft-archiving — closing a path that could escalate to deleting live private repos.
- **Channel discipline** — migration/sync progress now goes to stderr, keeping stdout clean for `--json` and the MCP JSON-RPC frame channel (previously `sync_repos` over MCP could corrupt the protocol stream).
- **MCP resolver** — `add_repo_note`/`add_relationship` now refuse an ambiguous partial slug and echo the canonical slug, so an agent can't silently write to the wrong repo. FTS query terms and `LIKE` filters are metacharacter-escaped.
- Games no-action close no longer earns a phantom perfect-push bonus; audit latest-run selection has a deterministic id tiebreaker; `busy_timeout` set so concurrent writers wait rather than fail; plus ~40 further proactive-health and defensive fixes.
- `loadIntelligenceExport` — the `sync-export` child's stderr is captured, so a crashing legacy exporter degrades to a one-line `sync-export skipped (…)` message with a `run npm ci in <dir>` hint instead of dumping stack traces.

## [2.0.0] - 2026-05-21

Dogfood-swarm release. Schema head advanced **v4 → v11** across 7 additive migrations; 14 new CLI commands; new MCP-discoverable `rk health` surface grounded in 24 cited 2022–2026 findings (study-swarm dispatched 2026-05-20). Tests **74 → 370**. No breaking changes — every callsite from v1.0.5 continues to work; the major bump reflects schema shape rather than API removal.

### Migration from v1.x

- **Drop-in**: existing databases auto-migrate on first `openDb`. Migrations 006–011 are gated on `schema_version` and apply in order; partial-schema fixtures (e.g. v1 baseline created before audit tables) are handled via defensive table-presence guards.
- **New commands** are additive — none replace existing surfaces.
- **MCP server** loads from the same `./mcp` export path (no consumer change).
- **Release pipeline**: `release.yml` switched to OIDC Trusted Publisher (no `NPM_TOKEN` required at publish time; npm package settings must have Trusted Publisher configured for `mcp-tool-shop-org/repo-knowledge/.github/workflows/release.yml`).

### Hardening highlights (Stage A+B+C — included in 2.0.0)

- Fix: `program.parseAsync()` instead of `program.parse()` so async-action rejections surface (was the ROADMAP-flagged silent-exit-0 regression).
- Fix: `migration-002` schema_version now stamps `'2'` (was `'3'`), unbreaking the version state machine.
- Fix: `sync/github.ts` uses `execFileSync` argv form — closes command-injection vector through the `--owners` flag.
- Fix: `scripts/postbuild.js` dynamically globs SQL files — `migration-004` and later were silently missing from the npm tarball.
- Fix: `src/db/init.ts` resolves SQL assets across all bundled layouts (dev / dist/cli.js / dist/mcp/server.js).
- Migration-005 — FTS5 triggers keep `repo_search` in sync without manual rebuilds.

### Added (FT-5 — cross-tool vocabulary + sync gap closure, 2026-05-21)

Three threads land together in FT-5: the cross-tool relationship vocabulary the ROADMAP cited (so MCP servers can declare what they wrap and Role OS missions can leave structured collaboration evidence), the rk.config.json owners-fallback that was supposed to work since Stage A but didn't (sync's resolveConfig override path clobbered file-supplied owners through an undefined-spread bug), and the recursive `--local` auto-scan that ROADMAP FT-5 paired with the GitHub 404 → archived archival path. All additive; no breaking changes to schema, CLI flags, or MCP tool shapes.

- migration-011 — additive schema extension (schema_version 10 → 11):
  - `repo_relationships.relation_type` CHECK enum extended with two new values: `'wraps'` and `'collaborated_in_mission'`. SQLite cannot extend a CHECK constraint via ALTER TABLE; the migration uses the canonical "create new table → INSERT...SELECT → DROP → RENAME" pattern with `PRAGMA foreign_keys = OFF` for the swap. Every existing row is copied byte-identically; the three indexes (`idx_rel_from`, `idx_rel_to`, `idx_rel_unique`) are recreated on the new table.
  - `repos.forge_vault_path` (TEXT, nullable) — game repos point at their forge-vault wing (the offline narrative / asset registry that lives outside the repo itself); non-game repos leave it NULL.
  - Gated at both the schema_version level AND the `cross_tool_vocab_added` meta marker so a manual operator backfill that bumped the version directly doesn't double-apply the table-swap. Minimal-fixture path (tests that lack `repo_relationships`) applies only the additive ADD COLUMN + version bump.
- New strict-migration helper `execMigrationStrict` (does NOT swallow duplicate-column errors, used for table-recreate migrations that must either fully apply or fully reject).
- `RELATION_TYPES` tuple in `src/index.ts` extended to 8 values (6 originals + `wraps`, `collaborated_in_mission`). MCP server's Zod enum + CLI `rk relate` validator + DB CHECK constraint all read from the same tuple; adding new values requires bumping all three in lockstep.
- DB helpers: `setRepoForgeVaultPath(slug, path)` (atomic UPDATE, accepts null to clear), `getRepoForgeVaultPath(slug)` (returns null for unknown slug or NULL column). `getRepo()` already returns `SELECT *` so the column appears automatically.
- `src/sync/github.ts` — vanished-repo archival. Before each owner's fetch, snapshot the set of (slug, repo_id) for `lifecycle_status='active'` repos under that owner. After the fetch, any prior-active repo NOT in the seen set is flipped to `archived` via `archiveRepoBySlug` AND acquires a `warning` note: "GitHub returned 404 at <ISO timestamp>; repo may be deleted, private, or renamed. Investigate or run `rk delete <slug>` to remove." Defense against false positives: archive only fires when the owner-fetch produced at least one result — empty fetch is treated as ambient failure (rate-limit / auth / network blip), not signal. Scoped per-owner so syncing one org never archives repos in another.
- `src/sync/local.ts` — recursive `scanDirectory(dir, { maxDepth })`. Default 4 levels covers the common F:/AI / E:/AI workspace tree. Any subdirectory containing a `.git` is treated as a repo candidate; the scanner does NOT descend INTO a found repo (no double-counting of vendored sub-repos or submodules). Pruned directories (literal denylist + all dot-prefixed names): `node_modules`, `dist`, `build`, `target`, `vendor`, `out`, `__pycache__`, `.venv`, `.next`, `.astro`, `.svelte-kit`, `.turbo`, `.cache`, `.nuxt`, `.parcel-cache`, `.pnpm-store`, `coverage`, and anything starting with `.`. `maxDepth=0` preserves the legacy single-level behavior.
- `src/config.ts` — undefined-override fix. The pre-FT-5 `{ ...config, ...overrides }` spread clobbered file-provided owners when CLI sync forwarded `owners: undefined` through SyncConfig. The fix iterates overrides and skips undefined fields so the file value wins; this is what closes the owners-in-config gap the ROADMAP cited.
- `src/config.ts` — owners-in-config helpers: `readRkConfigFile()` (raw read, returns `{}` on missing/malformed), `writeRkConfigFile(partial)` (atomic write-to-tmp + rename so a crash mid-write cannot corrupt the original; preserves unknown keys for forward compatibility), `listOwners()`, `addOwner(name)` (returns `{ added, owners }`, idempotent), `removeOwner(name)` (returns `{ removed, owners }`, idempotent).
- `rk owners list / add / remove` CLI subcommands — manage the rk.config.json owners list in-place. `rk owners list` prints one owner per line for shell-piping; `rk owners add <owner>` validates the GitHub-identifier shape (A-Z/a-z/0-9/.-_) before writing; `rk owners remove <owner>` exits 2 if the owner is absent so scripts can branch.
- `rk sync` CLI: `--owners` and `--local` no longer have empty-string defaults — omitting them falls back to `rk.config.json` (was supposed to work since Stage A; the config.ts fix makes it actually work). New `--local-depth <N>` (default 4) caps the recursive `--local` scan depth.
- `SyncConfig.localDepth?: number` propagated through `fullSync` into `scanDirectory({ maxDepth })`.
- Public API additions (re-exported from `@mcptoolshop/repo-knowledge`): `setRepoForgeVaultPath`, `getRepoForgeVaultPath`, `readRkConfigFile`, `writeRkConfigFile`, `listOwners`, `addOwner`, `removeOwner`.

### Added (FT-4 — operational hygiene CLI, 2026-05-21)

Operational observability for the silent-failure regression the ROADMAP cited as the originating motivation for FT-4: `rk sync` could complete with zero repos added/updated and leave nothing behind to look at. FT-4 adds two append-only run-history tables plus three CLI surfaces (`rk fsck`, `rk diff`, `rk runs`) that turn the DB into a self-auditing system.

- migration-010 — additive schema extension (schema_version 9 → 10):
  - `db_health_runs` table — one row per `rk fsck` invocation. Records the seven integrity-check counts plus a final `exit_code`. Indexed by `run_at DESC`. The audit-trail counterpart to the live check report; "when was the last clean fsck?" is now a single SELECT.
  - `sync_runs` table — one row per `rk sync` invocation. Records `owners_json` + `dirs_scanned_json` + `repos_added/updated/skipped` counts + `errors_json` + `exit_code`. `started_at` lands at INSERT (in-progress row), `finished_at` lands at the matching UPDATE on completion (or thrown-error catch path). Indexed by `started_at DESC`. Closes the silent-zero-sync regression — the operator now has a permanent record of every sync attempt regardless of whether it added work.
  - Both tables are FK-independent from `repos` — operator-grain audit, not repo-grain. They survive a portfolio that goes to zero repos.
- DB helpers: `insertDbHealthRun`, `listDbHealthRuns(limit=20)`, `getLatestDbHealthRun`, `insertSyncRun`, `completeSyncRun`, `listSyncRuns(limit=20)`. All transactional; the count fields are individually nullable so a caller that opts out of a particular check can pass undefined.
- `src/health/fsck.ts` — seven-check integrity scan composed by `runFsck(opts?)`:
  - `orphan_rows` — child rows whose `repo_id` doesn't exist in `repos` (legacy data pre-dating FK enforcement). Covers `repo_facts`, `repo_docs`, `repo_notes`, `repo_audits`, `repo_releases`, `repo_tech`, `repo_topics`, `repo_local_paths`, `audit_runs`, `audit_findings`, `audit_exceptions`, `repo_published_versions`, `repo_dep_audit_state`, `repo_dep_audit_history`, `repo_workflow_actions`, `repo_workflow_permissions`, `repo_observed_toolchain`.
  - `broken_relationships` — `repo_relationships` rows with `from_repo_id` or `to_repo_id` missing from `repos`.
  - `null_local_path_active` — `lifecycle_status='active'` AND `local_path IS NULL` (sync gap per F-DB-007 Stage A).
  - `stale_local_path` — `local_path` set but `existsSync` is false on the current rig (informational — `repo_local_paths` is the multi-rig authority).
  - `fts_row_count_mismatch` — `repo_search` FTS5 row count vs sum of indexable sources (repos with description/purpose + docs + notes).
  - `invalid_lifecycle_status` — any value outside `LIFECYCLE_STATUSES`.
  - `incomplete_sync_runs` — `sync_runs` with `NULL finished_at` older than 24h (sync crashed without completing the row).
  - Every check returns `{ count, samples (≤5), description }`. Composed report writes one `db_health_runs` row per invocation, returns the report so the CLI can render.
- `src/health/diff.ts` — `getRepoDiff(slug, opts?)` answers "what changed for this repo's DB entry between two timestamps?" Tracked sources: `repo_notes.created_at`, `audit_runs.started_at`, `repo_dep_audit_history.taken_at` (with delta computation across the window's first and last snapshots), `repo_published_versions.synced_at`. Untracked sources surface in the report footer with explicit reasons (`repo_facts` lacks a history table; `repo_relationships` lacks a timestamp; repo-level fields are not snapshotted — see git log). Default window is the last 7 days; `--since` / `--until` override.
- `rk fsck [--strict] [--json]` — runs the seven checks, writes the audit row, prints summary. `--strict` exits non-zero if any check returns count > 0 (CI gates); default is informational (exit 0). `--json` emits the structured `FsckReport`.
- `rk diff <slug> [--since <date>] [--until <date>] [--json]` — structured DB-entry change history for one repo across the resolved window. Pretty text by default, grouped by source.
- `rk runs [--db-health|--sync] [--limit N] [--json]` — lists recent `db_health_runs` and/or `sync_runs` rows. Default shows both with last 10 each. JSON-first per Stage A doctrine.
- `fullSync` now writes a `sync_runs` row at start + UPDATEs at completion (or on thrown error). Transparent wrap — the `FullSyncResult` shape is unchanged. Error path embeds `{message, stack}` in `errors_json` before re-throwing so the audit row is complete even when the run crashes.
- Public API re-exports: `runFsck`, `renderFsckText`, `getRepoDiff`, `renderRepoDiffText`, plus all FT-4 DB helpers and row/insert types from `@mcptoolshop/repo-knowledge`.

### Added (FT-3.5 — research-grounded build health, 2026-05-21)

Research arc: 5-agent study-swarm dispatched 2026-05-20 produced 24 cited findings (2022-2026). Every column, table, and grading threshold below traces back to a named study; citations appear inline at each load-bearing code-decision site.

- migration-009 — additive schema extension (schema_version 8 → 9):
  - `repo_dep_audit_state.critical_cve_ids` + `high_cve_ids` (JSON arrays) — per Pu et al. 2026 (NDSS, "Reachability Analysis of Vulnerabilities in JavaScript Programs"): 68.28% of npm audit findings are unreachable noise; storing CVE IDs (not just counts) lets downstream tools EPSS-join (Jacobs et al. 2021, ACM 10.1145/3436242, ROC AUC 0.838) and KEV-intersect (CISA KEV: 0.004% of CVEs actually exploited).
  - `repo_dep_audit_state.audit_omit_dev` (BOOL) — per Latendresse et al. 2022 (arXiv:2207.14711): <1% of installed deps reach production.
  - `repo_dep_audit_history` table (append-only snapshot timeline) — per VulnCheck Q1 2025: 28.3% of exploited CVEs hit within 24h; deltas matter more than levels.
  - `repo_workflow_actions.resolved_sha` + `pin_quality` + `immutable_publisher` — per CISA Mar 2025 (CVE-2025-30066 tj-actions tag-rewrite — SHA-pinned consumers immune); per OpenSSF 2024 (SHA is the only immutable reference); per GitHub Immutable Actions (2025) (publisher-opt-in flips @v5 risk).
  - `repo_workflow_permissions` table — per Beyer 2016 (SRE Workbook Ch.5): permissions: blocks limit blast radius.
  - `repo_observed_toolchain` table — per JetBrains 2025: drift = declared (toolchain_pin) - observed (per-rig).
- `PIN_QUALITIES` closed enum: `'sha' | 'immutable-semver' | 'mutable-semver' | 'major' | 'branch'` (per OpenSSF 2024 hierarchy). `upsertWorkflowAction` validates and throws on out-of-enum.
- `appendDepAuditHistory(args)` + `getDepAuditHistory(repo_id, limit)` — atomic history insert with state projection refresh.
- `upsertWorkflowPermissions` + `listWorkflowPermissions`, `upsertObservedToolchain` + `listObservedToolchain`, `getToolchainDrift(repo_id)` (declared-vs-observed comparison).
- `getPortfolioHealth()` extended: now surfaces `critical_cve_ids`, `high_cve_ids`, `audit_omit_dev`, `last_ci_run_at`, `last_ci_url`, `toolchain_pin`.
- `src/sync/build-health.ts` — five research-grounded sync workers, all network-graceful (never throw, log to stderr on failure per Tidelift 2024's 62% notification-fatigue finding):
  - `syncNpmAudit(localPath, { omitDev })` — captures CVE IDs from `via[].url`/`.name` (CVE preferred over GHSA per EPSS keyspace).
  - `scanWorkflowActions(localPath, { resolveShas })` — regex-scans `.github/workflows/*.yml`, classifies pin_quality, optionally resolves to 40-char SHA via `gh api repos/<owner>/<name>/commits/<ref>`; probes Immutable Releases via `gh api releases/latest --jq .immutable`. Per Alvarez 2025 (7/100 OSS projects pin everything): grade, recommend, don't auto-fail.
  - `syncCiStatus(owner, repo)` — `gh run list --branch main --limit 10`, derives `pass_rate_last_10`, `consecutive_failures`, `runs_in_last_30d`. Per Memon 2017 (ICSE-SEIP, 84% of pass→fail at Google is flake): status='failing' requires ≥2 consecutive failures, not single red. Per Rehman 2023 (arXiv:2308.10078, 58% of retried failed builds are real): 2 consecutive is the threshold. Per DORA 2024 (elite tier 0-15% change failure rate): pass_rate < 0.7 is red.
  - `scanWorkflowPermissions(localPath)` — captures top-level `permissions:` block (inline or block form), reports `"default"` when absent (the riskiest configuration per Beyer 2016).
  - `observeToolchain(localPath, rigId)` — runs `node --version` / `tsc --version` / `python --version` / `rustc --version` from localPath cwd.
  - `syncBuildHealthForRepo(repo_id, repo, opts)` — orchestrator; partial-result-preserving (never throws).
- `rk health` CLI subcommand (three primitives per Treude & Storey 2010 ICSE'10 feeds-vs-dashboards dichotomy + McIlroy 1978 / jq design):
  - `rk health [feed]` (default) — change-feed since last sync; emits `audit_delta`, `kev_intersect`, `ci_streak_broken` (post-flake threshold), `action_unpinned_new`, `toolchain_drift_new`. `--refresh` re-runs syncBuildHealthForRepo per repo first. `--json` switches to structured output. Per Beyer 2016 ("if a page merely merits a robotic response, it shouldn't be a page") + He 2022 (arXiv:2206.07230, 11.3% Dependabot deprecation from notification fatigue): flake-shaped events deliberately suppressed.
  - `rk health doctor <slug>` — single-repo deep-dive (decision moment per Dowding et al. 2025 IS 20:1: 28% dashboard open rate). Shows latest dep audit (with critical+high CVE IDs + dev-vs-prod scope), workflow actions (with pin_quality grades + resolved SHAs + immutable_publisher flag), CI signal, toolchain declared-vs-observed-per-rig, workflow permissions per file.
  - `rk health table` — portfolio rollup. JSON-first per McIlroy/jq design; `--text` for pretty rendering. Each row carries computed health grades: `ci_health` (red/yellow/green per Memon 2017 / DORA 2024 thresholds), `dep_health` (red only when critical > 0 AND CVE IDs captured — yellow without IDs because counts alone are 68.28%-unreachable per Pu 2026), `action_pin_health` (red for any 'branch' pin per CISA Mar 2025; yellow for any 'major' or non-immutable-publisher 'mutable-semver' per OpenSSF 2024), `toolchain_drift` (bool per JetBrains 2025).

### Added

- `rk delete <slug>` — cascade-delete a repo and all child rows (notes, facts, docs, relationships, audit runs). `--yes` skips the confirmation prompt; default flow requires typing `yes` to confirm. Exits 2 on not-found or user abort.
- `rk archive <slug> [--reason <text>]` — flip `lifecycle_status` to `archived` without deleting (preserves notes/findings). `--reason` is persisted as a `warning` note. Idempotent: archiving an already-archived repo is a no-op.
- `rk verify-local [--rig <id>] [--strict]` — verify each repo's `local_path` exists on the current rig and update `repo_local_paths` with a fresh timestamp. Rig defaults to `RK_RIG_ID` env or `os.hostname()`. `--strict` exits non-zero if any drift detected.
- `rk init-rig [--id <id>] [--hostname <h>] [--root <path>]` — one-shot registration of the current rig in the `rigs` table. Idempotent; safe to re-run.
- `rk prune [--dry-run] [--apply] [--days <N>]` — hard-delete repos archived longer than N days (default 30). Dry-run by default; `--apply` requires a single batch confirmation listing all candidates. GitHub-404 probe deferred to Feature 2.
- `rk versions <slug>` — cross-channel published-version dashboard (npm / pypi / github_release / vsce). `--refresh` syncs from registries first (network); `--channel <name>` filters to one channel.
- `rk drift <slug>` — compare source-of-truth version (local `package.json` / `pyproject.toml`) against the latest registry version recorded in `repo_published_versions`. `--strict` exits non-zero if any drift detected.
- `rk bind-package <slug> [--npm <name>] [--pypi <name>] [--publisher-method <method>]` — manual binding of npm / PyPI package names and publisher method. Validates `--publisher-method` against the enum (`pypi_trusted` | `pypi_token` | `npm_token` | `npm_trusted` | `github_release_only` | `none`); exits 2 on bad enum.
- migration-007: `repos.npm_package_name`, `repos.pypi_package_name`, `repos.publisher_method` columns; new `repo_published_versions` table with composite index `idx_published_versions_repo_channel`.

### Changed

- CLI now uses `parseAsync()` so unhandled rejections from async action handlers surface (and exit non-zero) instead of being swallowed.

## [1.0.5] - 2026-03-25

### Added

- 4 version consistency tests (semver, >= 1.0.0, CHANGELOG, --version flag)

### Fixed

- CLI `--version` was hardcoded to 1.0.1 — now reads dynamically from package.json

## [1.0.0] - 2026-03-18

### Added
- SQLite-backed repo knowledge catalog with FTS5 full-text search
- CLI (`rk`) with 25+ commands for repo management and audit
- MCP server with 20 tools for AI-integrated workflows
- 80-control audit framework across 19 security/quality domains
- Structured audit evidence: runs, controls, findings, metrics
- GitHub sync via `gh` CLI
- Local filesystem scanning with multi-language tech detection
- Multi-agent orchestration templates (The Claude Games)
- Config system: `rk.config.json` for portable workspaces
