import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const MINIMUM = 80;
const METRICS = ['lines', 'statements', 'branches', 'functions'];
export function checkMinimumCoverage(summary) {
  for (const metric of METRICS) {
    const value = summary?.[metric]?.pct;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < MINIMUM) {
      throw new Error(`COVERAGE_BELOW_MINIMUM: ${metric}=${value}; required=${MINIMUM}`);
    }
  }
}

const typescript = [
  'src/lib/domain/reservation-*.ts', 'src/lib/domain/ledger.ts',
  'src/lib/server/reservation-*.ts', 'src/lib/server/proof-worker.ts', 'src/lib/server/snapshot-proof.ts',
  'src/lib/client/reservation-proof-view.ts', 'src/hooks/use-reservation-proof.ts',
  'src/lib/domain/state-revision.ts', 'src/lib/server/session-context.ts', 'src/lib/client/bridge-state-order.ts',
  'src/hooks/use-bridge-state.ts', 'src/hooks/use-live-updates.ts', 'src/hooks/use-privy-flow.ts', 'src/hooks/use-login-flow.ts',
  'src/components/security/reservation-proof-panel.tsx', 'src/components/activity/activity-history.tsx',
  'src/components/activity/transaction-detail.tsx', 'src/components/activity/transaction-list.tsx',
  'src/components/views/overview-view.tsx', 'src/components/views/transfers-view.tsx',
  'src/app/page.tsx', 'src/app/api/**/route.ts', 'src/lib/wallet/*wallet-provider.ts',
  'experiments/private-ledger-snapshot/lib/files.ts', 'experiments/private-ledger-snapshot/lib/read-files.ts',
];
const javascript = [
  'experiments/private-reservation/lib/*.mjs', 'experiments/private-reservation/scripts/*.mjs',
  'experiments/private-ledger-snapshot/lib/runtime.mjs', 'experiments/private-ledger-snapshot/lib/verification-error.mjs',
  'experiments/private-ledger-snapshot/lib/demo.mjs',
  'scripts/security/reservation-key.mjs',
];

function run(args) {
  const result = spawnSync(process.execPath, args, { stdio: 'inherit', timeout: 600000 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`COVERAGE_TEST_FAILED: exit ${result.status}`);
}

export async function reportCoverage({ raw, output, include, src, typescriptPath }) {
  const { Report } = createRequire(import.meta.url)('c8');
  const report = new Report({ tempDirectory: raw, reportsDirectory: output,
    reporter: ['json', 'json-summary', 'text-summary'], include, extension: ['.mjs'], all: true, src });
  const map = await report.getCoverageMapFromAllCoverageFiles();
  if (typescriptPath) map.merge(JSON.parse(readFileSync(typescriptPath, 'utf8')));
  await report.run();
  return map.getCoverageSummary().data;
}

async function main() {
  const require = createRequire(import.meta.url);
  const output = mkdtempSync(join(tmpdir(), 'mb-reservation-coverage-'));
  const tsOutput = join(output, 'typescript');
  const nativeOutput = join(output, 'native');
  const raw = join(output, 'v8');
  run([fileURLToPath(new URL('../../node_modules/vitest/vitest.mjs', import.meta.url)), 'run',
    '--coverage', '--coverage.reporter=json', '--coverage.reporter=text-summary',
    `--coverage.reportsDirectory=${tsOutput}`, ...typescript.map(path => `--coverage.include=${path}`)]);
  const tests = readdirSync('experiments/private-reservation/tests').filter(name => name.endsWith('.test.mjs')).sort();
  run([require.resolve('c8/bin/c8.js'), '--all', '--extension=.mjs', '--reporter=json',
    `--reports-dir=${nativeOutput}`, `--temp-directory=${raw}`, ...javascript.map(path => `--include=${path}`),
    process.execPath, '--test', '--test-concurrency=1', ...tests.map(name => `experiments/private-reservation/tests/${name}`)]);
  const summary = await reportCoverage({ raw, output: join(output, 'combined'), include: javascript,
    src: [process.cwd()], typescriptPath: join(tsOutput, 'coverage-final.json') });
  console.log(`Coverage reports: ${output}`);
  checkMinimumCoverage(summary);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
