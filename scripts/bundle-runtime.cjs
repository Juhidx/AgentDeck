const assert = require('node:assert/strict');
const { copyFileSync, existsSync, mkdirSync, rmSync } = require('node:fs');
const { dirname, join, resolve } = require('node:path');
const { buildSync } = require('esbuild');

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

const jsonParserRoot = dirname(require.resolve('jsonc-parser/package.json'));
const jsonVendor = join(dirname(vendor), 'jsonc-parser');
const jsonVendorMain = join(jsonVendor, 'main.js');
mkdirSync(jsonVendor, { recursive: true });
rmSync(join(jsonVendor, 'impl'), { recursive: true, force: true });
// Bundle the static ESM entry into one self-contained CJS module so downstream
// VSIX esbuild bundling never leaves UMD relative ./impl/* requires unresolved.
buildSync({
  entryPoints: [join(jsonParserRoot, 'lib', 'esm', 'main.js')],
  outfile: jsonVendorMain,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
});
copyFileSync(join(jsonParserRoot, 'LICENSE.md'), join(jsonVendor, 'LICENSE'));
const jsonc = require(jsonVendorMain);
assert.equal(jsonc.parse('{"a":1}').a, 1);
assert.equal(jsonc.applyEdits('{}', jsonc.modify('{}', ['a'], 1, {})), '{"a": 1}');

const relayNative = resolve(__dirname, '..', 'dist', 'runtime', 'relay', 'native');
mkdirSync(relayNative, { recursive: true });
for (const name of ['windows-job-supervisor.cs', 'LICENSE']) {
  copyFileSync(resolve(__dirname, '..', 'src', 'runtime', 'relay', 'native', name), join(relayNative, name));
}

// Keep optional parsing and alert delivery on demand. The rest of the hook
// dispatcher loads from one file instead of opening a module per subprocess.
const runtimeDirectory = resolve(__dirname, '..', 'dist', 'runtime');
// The installed launcher lives outside the runtime release and must answer
// hooks even when none of the release files are available.
const { metafile: launcherBundle } = buildSync({
  absWorkingDir: resolve(__dirname, '..'),
  entryPoints: ['src/runtime/launcher.ts'],
  outfile: join(runtimeDirectory, 'launcher.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  metafile: true,
});
assert.deepEqual(Object.keys(launcherBundle.inputs).sort(), ['src/runtime/hooks/responses.ts', 'src/runtime/launcher.ts']);
const deferredModules = [
  './alerts/router.js', './alerts/desktop.js', './sources/antigravity-transcripts.js',
];
const forbiddenBundleSubstrings = ['smol-toml', 'jsonc-parser', 'hooks/legacy', 'hooks/adapter', 'command-line'];
const { metafile } = buildSync({
  absWorkingDir: runtimeDirectory,
  entryPoints: ['hooks/dispatch.js'],
  outfile: 'hook-dispatch.js',
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: true,
  keepNames: true,
  metafile: true,
  external: deferredModules,
});
const imports = metafile.outputs['hook-dispatch.js'].imports;
const bundledInputs = Object.keys(metafile.inputs);
for (const path of deferredModules) {
  assert.ok(imports.some(entry => entry.external && entry.path === path), `Hook dispatcher bundled deferred module ${path}`);
}
for (const forbidden of forbiddenBundleSubstrings) {
  assert.ok(
    !bundledInputs.some(input => input.includes(forbidden)) && !imports.some(entry => entry.path.includes(forbidden)),
    `Hook dispatcher must not pull config-migration module matching "${forbidden}"`,
  );
}

// Keep long-lived background watchers and alert/statusline helpers off the full CLI bundle.
const companionForbiddenSubstrings = [
  'smol-toml', 'jsonc-parser', 'runtime/analytics/', 'runtime/relay/', 'hooks/legacy', 'hooks/adapter',
];
const { metafile: companionBundle } = buildSync({
  absWorkingDir: resolve(__dirname, '..'),
  entryPoints: ['src/runtime/companion-dispatch.ts'],
  outfile: join(runtimeDirectory, 'companion-dispatch.js'),
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'cjs',
  minify: true,
  keepNames: true,
  metafile: true,
});
const companionInputs = Object.keys(companionBundle.inputs);
const companionImports = Object.values(companionBundle.outputs)[0].imports;
for (const forbidden of companionForbiddenSubstrings) {
  assert.ok(
    !companionInputs.some(input => input.includes(forbidden)) && !companionImports.some(entry => entry.path.includes(forbidden)),
    `Companion dispatcher must not pull heavy module matching "${forbidden}"`,
  );
}
