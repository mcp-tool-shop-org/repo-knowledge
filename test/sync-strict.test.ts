import { expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { openDb, closeDb, upsertRepo } from '../src/db/init.js';

it('records partial sync failures for doctor and fails strict refreshes', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'rk-failure-'));
  const dbPath = join(cwd, 'fixture.db');
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'PATH'));
  const run = (...args: string[]) => spawnSync(process.execPath, [resolve('dist/cli.js'), ...args], {
    cwd, encoding: 'utf8', env: { ...env, RK_DB_PATH: dbPath, PATH: cwd },
  });
  try {
    writeFileSync(join(cwd, 'rk.config.json'), JSON.stringify({ owners: ['fixture'], localDirs: [join(cwd, 'missing')] }));
    openDb(dbPath);
    try { upsertRepo({ owner: 'fixture', name: 'demo' }); } finally { closeDb(); }
    expect(run('sync').status).toBe(1);
    const row = JSON.parse(run('runs', '--sync', '--json').stdout).sync_runs[0];
    expect(row.exit_code).toBe(1);
    expect(JSON.parse(row.errors_json).map((e: { source: string }) => e.source)).toEqual(['github', 'local']);
    const doctor = run('doctor', '--json', '--strict');
    expect(doctor.status).toBe(2);
    expect(JSON.parse(doctor.stdout).checks).toContainEqual(expect.objectContaining({
      name: 'last sync', status: 'red', detail: expect.stringContaining('exit=1'),
    }));
    expect(run('health', 'doctor', 'fixture/demo', '--refresh', '--strict').status).toBe(2);
    expect(run('versions', 'fixture/demo', '--refresh', '--strict').status).toBe(2);
    console.log('PROOF sync exit 1, github + local recorded, doctor red, doctor + health + versions strict exit 2');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 20000);
