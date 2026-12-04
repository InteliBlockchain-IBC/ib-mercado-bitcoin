import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Match only explicit, immediate test files; do not depend on shell glob rules. */
export function discoverTests(directory) {
  const files = readdirSync(directory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => resolve(directory, entry.name))
    .sort();
  if (files.length === 0) throw new Error(`NO_TEST_FILES: ${directory}`);
  return files;
}

function main(args) {
  if (args.length !== 1 || !args[0]) throw new Error('USAGE: run-node-tests DIRECTORY');
  const files = discoverTests(args[0]);
  // A runner launched by node:test must start a new harness, not silently skip it.
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ['--test', '--test-concurrency=1', ...files], {
    stdio: 'inherit', windowsHide: true, shell: false,
    env,
  });
  if (result.error) throw result.error;
  if (result.signal || result.status === null) throw new Error(`TEST_RUNNER_INTERRUPTED: ${result.signal}`);
  return result.status;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'TEST_RUNNER_FAILED');
    process.exitCode = 1;
  }
}
