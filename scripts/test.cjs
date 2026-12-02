const { spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');

const requested = process.argv.slice(2);
const selectedSuites = requested.some(argument => argument.endsWith('.test.cjs'));
const defaultSuites = selectedSuites ? [] :
  readdirSync(join(__dirname, '..', 'test'), { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.cjs'))
    .map(entry => join('test', entry.name))
    .sort();

if (!selectedSuites && !defaultSuites.length) throw new Error('No Node test suites found.');
const result = spawnSync(process.execPath, ['--test', ...requested, ...defaultSuites], { stdio: 'inherit' });
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
