const assert = require('node:assert/strict');
const { copyFileSync, cpSync, existsSync, mkdirSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');

const parser = require.resolve('smol-toml');
// The package exports its parser, but does not export its package.json subpath.
const vendor = resolve(__dirname, '..', 'dist', 'runtime', 'vendor', 'smol-toml');
const vendorIndex = join(vendor, 'index.js');
let packageRoot = dirname(parser);
while (!existsSync(join(packageRoot, 'package.json'))) {
  const parent = dirname(packageRoot);
  if (parent === packageRoot) throw new Error('Could not locate the smol-toml package manifest.');
  packageRoot = parent;
}
assert.equal(require(join(packageRoot, 'package.json')).name, 'smol-toml');
mkdirSync(vendor, { recursive: true });
copyFileSync(parser, vendorIndex);
copyFileSync(join(packageRoot, 'LICENSE'), join(vendor, 'LICENSE'));
assert.equal(require(vendorIndex).parse('a = 1').a, 1);

const jsonParser = dirname(require.resolve('jsonc-parser'));
const jsonVendor = join(dirname(vendor), 'jsonc-parser');
mkdirSync(jsonVendor, { recursive: true });
copyFileSync(join(jsonParser, 'main.js'), join(jsonVendor, 'main.js'));
cpSync(join(jsonParser, 'impl'), join(jsonVendor, 'impl'), { recursive: true });
copyFileSync(resolve(jsonParser, '..', '..', 'LICENSE.md'), join(jsonVendor, 'LICENSE'));
assert.equal(require(join(jsonVendor, 'main.js')).parse('{"a":1}').a, 1);

const relayNative = resolve(__dirname, '..', 'dist', 'runtime', 'relay', 'native');
mkdirSync(relayNative, { recursive: true });
for (const name of ['windows-job-supervisor.cs', 'LICENSE']) {
  copyFileSync(resolve(__dirname, '..', 'src', 'runtime', 'relay', 'native', name), join(relayNative, name));
}
