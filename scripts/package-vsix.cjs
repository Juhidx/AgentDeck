const { cp, mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { createVSIX } = require('@vscode/vsce');
const { build } = require('esbuild');
const { cleanupOptions } = require('../test/helpers/fixture.cjs');
const manifest = require('../package.json');

const root = resolve(__dirname, '..');
const analyticsWorker = 'dist/runtime/analytics/worker.js';
const entryPoints = [
  { input: analyticsWorker, output: analyticsWorker },
  { input: manifest.main, output: manifest.main },
  { input: manifest.bin.agentdeck, output: manifest.bin.agentdeck },
  // Bundle deferred hook chunks independently so hook-dispatch.js keeps them external on fast beats.
  { input: 'dist/runtime/alerts/router.js', output: 'dist/runtime/alerts/router.js' },
  { input: 'dist/runtime/alerts/desktop.js', output: 'dist/runtime/alerts/desktop.js' },
  { input: 'dist/runtime/sources/antigravity-transcripts.js', output: 'dist/runtime/sources/antigravity-transcripts.js' },
];
const assets = [
  '.vscodeignore', 'LICENSE', 'THIRD-PARTY-NOTICES.md', 'README.md',
  'docs/HOOK-MIGRATION.md', 'docs/SOURCE-BASELINE.md',
  'media/agentdeck.svg', 'media/agentdeck-icon.png', 'media/dashboard.css', 'media/modules/dashboard.js',
  'media/analytics/analytics.js', 'media/analytics/analytics.css',
  'dist/runtime/launcher.js', 'dist/runtime/hook-dispatch.js', 'dist/runtime/companion-dispatch.js',
  'dist/runtime/relay/native',
  'dist/runtime/vendor/smol-toml/LICENSE', 'dist/runtime/vendor/jsonc-parser/LICENSE',
];

async function main() {
  const stage = await mkdtemp(join(tmpdir(), 'AgentDeck VSIX package '));
  try {
    for (const relativePath of assets) {
      const target = join(stage, relativePath);
      await mkdir(dirname(target), { recursive: true });
      await cp(join(root, relativePath), target, { recursive: true });
    }

    // Keep consumer bundles one level below dist so runtime paths resolve
    // consistently in the extension and after the companion is installed.
    await Promise.all(entryPoints.map(({ input, output }) => build({
      absWorkingDir: root,
      entryPoints: [input],
      outfile: join(stage, output),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node20',
      minify: true,
      keepNames: true,
      external: ['vscode'],
    })));

    const { scripts: _scripts, devDependencies: _devDependencies, overrides: _overrides, ...extensionManifest } = manifest;
    await writeFile(join(stage, 'package.json'), JSON.stringify(extensionManifest, null, 2) + '\n', { flag: 'wx' });
    await createVSIX({ cwd: stage, packagePath: join(root, 'dist', 'agentdeck.vsix'), dependencies: false });
  } finally {
    await rm(stage, cleanupOptions);
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
