const { rmSync } = require('node:fs');
const { join } = require('node:path');

for (const directory of ['extension', 'runtime', 'shared']) {
  rmSync(join(__dirname, '..', 'dist', directory), { recursive: true, force: true });
}
