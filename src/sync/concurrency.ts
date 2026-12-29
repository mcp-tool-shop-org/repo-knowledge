/**
 * Non-blocking subprocess execution and bounded-concurrency helpers for sync
 * pipelines. Keeps the Node.js event loop responsive (especially for the
 * single-threaded MCP server) while capping fan-out to respect GitHub
 * secondary rate limits and disk I/O bounds.
 */
import { execFile, type ExecFileOptionsWithStringEncoding } from 'child_process';

/** Conservative default concurrency across GitHub/local/build-health workers. */
export const DEFAULT_SYNC_CONCURRENCY = 4;

export interface ExecFileResult {
  stdout: string;
  stderr: string;
}

/**
 * Promise wrapper around callback-based `child_process.execFile`.
 * Preserves `stdout`/`stderr` on rejected errors (needed for `npm audit --json`
 * which exits 1 when vulnerabilities are found).
 */
export function execFileAsync(
  file: string,
  args: readonly string[],
  options: Omit<ExecFileOptionsWithStringEncoding, 'encoding'> & { encoding?: 'utf-8' | 'utf8' } = {},
): Promise<ExecFileResult> {
  return new Promise<ExecFileResult>((resolve, reject) => {
    execFile(
      file,
      [...args],
      { ...options, encoding: 'utf-8' },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '');
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '');
        if (err) {
          const enriched = err as Error & { stdout?: string; stderr?: string };
          if (enriched.stdout === undefined) enriched.stdout = outStr;
          if (enriched.stderr === undefined) enriched.stderr = errStr;
          reject(enriched);
          return;
        }
        resolve({ stdout: outStr, stderr: errStr });
      },
    );
  });
}

/**
 * Map `items` through an async `worker` with bounded concurrency, preserving
 * input order in the returned array.
 */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const limit = Math.max(1, Math.min(Math.trunc(concurrency) || DEFAULT_SYNC_CONCURRENCY, items.length));
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker(): Promise<void> {
    while (nextIndex < items.length) {
      const current = nextIndex++;
      results[current] = await worker(items[current], current);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}
