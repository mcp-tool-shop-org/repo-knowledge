import { describe, it, expect } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMPASS_MODES,
  COMPASS_EMBEDDERS,
  COMPASS_CLIENTS,
  COMPASS_RUNNERS,
  STUDIO_SERVER_IDS,
  KNOWLEDGE_COMPASS_KEYWORDS,
  KNOWLEDGE_COMPASS_BACKEND,
  COMPASS_HELP_TEXT,
  CompassOptionError,
  parseInlineSchemasOption,
  buildCompassConfig,
  buildKnowledgeCompassConfig,
  buildCompassClientConfig,
  buildKnowledgeCompassClientConfig,
  runCompassCliArgs,
} from '../src/index.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');
const DIST_CLI = resolve(REPO_ROOT, 'dist', 'cli.js');
const COMPASS_SRC = resolve(REPO_ROOT, 'src', 'compass.ts');

describe('repo-knowledge Tool Compass (v2.6+) integration', () => {
  it('keeps src/compass.ts pure in-memory with zero disk/network/subprocess side effects', () => {
    const src = readFileSync(COMPASS_SRC, 'utf8');
    expect(src).not.toMatch(/node:fs|['"]fs['"]|writeFile|child_process|node:http|node:https|fetch\(/);
  });

  it('exposes rich keywords (25+) covering all 30 repo-knowledge MCP tools and aliases builders', () => {
    expect(buildKnowledgeCompassConfig).toBe(buildCompassConfig);
    expect(buildKnowledgeCompassClientConfig).toBe(buildCompassClientConfig);
    expect(COMPASS_MODES).toEqual(['dev-bench', 'solo', 'full-studio']);
    expect(COMPASS_EMBEDDERS).toEqual(['ollama', 'npu', 'openai-compatible', 'hash']);
    expect(STUDIO_SERVER_IDS).toEqual([
      'knowledge',
      'intern',
      'polyglot',
      'storyboard',
      'world',
      'voice',
      'humor',
      'jam',
    ]);
    expect(KNOWLEDGE_COMPASS_KEYWORDS.length).toBeGreaterThanOrEqual(25);
    for (const kw of [
      'repo',
      'knowledge',
      'fts5',
      'sqlite',
      'audit',
      'posture',
      'findings',
      'controls',
      'dogfood',
      'architecture',
      'thesis',
      'relationships',
      'health',
      'fsck',
      'portfolio',
      'inventory',
    ]) {
      expect(KNOWLEDGE_COMPASS_KEYWORDS).toContain(kw);
    }
    expect(KNOWLEDGE_COMPASS_BACKEND.command).toBe('npx');
    expect(KNOWLEDGE_COMPASS_BACKEND.args).toEqual([
      '-y',
      '-p',
      '@mcptoolshop/repo-knowledge',
      'rk',
      'mcp',
    ]);
  });

  it('builds dev-bench, solo, full-studio, and custom --servers gateway manifests matching tool-compass v2.6.0', () => {
    const devBench = buildCompassConfig();
    expect(devBench.embedding_provider).toBe('ollama');
    expect(devBench.ollama_url).toBe('http://localhost:11434');
    expect(devBench.embedding_model).toBe('nomic-embed-text');
    expect(devBench.default_top_k).toBe(6);
    expect(devBench.min_confidence).toBe(0.25);
    expect(devBench.hybrid_search).toBe(true);
    expect(devBench.progressive_disclosure).toBe(true);
    expect(devBench.compass_inline_schemas_top_n).toBe(2);
    expect(devBench.auto_sync).toBe(true);
    expect(Object.keys(devBench.backends)).toEqual(['knowledge', 'intern', 'polyglot']);
    expect(devBench.backends.knowledge.command).toBe('npx');
    expect(devBench.backends.knowledge.args).toEqual([
      '-y',
      '-p',
      '@mcptoolshop/repo-knowledge',
      'rk',
      'mcp',
    ]);
    expect(devBench.backends.knowledge.env).toEqual({});
    expect(devBench.backends.knowledge.keywords).toEqual([...KNOWLEDGE_COMPASS_KEYWORDS]);
    expect(devBench.backends.intern.args).toEqual(['-y', 'ollama-intern-mcp']);
    expect(devBench.backends.polyglot.args).toEqual(['-y', '@mcptoolshop/polyglot-mcp']);

    const soloLocal = buildCompassConfig({
      mode: 'solo',
      local: true,
      dbPath: '/tmp/rk.db',
      inlineSchemasTopN: 4,
    });
    expect(Object.keys(soloLocal.backends)).toEqual(['knowledge']);
    expect(soloLocal.backends.knowledge.command).toBe('node');
    expect(soloLocal.backends.knowledge.args[0]).toMatch(/dist[\\/]cli\.js$/);
    expect(soloLocal.backends.knowledge.args[1]).toBe('mcp');
    expect(soloLocal.backends.knowledge.env).toEqual({ RK_DB_PATH: '/tmp/rk.db' });
    expect(soloLocal.compass_inline_schemas_top_n).toBe(4);

    const customLocalPath = buildCompassConfig({
      mode: 'solo',
      localServerPath: '/custom/dist/cli.js',
      dbPath: '   ',
    });
    expect(customLocalPath.backends.knowledge.command).toBe('node');
    expect(customLocalPath.backends.knowledge.args).toEqual(['/custom/dist/cli.js', 'mcp']);
    expect(customLocalPath.backends.knowledge.env).toEqual({});

    const fullStudio = buildCompassConfig({ mode: 'full-studio' });
    expect(Object.keys(fullStudio.backends)).toEqual([...STUDIO_SERVER_IDS]);
    expect(fullStudio.backends.storyboard.args).toEqual(['-y', '@storyboard-os/mcp']);
    expect(fullStudio.backends.world.args).toEqual(['-y', '@world-forge/mcp']);
    expect(fullStudio.backends.voice.args).toEqual(['-y', '@mcptoolshop/voice-soundboard-mcp']);
    expect(fullStudio.backends.humor.args).toEqual(['-y', '@mcptoolshop/sensor-humor']);
    expect(fullStudio.backends.jam.args).toEqual([
      '-y',
      '-p',
      '@mcptoolshop/ai-jam-sessions',
      'ai-jam-sessions-mcp',
    ]);

    const subset = buildCompassConfig({ servers: ['knowledge', 'world', 'knowledge', ' '] });
    expect(Object.keys(subset.backends)).toEqual(['knowledge', 'world']);
  });

  it('supports ollama, npu, openai-compatible, and hash embedders and rejects invalid options', () => {
    const npu = buildCompassConfig({ embedder: 'npu' });
    expect(npu.embedding_provider).toBe('ollama');
    expect(npu.ollama_url).toBe('http://127.0.0.1:11491');
    expect(npu.embedding_model).toBe('bge-base-en-v1.5');
    expect(npu.embedding_query_prefix).toBe('');
    expect(npu.embedding_document_prefix).toBe('');

    const npuCustom = buildCompassConfig({
      embedder: 'npu',
      embedUrl: 'http://127.0.0.1:11500',
      embedModel: 'custom-bge',
    });
    expect(npuCustom.ollama_url).toBe('http://127.0.0.1:11500');
    expect(npuCustom.embedding_model).toBe('custom-bge');

    const openaiDefaults = buildCompassConfig({
      embedder: 'openai-compatible',
      embedUrl: '   ',
      embedModel: '   ',
    });
    expect(openaiDefaults.embedding_provider).toBe('openai-compatible');
    expect(openaiDefaults.embedding_base_url).toBe('http://127.0.0.1:1234');
    expect(openaiDefaults.embedding_model).toBe('text-embedding-3-small');

    const openaiCustom = buildCompassConfig({
      embedder: 'openai-compatible',
      embedUrl: 'http://127.0.0.1:9999',
      embedModel: 'custom-embed',
    });
    expect(openaiCustom.embedding_base_url).toBe('http://127.0.0.1:9999');
    expect(openaiCustom.embedding_model).toBe('custom-embed');

    const hash = buildCompassConfig({ embedder: 'hash', inlineSchemasTopN: 0 });
    expect(hash.embedding_provider).toBe('hash');
    expect(hash.compass_inline_schemas_top_n).toBe(0);

    expect(parseInlineSchemasOption('10')).toBe(10);
    expect(() => parseInlineSchemasOption('abc')).toThrow(CompassOptionError);
    expect(() => parseInlineSchemasOption('2.5')).toThrow(/--inline-schemas/);

    expect(() => buildCompassConfig({ mode: 'bad' as never })).toThrow(CompassOptionError);
    expect(() => buildCompassConfig({ embedder: 'bad' as never })).toThrow(CompassOptionError);
    expect(() => buildCompassConfig({ inlineSchemasTopN: -1 })).toThrow(/--inline-schemas/);
    expect(() => buildCompassConfig({ inlineSchemasTopN: 11 })).toThrow(/--inline-schemas/);
    expect(() => buildCompassConfig({ inlineSchemasTopN: 1.5 })).toThrow(/--inline-schemas/);
    expect(() => buildCompassConfig({ servers: ['', ' '] })).toThrow(/at least one server ID/);
    expect(() => buildCompassConfig({ servers: ['knowledge', 'bogus'] })).toThrow(
      /Unknown studio server/,
    );
  });

  it('builds MCP client snippets across claude, antigravity, cursor, and vscode for all 4 runners', () => {
    for (const client of COMPASS_CLIENTS) {
      for (const runner of COMPASS_RUNNERS) {
        const snippet = buildCompassClientConfig({
          client,
          runner,
          configPath: '/workspace/compass_config.json',
          serverName: 'rk-compass',
        });
        const root =
          client === 'vscode'
            ? ((snippet.mcp as Record<string, unknown>).servers as Record<
                string,
                Record<string, unknown>
              >)
            : (snippet.mcpServers as Record<string, Record<string, unknown>>);
        const entry = root['rk-compass'];
        expect(entry).toBeDefined();
        if (runner === 'docker') {
          expect(entry.command).toBe('docker');
          expect(entry.args).toContain('ghcr.io/mcp-tool-shop-org/tool-compass:gateway');
        } else if (runner === 'npx') {
          expect(entry.command).toBe('npx');
          expect(entry.args).toEqual(['-y', '@mcptoolshop/tool-compass', 'serve']);
          expect(entry.env).toEqual({ TOOL_COMPASS_CONFIG: '/workspace/compass_config.json' });
        } else if (runner === 'uvx') {
          expect(entry.command).toBe('uvx');
          expect(entry.args).toEqual(['tool-compass', 'serve']);
        } else {
          expect(entry.command).toBe('tool-compass');
          expect(entry.args).toEqual(['serve']);
        }
      }
    }

    const defaults = buildCompassClientConfig({ configPath: '   ', serverName: '   ' });
    const entry = (defaults.mcpServers as Record<string, Record<string, unknown>>)['tool-compass'];
    expect(entry).toBeDefined();
    expect(entry.env).toEqual({ TOOL_COMPASS_CONFIG: './compass_config.json' });

    expect(() => buildCompassClientConfig({ client: 'vim' as never })).toThrow(/Unknown --client/);
    expect(() => buildCompassClientConfig({ runner: 'bunx' as never })).toThrow(/Unknown --runner/);
  });

  it('parses rk compass flags in-memory via runCompassCliArgs', () => {
    expect(runCompassCliArgs(['--help'])).toEqual({
      action: 'help',
      message: COMPASS_HELP_TEXT,
      exitCode: 0,
    });
    expect(runCompassCliArgs(['-h']).action).toBe('help');

    const gatewayRes = runCompassCliArgs([
      '',
      '--mode',
      'solo',
      '--embedder',
      'npu',
      '--embed-url',
      'http://127.0.0.1:11491',
      '--embed-model',
      'bge-base-en-v1.5',
      '--inline-schemas',
      '3',
      '--db-path',
      '/tmp/test.db',
      '--local-server-path',
      '/tmp/dist/cli.js',
    ]);
    expect(gatewayRes.action).toBe('compass');
    expect(gatewayRes.exitCode).toBe(0);
    const parsedGateway = JSON.parse(gatewayRes.message) as {
      embedding_provider: string;
      ollama_url: string;
      compass_inline_schemas_top_n: number;
      backends: { knowledge: { command: string; args: string[]; env: Record<string, string> } };
    };
    expect(parsedGateway.embedding_provider).toBe('ollama');
    expect(parsedGateway.ollama_url).toBe('http://127.0.0.1:11491');
    expect(parsedGateway.compass_inline_schemas_top_n).toBe(3);
    expect(parsedGateway.backends.knowledge.command).toBe('node');
    expect(parsedGateway.backends.knowledge.args).toEqual(['/tmp/dist/cli.js', 'mcp']);
    expect(parsedGateway.backends.knowledge.env).toEqual({ RK_DB_PATH: '/tmp/test.db' });

    const clientRes = runCompassCliArgs([
      '--servers',
      'knowledge,intern',
      '--local',
      '--client',
      'vscode',
      '--runner',
      'docker',
      '--config-path',
      './my-compass.json',
      '--server-name',
      'studio-gateway',
    ]);
    expect(clientRes.action).toBe('compass');
    expect(clientRes.exitCode).toBe(0);
    const parsedClient = JSON.parse(clientRes.message) as {
      mcp: { servers: Record<string, { command: string }> };
    };
    expect(parsedClient.mcp.servers['studio-gateway'].command).toBe('docker');

    for (const badArgs of [
      ['--unknown-flag'],
      ['--mode'],
      ['--mode', '--local'],
      ['--inline-schemas', 'abc'],
      ['--client', 'invalid-ide'],
    ]) {
      const errRes = runCompassCliArgs(badArgs);
      expect(errRes.action).toBe('error');
      expect(errRes.exitCode).toBe(2);
      expect(errRes.message).toContain('Error:');
    }
  });

  const describeIfBuilt = existsSync(DIST_CLI) ? describe : describe.skip;

  describeIfBuilt('compiled rk CLI entrypoints (rk compass + rk mcp)', () => {
    it('runs `rk compass` gateway and client modes via dist/cli.js and exits 2 on bad options', () => {
      const stdout = execFileSync(
        process.execPath,
        [DIST_CLI, 'compass', '--mode', 'dev-bench', '--embedder', 'npu'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      const parsed = JSON.parse(stdout) as {
        ollama_url: string;
        backends: Record<string, { args: string[] }>;
      };
      expect(parsed.ollama_url).toBe('http://127.0.0.1:11491');
      expect(Object.keys(parsed.backends)).toEqual(['knowledge', 'intern', 'polyglot']);

      const clientOut = execFileSync(
        process.execPath,
        [DIST_CLI, 'compass', '--client', 'vscode', '--runner', 'npx', '--config-path', './compass.json'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      const parsedClient = JSON.parse(clientOut) as {
        mcp: { servers: { 'tool-compass': { env: { TOOL_COMPASS_CONFIG: string } } } };
      };
      expect(parsedClient.mcp.servers['tool-compass'].env.TOOL_COMPASS_CONFIG).toBe('./compass.json');

      const badRes = spawnSync(
        process.execPath,
        [DIST_CLI, 'compass', '--mode', 'nonexistent'],
        { cwd: REPO_ROOT, encoding: 'utf8', timeout: 15_000 },
      );
      expect(badRes.status).toBe(2);
      expect(badRes.stderr).toContain('Unknown compass --mode');
    });

    it('launches the 30-tool stdio MCP server cleanly via `rk mcp`', () => {
      const tmpDir = mkdtempSync(join(REPO_ROOT, '.tmp-rk-mcp-'));
      try {
        const dbPath = join(tmpDir, 'knowledge.db');
        writeFileSync(
          join(tmpDir, 'rk.config.json'),
          JSON.stringify(
            { dbPath, owners: [], localDirs: [], artifactsRoot: join(tmpDir, 'artifacts') },
            null,
            2,
          ),
          'utf8',
        );

        const rpc = (obj: Record<string, unknown>): string => JSON.stringify(obj) + '\n';
        const input = [
          rpc({
            jsonrpc: '2.0',
            id: 0,
            method: 'initialize',
            params: {
              protocolVersion: '2024-11-05',
              capabilities: {},
              clientInfo: { name: 'rk-compass-test', version: '0.0.0' },
            },
          }),
          rpc({ jsonrpc: '2.0', method: 'notifications/initialized' }),
          rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
          rpc({
            jsonrpc: '2.0',
            id: 2,
            method: 'tools/call',
            params: { name: 'knowledge_stats', arguments: {} },
          }),
        ].join('');

        const res = spawnSync(process.execPath, [DIST_CLI, 'mcp'], {
          cwd: tmpDir,
          encoding: 'utf8',
          timeout: 20_000,
          input,
          env: { ...process.env, RK_DB_PATH: dbPath, NO_COLOR: '1' },
        });

        expect(res.status === 0 || res.status === null).toBe(true);
        const byId = new Map<number, Record<string, unknown>>();
        for (const raw of (res.stdout || '').split('\n')) {
          const line = raw.trim();
          if (!line) continue;
          const msg = JSON.parse(line) as { id?: number; result?: Record<string, unknown> };
          if (typeof msg.id === 'number' && msg.result) {
            byId.set(msg.id, msg.result);
          }
        }

        const toolsList = byId.get(1)?.tools as { name: string }[] | undefined;
        expect(toolsList).toBeDefined();
        expect(toolsList!.length).toBe(30);

        const statsCall = byId.get(2)?.content as { text: string }[] | undefined;
        expect(statsCall).toBeDefined();
        const statsPayload = JSON.parse(statsCall![0].text) as { repos: number };
        expect(statsPayload.repos).toBe(0);
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });
});
