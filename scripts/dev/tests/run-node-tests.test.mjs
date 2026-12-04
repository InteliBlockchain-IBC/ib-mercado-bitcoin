import test from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { discoverTests } from '../run-node-tests.mjs';

const runner = fileURLToPath(new URL('../run-node-tests.mjs', import.meta.url));
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'portable runner with spaces '));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(args, cwd) {
  return spawnSync(process.execPath, [runner, ...args], {
    cwd, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  });
}

test('discovers only immediate regular .test.mjs files in stable absolute order', t => {
  const root = temporary(t);
  writeFileSync(join(root, 'z.test.mjs'), '');
  writeFileSync(join(root, 'a.test.mjs'), '');
  writeFileSync(join(root, 'helper.mjs'), '');
  mkdirSync(join(root, 'directory.test.mjs'));
  writeFileSync(join(root, 'directory.test.mjs', 'nested.test.mjs'), '');
  assert.deepEqual(discoverTests(root), [join(root, 'a.test.mjs'), join(root, 'z.test.mjs')]);
});

test('executes CRLF tests and file IO in paths with spaces despite inherited test context', t => {
  const root = temporary(t);
  const tests = join(root, 'test cases & fixtures');
  mkdirSync(tests);
  writeFileSync(join(tests, 'input data.json'), '{\r\n  "value": "portable"\r\n}\r\n');
  const source = [
    "import test from 'node:test';",
    "import assert from 'node:assert/strict';",
    "import { readFileSync, writeFileSync } from 'node:fs';",
    "test('portable CRLF fixture executed', () => {",
    "  const input = JSON.parse(readFileSync(new URL('./input data.json', import.meta.url), 'utf8'));",
    "  assert.equal(input.value, 'portable');",
    "  assert.equal(process.env.PORTABLE_FIXTURE_VALUE, 'preserved');",
    "  writeFileSync(new URL('./output data.json', import.meta.url), JSON.stringify(input));",
    '});',
    '',
  ].join('\r\n');
  writeFileSync(join(tests, 'file with spaces.test.mjs'), source);
  const copiedRunner = join(root, 'runner with spaces.mjs');
  copyFileSync(runner, copiedRunner);
  writeFileSync(copiedRunner, readFileSync(copiedRunner, 'utf8').replace(/\r?\n/g, '\r\n'));
  const result = spawnSync(process.execPath, [copiedRunner, 'test cases & fixtures'], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 10_000,
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8', PORTABLE_FIXTURE_VALUE: 'preserved' },
  });
  assert.equal(result.error, undefined);
  assert.equal(result.status, 0, result.stderr + result.stdout);
  assert.match(result.stdout, /portable CRLF fixture executed/);
  assert.deepEqual(JSON.parse(readFileSync(join(tests, 'output data.json'), 'utf8')), { value: 'portable' });
});

test('propagates an actual failing child test as nonzero even inside a parent test', t => {
  const root = temporary(t);
  writeFileSync(join(root, 'failure.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('intentional child failure', () => assert.fail('synthetic failure'));\n");
  const result = run([root], root);
  assert.equal(result.error, undefined);
  assert.equal(result.status, 1, result.stderr + result.stdout);
  assert.match(result.stdout + result.stderr, /synthetic failure/);
});

test('rejects an empty test directory rather than reporting a green zero-test run', t => {
  const root = temporary(t);
  const result = run([root], root);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /NO_TEST_FILES/);
});

test('rejects missing directories and invalid arguments before starting Node tests', t => {
  const root = temporary(t);
  assert.throws(() => discoverTests(join(root, 'missing')), /ENOENT/);
  for (const args of [[], [root, 'extra'], [''], [join(root, 'missing')]]) {
    const result = run(args, root);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /USAGE|ENOENT/);
  }
});
