const { existsSync } = require('node:fs');
const { resolve } = require('node:path');
const { buildSync } = require('esbuild');

const root = resolve(__dirname, '..');
const targets = [
  { entry: 'src/webview/dashboard.ts', output: 'media/modules/dashboard.js' },
  { entry: 'src/webview/analytics/analytics.ts', output: 'media/analytics/analytics.js', optional: true },
];

for (const { entry, output, optional } of targets) {
  if (optional && !existsSync(resolve(root, entry))) continue;
  buildSync({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile: output,
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    tsconfig: 'tsconfig.webview.json',
  });
}
