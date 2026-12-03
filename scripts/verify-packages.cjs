const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFile } = require('node:fs/promises');
const { join, resolve } = require('node:path');
const { buffer } = require('node:stream/consumers');
const { openPromise } = require('yauzl');
const { name, version } = require('../package.json');

const root = resolve(__dirname, '..');
const dist = join(root, 'dist');
const vendorLicense = 'dist/runtime/vendor/smol-toml/LICENSE';
const notices = 'THIRD-PARTY-NOTICES.md';

async function verifyVsix(expected) {
  const zip = await openPromise(join(dist, 'agentdeck.vsix'));
  const pending = new Map([
    ['extension/LICENSE.txt', expected.license],
    [`extension/${notices}`, expected.notices],
    [`extension/${vendorLicense}`, expected.vendor],
  ]);
  const seen = new Set();
  try {
    for await (const entry of zip.eachEntry()) {
      if (!pending.has(entry.fileName)) continue;
      assert(!seen.has(entry.fileName), `Duplicate VSIX entry ${entry.fileName}`);
      seen.add(entry.fileName);
      const expectedBytes = pending.get(entry.fileName);
      assert.equal(entry.uncompressedSize, expectedBytes.length, `Unexpected VSIX entry size for ${entry.fileName}`);
      const actual = await buffer(await zip.openReadStreamPromise(entry));
      assert(actual.equals(expectedBytes), `Incorrect VSIX contents for ${entry.fileName}`);
    }
    for (const path of pending.keys()) assert(seen.has(path), `Missing VSIX file ${path}`);
  } finally {
    zip.close();
  }
}

function verifyRuntime(expected) {
  const archive = join(dist, `${name}-${version}.tgz`);
  for (const [file, bytes] of [
    ['LICENSE', expected.license], [notices, expected.notices], [vendorLicense, expected.vendor],
  ]) {
    const actual = execFileSync('tar', ['-xOf', archive, `package/${file}`], { windowsHide: true });
    assert(actual.equals(bytes), `Incorrect runtime package contents for ${file}`);
  }
}

async function main() {
  const [license, thirdParty, vendor] = await Promise.all([
    readFile(join(root, 'LICENSE')),
    readFile(join(root, notices)),
    readFile(join(root, vendorLicense)),
  ]);
  const expected = { license, notices: thirdParty, vendor };
  await verifyVsix(expected);
  verifyRuntime(expected);
  console.log('Verified license and third-party notices in the VSIX and runtime package.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
