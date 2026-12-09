const { rmSync } = require('node:fs');
const { join } = require('node:path');

for (const directory of ['extension', 'runtime', 'shared']) {
  rmSync(join(__dirname, '..', 'dist', directory), { recursive: true, force: true });
}

rmSync(join(__dirname, '..', 'media', 'modules'), { recursive: true, force: true });
rmSync(join(__dirname, '..', 'media', 'analytics', 'analytics.js'), { force: true });
