/**
 * Documentation, manifest, and CI parity guard suite (214a284f + fd9944fd).
 *
 * Ensures code, exports, package.json, CI workflows, README, and Starlight
 * handbook stay synchronized without manual drift.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isBuiltin } from 'node:module';
import * as pkgApi from '../src/index.js';
import { RELATION_TYPES, PUBLISHED_VERSION_CHANNELS } from '../src/db/enums.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const ROOT = join(__dirname, '..');

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (entry.isFile() && entry.name.endsWith('.ts')) out.push(full);
  }
  return out;
}

function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return `${parts[0]}/${parts[1]}`;
  }
  return specifier.split('/')[0];
}

describe('public API & docs parity (214a284f)', () => {
  it('exports RepoKnowledgeError and RkError type from src/index.ts', () => {
    expect(typeof pkgApi.RepoKnowledgeError).toBe('function');
    const err = new pkgApi.RepoKnowledgeError('TEST_CODE', 'boom', { hint: 'try again', retryable: true });
    expect(err.code).toBe('TEST_CODE');
    expect(err.hint).toBe('try again');
    expect(err.retryable).toBe(true);
    const indexSrc = readFileSync(join(ROOT, 'src', 'index.ts'), 'utf-8');
    expect(indexSrc).toContain('export type { RkError }');
  });

  it('documents all 8 RELATION_TYPES in reference.md and beginners.md', () => {
    const refDoc = readFileSync(join(ROOT, 'site', 'src', 'content', 'docs', 'handbook', 'reference.md'), 'utf-8');
    const begDoc = readFileSync(join(ROOT, 'site', 'src', 'content', 'docs', 'handbook', 'beginners.md'), 'utf-8');
    for (const rel of RELATION_TYPES) {
      expect(refDoc, `reference.md missing ${rel}`).toContain(`\`${rel}\``);
      expect(begDoc, `beginners.md missing ${rel}`).toContain(`\`${rel}\``);
    }
  });

  it('documents all PUBLISHED_VERSION_CHANNELS (including vsce) in README, usage.md, and mcp-server.md', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf-8');
    const usage = readFileSync(join(ROOT, 'site', 'src', 'content', 'docs', 'handbook', 'usage.md'), 'utf-8');
    const mcpDoc = readFileSync(join(ROOT, 'site', 'src', 'content', 'docs', 'handbook', 'mcp-server.md'), 'utf-8');
    for (const ch of PUBLISHED_VERSION_CHANNELS) {
      expect(readme, `README.md missing channel ${ch}`).toContain(ch);
      expect(usage, `usage.md missing channel ${ch}`).toContain(ch);
      expect(mcpDoc, `mcp-server.md missing channel ${ch}`).toContain(ch);
    }
  });

  it('documents RK_DB_PATH, RK_NO_MIGRATION_BACKUP, and RK_RIG_ID in README and reference.md', () => {
    const readme = readFileSync(join(ROOT, 'README.md'), 'utf-8');
    const refDoc = readFileSync(join(ROOT, 'site', 'src', 'content', 'docs', 'handbook', 'reference.md'), 'utf-8');
    for (const envVar of ['RK_DB_PATH', 'RK_NO_MIGRATION_BACKUP', 'RK_RIG_ID']) {
      expect(readme, `README.md missing ${envVar}`).toContain(envVar);
      expect(refDoc, `reference.md missing ${envVar}`).toContain(envVar);
    }
  });

  it('HANDBOOK.md does not reference non-existent src/db/migrations/ directory', () => {
    const handbook = readFileSync(join(ROOT, 'HANDBOOK.md'), 'utf-8');
    expect(handbook).not.toContain('src/db/migrations/');
    expect(handbook).toContain('src/db/');
  });

  it('rk health table --json succeeds on the built CLI entrypoint (214a284f)', () => {
    const distCli = join(ROOT, 'dist', 'cli.js');
    if (!existsSync(distCli)) return;
    const dir = mkdtempSync(join(tmpdir(), 'rk-cli-ht-'));
    try {
      const dbPath = join(dir, 'knowledge.db');
      writeFileSync(join(dir, 'rk.config.json'), JSON.stringify({ dbPath, owners: [], localDirs: [] }));
      const res = spawnSync('node', [distCli, 'health', 'table', '--json'], {
        cwd: dir,
        encoding: 'utf-8',
        timeout: 15000,
        env: { ...process.env, NO_COLOR: '1' },
      });
      expect(res.status, res.stderr).toBe(0);
      expect(() => JSON.parse(res.stdout)).not.toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('manifest, dependency, and CI matrix parity (fd9944fd)', () => {
  it('declares every external runtime import in package.json dependencies (no phantom imports, no @types/*)', () => {
    const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf-8')) as {
      dependencies: Record<string, string>;
      engines: { node: string };
    };

    // Zero @types/* in runtime dependencies
    for (const dep of Object.keys(pkg.dependencies)) {
      expect(dep.startsWith('@types/'), `unexpected @types dep in runtime dependencies: ${dep}`).toBe(false);
    }
    expect(pkg.dependencies).toHaveProperty('zod');
    expect(pkg.engines.node).toBe('>=22.12');

    // Every non-relative, non-builtin import in src/**/*.ts must be declared in dependencies
    const importRe = /^(?:import|export)\s+(?!type\b)[\s\S]*?\bfrom\s+['"]([^'"]+)['"]/gm;
    const files = walkTsFiles(join(ROOT, 'src'));
    for (const file of files) {
      const stripped = readFileSync(file, 'utf-8')
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/^\s*\/\/.*$/gm, '');
      for (const m of stripped.matchAll(importRe)) {
        const spec = m[1];
        if (spec.startsWith('.') || spec.startsWith('/')) continue;
        if (isBuiltin(spec)) continue;
        const pkgName = packageNameOf(spec);
        expect(
          pkg.dependencies[pkgName],
          `Phantom runtime import "${pkgName}" in ${file} is not in package.json dependencies`,
        ).toBeDefined();
      }
    }
  });

  it('aligns CI Node matrix ([22, 24]) with engines.node and release.yml while keeping job names', () => {
    const ciYml = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf-8');
    expect(ciYml).toContain('build-and-test:');
    expect(ciYml).toContain('codecov:');
    expect(ciYml).toMatch(/node-version:\s*\[22,\s*24\]/);
    expect(ciYml).not.toMatch(/node-version:\s*\[20,/);

    const releasePath = join(ROOT, '.github', 'workflows', 'release.yml');
    if (existsSync(releasePath)) {
      const releaseYml = readFileSync(releasePath, 'utf-8');
      const m = releaseYml.match(/node-version:\s*['"]?(\d+)/);
      if (m) {
        const releaseMajor = Number(m[1]);
        expect([22, 24]).toContain(releaseMajor);
      }
    }
  });
});
