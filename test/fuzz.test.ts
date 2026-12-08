/**
 * Property-based fuzz suite using fast-check.
 *
 * Covers FTS5/SQLite indexing, query/search parsing, config resolution,
 * local repo scanning/tech detection, worklist parsing/scoring/rendering,
 * dogfood surface matching, and audit import boundaries.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fc from 'fast-check';
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  openDb, closeDb, getDb,
  upsertRepo, upsertNote, upsertFact, upsertDoc,
  getRepo, findRepos, getRepoIdBySlug, deleteRepoBySlug,
  addRelationship, getRelated, DB_RELATION_TYPES,
} from '../src/db/init.js';
import { rebuildIndex, search, searchRepos } from '../src/search/fts.js';
import { resolveConfig, readRkConfigFile, writeRkConfigFile, addOwner, removeOwner } from '../src/config.js';
import { detectTech, indexDocs } from '../src/sync/local.js';
import { parseWorklist, scoreGame, renderReport, renderJSON, renderMarkdown } from '../src/games/index.js';
import { normalizePassRate, importAudit, importAuditInline } from '../src/audit/import.js';
import { seedControls } from '../src/audit/controls.js';
import { suggestBySurface, suggestByRepo } from '../src/sync/dogfood-suggest.js';
import { runFsck, getRepoDiff } from '../src/health/index.js';

const FC_OPTS = { seed: 42, numRuns: 100 };
const PROTO_KEYS = fc.constantFrom('__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty');

describe('property-based fuzzing: FTS5 indexing & search', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'rk-fuzz-fts-'));
    openDb(join(tmpDir, 'fuzz.db'));
  });

  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('search and searchRepos are total and never throw on arbitrary queries and numeric limits', () => {
    const id = upsertRepo({
      owner: 'fuzz-org',
      name: 'fuzz-repo',
      description: 'TypeScript SQLite FTS5 indexing engine with Unicode 日本語 and symbols @#$%',
      purpose: 'Catalog repositories and audit findings',
    });
    upsertNote(id, 'thesis', 'architecture note', 'Uses FTS5 virtual tables for full-text search.');
    upsertDoc(id, 'README.md', 'readme', 'README', 'Run rk find "query" to search.', 'abc123');
    rebuildIndex();

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.constantFrom(
            '',
            '   \t\n  ',
            '*',
            'AND',
            'OR',
            'NOT',
            'NEAR',
            '(',
            ')',
            '""',
            '"unclosed',
            'col:val',
            'a:b:c*',
            'foo OR (bar NOT baz)',
            '\x00\x01\x02',
            '日本語 🚀',
          ),
        ),
        fc.oneof(
          fc.constant(undefined),
          fc.integer({ min: -100, max: 500 }),
          fc.double({ noDefaultInfinity: false, noNaN: false }),
        ),
        (query, limit) => {
          const opts = limit === undefined ? {} : { limit };
          const rawResults = search(query, opts);
          expect(Array.isArray(rawResults)).toBe(true);
          for (const r of rawResults) {
            expect(typeof r.slug).toBe('string');
            expect(typeof r.source_type).toBe('string');
            expect(typeof r.snippet).toBe('string');
            expect(Number.isFinite(r.rank)).toBe(true);
          }

          const repoResults = searchRepos(query, opts);
          expect(Array.isArray(repoResults)).toBe(true);
          expect(repoResults.length).toBeLessThanOrEqual(100);
          const slugs = repoResults.map((r) => r.slug);
          expect(new Set(slugs).size).toBe(slugs.length);
        },
      ),
      FC_OPTS,
    );
  });

  it('FTS5 indexing and search survive arbitrary repo/note/doc content and rebuildIndex idempotency', () => {
    let counter = 0;
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.string({ maxLength: 120 }),
        fc.string({ maxLength: 200 }),
        fc.string({ maxLength: 200 }),
        (ownerRaw, nameRaw, desc, noteBody, docBody) => {
          const idx = counter++;
          const owner = ownerRaw.replace(/\//g, '_') || `o${idx}`;
          const name = nameRaw.replace(/\//g, '_') || `n${idx}`;
          const repoId = upsertRepo({
            owner,
            name,
            description: desc,
          });
          upsertNote(repoId, 'general', `note-${idx}`, noteBody);
          upsertDoc(repoId, `docs/doc-${idx}.md`, 'docs', `doc-${idx}`, docBody, `sum-${idx}`);

          const count1 = rebuildIndex();
          const count2 = rebuildIndex();
          expect(count1).toBe(count2);
          expect(count1).toBeGreaterThanOrEqual(2);

          const slug = `${owner}/${name}`;
          const fetched = getRepo(slug);
          expect(fetched).not.toBeNull();
          expect(fetched!.slug).toBe(slug);
        },
      ),
      { seed: 42, numRuns: 40 },
    );
  });

  it('SQLite CRUD, findRepos filters, relationships, and cascade delete preserve integrity under fuzzing', () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        fc.string({ maxLength: 40 }),
        (ownerFilter, langFilter, fwFilter, topicFilter) => {
          const rows = findRepos({
            owner: ownerFilter || undefined,
            language: langFilter || undefined,
            framework: fwFilter || undefined,
            topic: topicFilter || undefined,
          });
          expect(Array.isArray(rows)).toBe(true);
          expect(getRepoIdBySlug(`${ownerFilter}/${langFilter}`)).toBeNull();
        },
      ),
      FC_OPTS,
    );

    const a = upsertRepo({ owner: 'org', name: 'alpha' });
    const b = upsertRepo({ owner: 'org', name: 'beta' });
    fc.assert(
      fc.property(fc.string(), (relType) => {
        if ((DB_RELATION_TYPES as readonly string[]).includes(relType)) {
          addRelationship(a, relType, b);
          expect(getRelated(a).length).toBeGreaterThanOrEqual(1);
        } else {
          expect(() => addRelationship(a, relType, b)).toThrow(/Invalid relation_type/);
        }
      }),
      FC_OPTS,
    );

    expect(deleteRepoBySlug('org/alpha')).toEqual({ deleted: true, cascaded_rows: 0 });
    expect(getRepo('org/alpha')).toBeNull();
    expect(deleteRepoBySlug('org/alpha')).toEqual({ deleted: false, cascaded_rows: 0 });
  });
});

describe('property-based fuzzing: config & filesystem entrypoints', () => {
  let tmpDir: string;
  let origCwd: string;

  beforeEach(() => {
    origCwd = process.cwd();
    tmpDir = mkdtempSync(join(tmpdir(), 'rk-fuzz-cfg-'));
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('resolveConfig and readRkConfigFile handle arbitrary malformed JSON shapes without crashing', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.json(),
          fc.constantFrom('null', '[]', '[1, 2]', '123', '"str"', '{"owners":"x","localDirs":42,"dbPath":123,"artifactsRoot":null}'),
        ),
        (rawConfig) => {
          writeFileSync(join(tmpDir, 'rk.config.json'), rawConfig, 'utf-8');
          const cfg = resolveConfig();
          expect(typeof cfg.dbPath).toBe('string');
          expect(typeof cfg.artifactsRoot).toBe('string');
          expect(Array.isArray(cfg.owners)).toBe(true);
          expect(Array.isArray(cfg.localDirs)).toBe(true);
          for (const d of cfg.localDirs) {
            expect(typeof d).toBe('string');
          }

          const rawObj = readRkConfigFile();
          expect(rawObj).toBeTypeOf('object');
          expect(Array.isArray(rawObj)).toBe(false);
        },
      ),
      FC_OPTS,
    );
  });

  it('writeRkConfigFile, addOwner, and removeOwner defend against prototype pollution and bad files', () => {
    fc.assert(
      fc.property(PROTO_KEYS, fc.string({ minLength: 1, maxLength: 30 }), (protoKey, owner) => {
        rmSync(join(tmpDir, 'rk.config.json'), { force: true });
        writeRkConfigFile({ [protoKey]: ['evil'] } as Record<string, unknown>);
        const add1 = addOwner(owner);
        expect(add1.added).toBe(true);
        expect(add1.owners).toContain(owner);

        const add2 = addOwner(owner);
        expect(add2.added).toBe(false);

        const rem = removeOwner(owner);
        expect(rem.removed).toBe(true);
        expect(rem.owners).not.toContain(owner);
      }),
      FC_OPTS,
    );
  });

  it('detectTech and indexDocs tolerate arbitrary package.json and markdown contents', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.json(),
          fc.constantFrom('null', '[]', '{"name": 123, "dependencies": "bad", "bin": true}'),
        ),
        fc.string({ maxLength: 500 }),
        (pkgRaw, readmeRaw) => {
          const repoDir = mkdtempSync(join(tmpDir, 'repo-'));
          writeFileSync(join(repoDir, 'package.json'), pkgRaw, 'utf-8');
          writeFileSync(join(repoDir, 'README.md'), readmeRaw, 'utf-8');
          mkdirSync(join(repoDir, 'docs'), { recursive: true });
          writeFileSync(join(repoDir, 'docs', 'guide.md'), readmeRaw, 'utf-8');

          const tech = detectTech(repoDir);
          expect(typeof tech.app_shape).toBe('string');
          expect(Array.isArray(tech.frameworks)).toBe(true);

          const docs = indexDocs(repoDir);
          expect(Array.isArray(docs)).toBe(true);
          for (const d of docs) {
            expect(typeof d.checksum).toBe('string');
            expect(d.checksum.length).toBe(32);
          }

          rmSync(repoDir, { recursive: true, force: true });
        },
      ),
      { seed: 42, numRuns: 50 },
    );
  });
});

describe('property-based fuzzing: games, dogfood-suggest, health & audit boundaries', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = mkdtempSync(join(tmpdir(), 'rk-fuzz-misc-'));
    openDb(join(tmpDir, 'misc.db'));
    seedControls(getDb());
  });

  afterEach(() => {
    closeDb();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it('parseWorklist, scoreGame, and renderers are total and prototype-safe on arbitrary markdown', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.array(
            fc.tuple(
              fc.constantFrom(
                '[x] done by alice 2026-01-01',
                '[x] BLOCKED bob 2026-01-01',
                '[x] skipped by __proto__ 2026-01-01',
                '[~] claimed by constructor 2026-01-01',
                '[ ]',
              ),
              fc.string({ maxLength: 20 }),
              fc.integer({ min: 0, max: 100000 }),
              fc.integer({ min: 0, max: 100 }),
            ),
            { maxLength: 10 },
          ).map((entries) =>
            entries
              .map(([st, slug, h, pct]) => `| ${st} | ${slug.replace(/\|/g, '')} | ${h}H 1M 2L | ${pct}% |`)
              .join('\n'),
          ),
        ),
        (md) => {
          const rows = parseWorklist(md);
          expect(Array.isArray(rows)).toBe(true);

          const summary = scoreGame(rows);
          expect(summary.totalRepos).toBe(rows.length);
          expect(Number.isFinite(summary.done)).toBe(true);
          expect(Number.isFinite(summary.blocked)).toBe(true);

          const report = renderReport(summary);
          const jsonStr = renderJSON(summary);
          const mdStr = renderMarkdown(summary);
          expect(typeof report).toBe('string');
          expect(() => JSON.parse(jsonStr)).not.toThrow();
          expect(typeof mdStr).toBe('string');
        },
      ),
      FC_OPTS,
    );
  });

  it('suggestBySurface escapes LIKE metacharacters cleanly on arbitrary surface inputs', () => {
    const r1 = upsertRepo({ owner: 'o', name: 'cli-tool' });
    const r2 = upsertRepo({ owner: 'o', name: 'mcp-tool' });
    upsertFact(r1, 'dogfood', 'surfaces', 'cli,cli-docs');
    upsertFact(r2, 'dogfood', 'surfaces', 'mcp_server,web%ui');
    upsertFact(
      r1,
      'dogfood.finding',
      'F-1',
      JSON.stringify({ title: 'cli issue', issue_kind: 'bug', summary: 's' }),
    );
    upsertFact(
      r2,
      'dogfood.finding',
      'F-2',
      JSON.stringify({ title: 'mcp issue', issue_kind: 'bug', summary: 's' }),
    );

    fc.assert(
      fc.property(
        fc.oneof(
          fc.string(),
          fc.constantFrom('%', '_', '\\', '%%', 'cli', 'cli-docs', 'mcp_server', 'web%ui', 'mcp%'),
        ),
        (surface) => {
          const res = suggestBySurface(surface);
          expect(Array.isArray(res.findings)).toBe(true);
          if (surface === '%' || surface === '_' || surface === '\\' || surface === 'mcp%') {
            expect(res.findings).toHaveLength(0);
          }
          expect(suggestByRepo(surface).findings).toBeInstanceOf(Array);
        },
      ),
      FC_OPTS,
    );
  });

  it('normalizePassRate and importAuditInline enforce bounds and reject invalid inputs cleanly', () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.constant(null),
          fc.constant(undefined),
          fc.double({ noDefaultInfinity: false, noNaN: false }),
        ),
        (val) => {
          if (val == null) {
            expect(normalizePassRate(val)).toBeNull();
          } else if (!Number.isFinite(val) || val < 0 || val > 100) {
            expect(() => normalizePassRate(val)).toThrow(/Invalid pass_rate/);
          } else {
            const norm = normalizePassRate(val)!;
            expect(norm).toBeGreaterThanOrEqual(0);
            expect(norm).toBeLessThanOrEqual(1);
          }
        },
      ),
      FC_OPTS,
    );

    upsertRepo({ owner: 'audit-org', name: 'audit-repo' });
    fc.assert(
      fc.property(fc.string({ maxLength: 30 }), fc.string({ maxLength: 30 }), (status, posture) => {
        const validStatuses = ['pass', 'pass_with_findings', 'fail', 'incomplete'];
        const validPostures = ['healthy', 'needs_attention', 'critical', 'unknown'];
        const call = () =>
          importAuditInline({
            run: {
              slug: 'audit-org/audit-repo',
              overall_status: status || undefined,
              overall_posture: posture || undefined,
            },
          });

        if (
          (!status || validStatuses.includes(status)) &&
          (!posture || validPostures.includes(posture))
        ) {
          const res = call();
          expect(Number(res.runId)).toBeGreaterThan(0);
        } else {
          expect(call).toThrow();
        }
      }),
      FC_OPTS,
    );

    const fsck = runFsck();
    expect(fsck.exit_code).toBe(0);
    const diff = getRepoDiff('audit-org/audit-repo');
    expect(diff.slug).toBe('audit-org/audit-repo');
  });

  it('search clamps negative, zero, fractional, and non-finite limits cleanly', () => {
    for (let i = 0; i < 4; i++) {
      upsertRepo({ owner: 'lim-org', name: `repo-${i}`, description: 'common-fuzz-token' });
    }
    rebuildIndex();

    fc.assert(
      fc.property(
        fc.oneof(
          fc.integer({ min: -50, max: 0 }),
          fc.double({ min: -10, max: 10, noDefaultInfinity: false, noNaN: false }),
        ),
        (limit) => {
          const rows = search('common-fuzz-token', { limit });
          expect(Array.isArray(rows)).toBe(true);
          if (typeof limit === 'number' && Number.isFinite(limit) && limit <= 1) {
            expect(rows.length).toBeLessThanOrEqual(1);
          } else {
            expect(rows.length).toBeLessThanOrEqual(20);
          }
        },
      ),
      FC_OPTS,
    );
  });

  it('importAudit rejects traversal and absolute artifact paths under fuzzing', () => {
    upsertRepo({ owner: 'sec-org', name: 'sec-repo' });

    fc.assert(
      fc.property(
        fc.oneof(
          fc.constantFrom(
            '../secret.txt',
            '../../etc/passwd',
            '/etc/passwd',
            '\\Windows\\System32\\cmd.exe',
            'C:\\secret.txt',
            'sub/../../escape.txt',
          ),
          fc.string({ maxLength: 30 }).map((s) => `../${s}`),
        ),
        (badPath) => {
          const dir = mkdtempSync(join(tmpDir, 'audit-'));
          writeFileSync(join(dir, 'run.json'), JSON.stringify({ slug: 'sec-org/sec-repo' }));
          writeFileSync(
            join(dir, 'artifacts.json'),
            JSON.stringify([{ artifact_type: 'log', path: badPath }]),
          );
          expect(() => importAudit(dir)).toThrow(/escapes|absolute|required|string/i);
          rmSync(dir, { recursive: true, force: true });
        },
      ),
      FC_OPTS,
    );
  });
});
