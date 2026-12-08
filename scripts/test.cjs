const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { cleanupOptions, fixtureEnvironment } = require('../test/helpers/fixture.cjs');

const requested = process.argv.slice(2);
const windowsActionsRunner = process.platform === 'win32' && process.env.GITHUB_ACTIONS === 'true';
const benchmarkOnHostedPosix = requested.length === 0 && process.env.GITHUB_ACTIONS === 'true' &&
  (process.platform === 'darwin' || process.platform === 'linux') && process.versions.node.startsWith('22.');
const explicitConcurrency = requested.some(argument => argument === '--test-concurrency' || argument.startsWith('--test-concurrency='));
// Limit overlapping PowerShell and hook subprocesses on hosted Windows runners.
const concurrency = windowsActionsRunner && !explicitConcurrency ? ['--test-concurrency=2'] : [];
const testDirectory = resolve(__dirname, '..', 'test');
const selectedSuites = requested.some(argument => argument.endsWith('.test.cjs'));
const defaultSuites = selectedSuites ? [] :
  readdirSync(testDirectory, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.cjs'))
    .map(entry => join(testDirectory, entry.name))
    .sort();

if (!selectedSuites && !defaultSuites.length) throw new Error('No Node test suites found.');
const root = mkdtempSync(join(tmpdir(), 'AgentDeck test runner '));
try {
  const result = spawnSync(process.execPath, ['--test', ...concurrency, ...requested, ...defaultSuites],
    { stdio: 'inherit', env: fixtureEnvironment(root) });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  // Measure on the same host after the parallel tests and their fixtures exit.
  if (process.exitCode === 0 && benchmarkOnHostedPosix) {
    const benchmark = spawnSync(process.execPath, [join(__dirname, 'benchmark-hooks.cjs')],
      { stdio: 'inherit', env: fixtureEnvironment(root), timeout: 120_000 });
    if (benchmark.error) throw benchmark.error;
    process.exitCode = benchmark.status ?? 1;
  }
} finally {
  rmSync(root, cleanupOptions);
}
