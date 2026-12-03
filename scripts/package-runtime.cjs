const { execFileSync } = require('node:child_process');
const { copyFileSync, cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { name, version, description, license, repository, engines, bin } = require('../package.json');

const npm = process.env.npm_execpath;
if (!npm) {
  console.error('Run npm run package:runtime to build the runtime archive.');
  process.exit(1);
}
const root = resolve(__dirname, '..');
const stage = mkdtempSync(join(tmpdir(), 'agentdeck-package-'));
try {
  for (const directory of ['dist/runtime', 'dist/shared']) {
    cpSync(join(root, directory), join(stage, directory), { recursive: true,
      filter: path => !path.endsWith('.js.map') });
  }
  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md', 'README.md', 'docs/HOOK-MIGRATION.md', 'docs/SOURCE-BASELINE.md']) {
    const destination = join(stage, file);
    mkdirSync(dirname(destination), { recursive: true });
    copyFileSync(join(root, file), destination);
  }
  writeFileSync(join(stage, 'package.json'), JSON.stringify({
    name, version, description, license, repository, engines: { node: engines.node }, bin,
  }, null, 2) + '\n');
  execFileSync(process.execPath, [npm, 'pack', '--ignore-scripts', '--pack-destination', join(root, 'dist')], {
    cwd: stage, stdio: 'inherit', windowsHide: true,
  });
} finally {
  rmSync(stage, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 });
}
