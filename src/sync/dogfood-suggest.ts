/**
 * Dogfood intelligence retrieval — query synced intelligence facts.
 *
 * Answers: "What should this repo/surface inherit from dogfood learning?"
 * Reads from repo_facts (synced by syncDogfood), not from testing-os directly.
 */
import { getDb, getRepoIdBySlug } from '../db/init.js';
import { queryAll, queryOne } from '../db/row-decoders.js';

export interface DogfoodSuggestion {
  findings: SuggestedFinding[];
  patterns: SuggestedPattern[];
  recommendations: SuggestedRecommendation[];
  doctrine: SuggestedDoctrine[];
}

interface SuggestedFinding {
  finding_id: string;
  title: string;
  issue_kind: string;
  summary: string;
  repo: string;
}

interface SuggestedPattern {
  pattern_id: string;
  title: string;
  pattern_strength: string;
  summary: string;
}

interface SuggestedRecommendation {
  recommendation_id: string;
  title: string;
  recommendation_kind: string;
  confidence: string;
  action_details: string;
}

interface SuggestedDoctrine {
  doctrine_id: string;
  statement: string;
  strength: string;
}

/**
 * Get dogfood intelligence suggestions by repo slug.
 */
export function suggestByRepo(repoSlug: string): DogfoodSuggestion {
  const repoId = getRepoIdBySlug(repoSlug);
  if (!repoId) return empty();
  return queryFacts(repoId);
}

/**
 * Escape SQL LIKE metacharacters (`%`, `_`, and the escape char itself)
 * so operator free-text is matched literally rather than as a wildcard.
 * Pairs with an `ESCAPE '\'` clause on the LIKE.
 *
 * sync-A-007: without this, a `--surface` value like `mcp_server` treats
 * the `_` as "any single char" and `report%` matches everything after
 * `report`. The percent we wrap around the term for the CSV prefilter is
 * added AFTER escaping, so it stays a real wildcard.
 */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * Get dogfood intelligence suggestions by surface.
 * Searches across all repos that have the specified surface.
 *
 * The `surfaces` fact stores a comma-joined CSV of surface names
 * (see dogfood.ts: `surfaceNames.join(',')`). We narrow candidate repos
 * with an ESCAPE-clause LIKE prefilter, then confirm EXACT comma-split
 * membership in JS so a surface like `cli` does not substring-match a
 * repo whose only surface is `cli-docs`.
 */
const SURFACE_CHUNK_SIZE = 500;

export function suggestBySurface(surface: string): DogfoodSuggestion {
  const db = getDb();
  const rows = queryAll<{ repo_id: number; value: string }>(db, `
    SELECT DISTINCT repo_id, value FROM repo_facts
    WHERE fact_type = 'dogfood' AND key = 'surfaces' AND value LIKE ? ESCAPE '\\'
  `, [`%${escapeLike(surface)}%`]);

  const matchedRepoIds: number[] = [];
  const seenRepoIds = new Set<number>();
  for (const row of rows) {
    const surfaceList = row.value.split(',').map((s) => s.trim());
    if (surface && !surfaceList.includes(surface)) continue;
    if (!seenRepoIds.has(row.repo_id)) {
      seenRepoIds.add(row.repo_id);
      matchedRepoIds.push(row.repo_id);
    }
  }

  if (matchedRepoIds.length === 0) return empty();

  const result = empty();
  const seenFindings = new Set<string>();
  const seenPatterns = new Set<string>();
  const seenRecs = new Set<string>();
  const seenDocs = new Set<string>();

  // Bulk-load dogfood.* facts + repo slugs in chunked IN(...) queries instead
  // of calling queryFacts(repoId) inside a per-repo loop (2N+1 -> O(1)).
  for (let offset = 0; offset < matchedRepoIds.length; offset += SURFACE_CHUNK_SIZE) {
    const chunk = matchedRepoIds.slice(offset, offset + SURFACE_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(',');
    const facts = queryAll<{ fact_type: string; key: string; value: string; slug: string }>(db, `
      SELECT f.fact_type, f.key, f.value, r.slug
      FROM repo_facts f
      JOIN repos r ON r.id = f.repo_id
      WHERE f.repo_id IN (${placeholders}) AND f.fact_type LIKE 'dogfood.%'
      ORDER BY f.repo_id, f.id
    `, chunk);

    for (const fact of facts) {
      try {
        const data = JSON.parse(fact.value);
        if (fact.fact_type === 'dogfood.finding') {
          if (!seenFindings.has(fact.key)) {
            result.findings.push({
              finding_id: fact.key,
              title: data.title || '',
              issue_kind: data.issue_kind || '',
              summary: data.summary || '',
              repo: fact.slug || '',
            });
            seenFindings.add(fact.key);
          }
        } else if (fact.fact_type === 'dogfood.pattern') {
          if (!seenPatterns.has(fact.key)) {
            result.patterns.push({
              pattern_id: fact.key,
              title: data.title || '',
              pattern_strength: data.pattern_strength || '',
              summary: data.summary || '',
            });
            seenPatterns.add(fact.key);
          }
        } else if (fact.fact_type === 'dogfood.recommendation') {
          if (!seenRecs.has(fact.key)) {
            result.recommendations.push({
              recommendation_id: fact.key,
              title: data.title || '',
              recommendation_kind: data.recommendation_kind || '',
              confidence: data.confidence || '',
              action_details: data.action_details || '',
            });
            seenRecs.add(fact.key);
          }
        } else if (fact.fact_type === 'dogfood.doctrine') {
          if (!seenDocs.has(fact.key)) {
            result.doctrine.push({
              doctrine_id: fact.key,
              statement: data.statement || '',
              strength: data.strength || '',
            });
            seenDocs.add(fact.key);
          }
        }
      } catch { /* skip unparseable facts */ }
    }
  }

  return result;
}

function queryFacts(repoId: number | bigint): DogfoodSuggestion {
  const db = getDb();
  const result = empty();

  const facts = queryAll<{ fact_type: string; key: string; value: string }>(db, `
    SELECT fact_type, key, value FROM repo_facts WHERE repo_id = ? AND fact_type LIKE 'dogfood.%'
  `, [repoId]);

  const repoRow = queryOne<{ slug: string }>(db, 'SELECT slug FROM repos WHERE id = ?', [repoId]);
  const repoSlug = repoRow?.slug || '';

  for (const fact of facts) {
    try {
      const data = JSON.parse(fact.value);

      if (fact.fact_type === 'dogfood.finding') {
        result.findings.push({
          finding_id: fact.key,
          title: data.title || '',
          issue_kind: data.issue_kind || '',
          summary: data.summary || '',
          repo: repoSlug,
        });
      } else if (fact.fact_type === 'dogfood.pattern') {
        result.patterns.push({
          pattern_id: fact.key,
          title: data.title || '',
          pattern_strength: data.pattern_strength || '',
          summary: data.summary || '',
        });
      } else if (fact.fact_type === 'dogfood.recommendation') {
        result.recommendations.push({
          recommendation_id: fact.key,
          title: data.title || '',
          recommendation_kind: data.recommendation_kind || '',
          confidence: data.confidence || '',
          action_details: data.action_details || '',
        });
      } else if (fact.fact_type === 'dogfood.doctrine') {
        result.doctrine.push({
          doctrine_id: fact.key,
          statement: data.statement || '',
          strength: data.strength || '',
        });
      }
    } catch { /* skip unparseable facts */ }
  }

  return result;
}

function empty(): DogfoodSuggestion {
  return { findings: [], patterns: [], recommendations: [], doctrine: [] };
}
