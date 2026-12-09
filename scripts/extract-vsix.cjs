const assert = require('node:assert/strict');
const { createWriteStream } = require('node:fs');
const { mkdir } = require('node:fs/promises');
const { dirname, isAbsolute, relative, resolve, sep } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { openPromise } = require('yauzl');

async function extractVsix(archive, destination) {
  const zip = await openPromise(archive);
  try {
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.startsWith('extension/') || entry.fileName.endsWith('/')) continue;
      const file = resolve(destination, entry.fileName.slice('extension/'.length));
      const inside = relative(destination, file);
      assert.ok(inside && !isAbsolute(inside) && inside !== '..' && !inside.startsWith(`..${sep}`),
        `Invalid VSIX entry ${entry.fileName}`);
      await mkdir(dirname(file), { recursive: true });
      await pipeline(await zip.openReadStreamPromise(entry), createWriteStream(file, { flags: 'wx' }));
    }
  } finally {
    zip.close();
  }
}

module.exports = { extractVsix };
