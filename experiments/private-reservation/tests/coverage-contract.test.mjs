import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkMinimumCoverage, reportCoverage } from '../../../scripts/dev/check-reservation-coverage.mjs';
import { mkdtempSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('coverage gate checks all four metric thresholds', () => {
  const complete = { lines: { pct: 80 }, statements: { pct: 80 }, branches: { pct: 80 }, functions: { pct: 80 } };
  assert.doesNotThrow(() => checkMinimumCoverage(complete));
  for (const metric of Object.keys(complete)) assert.throws(() => checkMinimumCoverage({ ...complete, [metric]: { pct: 79.99 } }), /COVERAGE_BELOW_MINIMUM/);
  assert.throws(() => checkMinimumCoverage({ ...complete, lines: { pct: 0 } }), /COVERAGE_BELOW_MINIMUM/);
});

test('the real merged report retains an eligible unloaded module at zero', async () => {
  const directory = mkdtempSync(join(process.cwd(), '.coverage-fixture-'));
  const raw = join(directory, 'v8');
  const output = join(directory, 'reports');
  try {
    writeFileSync(join(directory, 'loaded.mjs'), 'export function loaded() { return 1; }\nloaded();\n');
    writeFileSync(join(directory, 'unloaded.mjs'), 'export function unloaded() {\n  return 2;\n}\n');
    const child = spawnSync(process.execPath, [join(directory, 'loaded.mjs')], {
      env: { ...process.env, NODE_V8_COVERAGE: raw }, encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const summary = await reportCoverage({ raw, output, include: ['**/*.mjs'], src: [directory] });
    const files = JSON.parse(readFileSync(join(output, 'coverage-final.json'), 'utf8'));
    const missing = files[join(directory, 'unloaded.mjs')];
    assert.ok(missing, 'unloaded eligible source must be in the final inventory');
    assert.ok(Object.values(missing.s).every(count => count === 0));
    assert.throws(() => checkMinimumCoverage(summary), /COVERAGE_BELOW_MINIMUM/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});
