const { copyFileSync, mkdirSync } = require('node:fs');
const { dirname, join } = require('node:path');

const parser = require.resolve('smol-toml');
const vendor = join(__dirname, '..', 'dist', 'runtime', 'vendor', 'smol-toml');
mkdirSync(vendor, { recursive: true });
copyFileSync(parser, join(vendor, 'index.js'));
copyFileSync(join(dirname(parser), '..', 'LICENSE'), join(vendor, 'LICENSE'));
