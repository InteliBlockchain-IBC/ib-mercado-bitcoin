import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';

test('native include-all coverage gate rejects an eligible module that was never loaded', t => {
  const help = spawnSync(process.execPath, ['--help'], { encoding: 'utf8' }).stdout;
  if (!help.includes('--test-coverage-include-all')) return t.skip('Native include-all coverage requires Node >=24.23.0; functional verifier needs Node >=24.');
  const directory = mkdtempSync(join(tmpdir(), 'reservation-coverage-gate-'));
  try {
    writeFileSync(join(directory, 'unloaded.mjs'), 'export function neverLoaded() { return 1; }\n');
    writeFileSync(join(directory, 'smoke.test.mjs'), "import test from 'node:test'; test('smoke', () => {});\n");
    const result = spawnSync(process.execPath, [
      '--experimental-test-coverage', '--test-coverage-include-all', '--test-coverage-include=unloaded.mjs',
      '--test-coverage-lines=80', '--test-coverage-functions=80', '--test-coverage-branches=80', '--test', 'smoke.test.mjs',
    ], { cwd: directory, encoding: 'utf8', timeout: 30000, env: Object.fromEntries(['PATH', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR'].filter(name => process.env[name] !== undefined).map(name => [name, process.env[name]])) });
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stdout + result.stderr, /unloaded\.mjs\s+\|\s+0\.00/);
    assert.match(result.stderr + result.stdout, /coverage|threshold/i);
  } finally { rmSync(directory, { recursive: true }); }
});
