'use strict';

const { spawnSync } = require('node:child_process');
const { mkdtempSync, readdirSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { cleanupOptions, fixtureEnvironment } = require('../test/helpers/fixture.cjs');

const root = resolve(__dirname, '..');
const nativeDir = join(root, 'test', 'native');
const requested = process.argv.slice(2);
const suites = requested.length
  ? requested.map(file => resolve(file))
  : readdirSync(nativeDir).filter(name => name.endsWith('.test.cjs')).sort().map(name => join(nativeDir, name));

const home = mkdtempSync(join(tmpdir(), 'AgentDeck native test runner '));
try {
  const result = spawnSync(process.execPath, ['--test', ...suites], {
    cwd: root,
    env: fixtureEnvironment(home),
    stdio: 'inherit',
  });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(home, cleanupOptions);
}
