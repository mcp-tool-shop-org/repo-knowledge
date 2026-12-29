/**
 * Shared catalog enum tuples — single source of truth across SQLite DB helpers,
 * CLI validators, MCP Zod schemas, and public exports.
 *
 * Leaf module (zero imports) so src/db/init.ts, src/index.ts, src/cli.ts, and
 * src/mcp/server.ts can all import from here without circular dependencies.
 */

/** Mirror of repo_notes.note_type CHECK constraint in src/db/schema.sql. */
export const NOTE_TYPES = [
  'thesis', 'architecture', 'warning', 'next_step',
  'drift_risk', 'release_summary', 'convention',
  'pain_point', 'command', 'general',
] as const;
export type NoteType = (typeof NOTE_TYPES)[number];

/** Mirror of repo_relationships.relation_type CHECK constraint (schema.sql + migration-011). */
export const RELATION_TYPES = [
  'depends_on', 'related_to', 'supersedes',
  'shares_domain_with', 'shares_package_with', 'companion_to',
  'wraps', 'collaborated_in_mission',
] as const;
export type RelationType = (typeof RELATION_TYPES)[number];

/** Mirror of repos.status CHECK constraint in src/db/schema.sql. */
export const REPO_STATUSES = [
  'active', 'paused', 'archived', 'unknown',
] as const;
export type RepoStatus = (typeof REPO_STATUSES)[number];

/** Catalog convention for repos.category (enforced at application layer). */
export const REPO_CATEGORIES = [
  'product', 'tool', 'library', 'experiment', 'blueprint', 'marketing',
] as const;
export type RepoCategory = (typeof REPO_CATEGORIES)[number];

/** Closed enum for repos.lifecycle_status (migration-006). */
export const LIFECYCLE_STATUSES = [
  'active', 'deprecated', 'archived', 'superseded', 'marketing_wing', 'prototype',
] as const;
export type LifecycleStatus = (typeof LIFECYCLE_STATUSES)[number];

/** Closed enum for repos.publisher_method (migration-007). */
export const PUBLISHER_METHODS = [
  'pypi_trusted', 'pypi_token', 'npm_token', 'npm_trusted',
  'github_release_only', 'none',
] as const;
export type PublisherMethod = (typeof PUBLISHER_METHODS)[number];

/** Closed enum for repo_published_versions.channel (migration-007). */
export const PUBLISHED_VERSION_CHANNELS = [
  'npm', 'pypi', 'github_release', 'vsce',
] as const;
export type PublishedVersionChannel = (typeof PUBLISHED_VERSION_CHANNELS)[number];

/** Closed enum for repos.last_ci_status (migration-008). */
export const CI_STATUSES = [
  'passing', 'failing', 'unknown', 'no_workflow',
] as const;
export type CiStatus = (typeof CI_STATUSES)[number];

/** Closed enum for repo_workflow_actions.pin_quality (migration-009). */
export const PIN_QUALITIES = [
  'sha', 'immutable-semver', 'mutable-semver', 'major', 'branch',
] as const;
export type PinQuality = (typeof PIN_QUALITIES)[number];
