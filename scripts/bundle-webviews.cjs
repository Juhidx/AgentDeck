const assert = require('node:assert/strict');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');

const root = resolve(__dirname, '..');
const targets = [
  { entry: 'src/webview/dashboard.ts', output: 'media/modules/dashboard.js' },
  { entry: 'src/webview/analytics/analytics.ts', output: 'media/analytics/analytics.js' },
];

for (const { entry, output } of targets) {
  const { metafile } = buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: output,
    bundle: true,
    minify: true,
    keepNames: true,
    metafile: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    tsconfig: 'tsconfig.webview.json',
  });
  if (entry === 'src/webview/dashboard.ts') {
    assert.ok(Object.keys(metafile.inputs).every(path => !path.startsWith('src/webview/analytics/')),
      'The dashboard bundle must not include Usage Analytics modules.');
  }
}
