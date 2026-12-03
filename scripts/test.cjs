const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { cleanupOptions, fixtureEnvironment } = require('../test/helpers/fixture.cjs');

const requested = process.argv.slice(2);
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
  const result = spawnSync(process.execPath, ['--test', ...requested, ...defaultSuites],
    { stdio: 'inherit', env: fixtureEnvironment(root) });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(root, cleanupOptions);
}
