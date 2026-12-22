const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, readFile, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join, resolve } = require('node:path');
const { buffer } = require('node:stream/consumers');
const { openPromise } = require('yauzl');
const { cleanupOptions, fixtureEnvironment } = require('../test/helpers/fixture.cjs');
const { name, version, bin, main: extensionMain } = require('../package.json');

const root = resolve(__dirname, '..');
const dist = join(root, 'dist');
const vendorLicense = 'dist/runtime/vendor/smol-toml/LICENSE';
const jsonParserLicense = 'dist/runtime/vendor/jsonc-parser/LICENSE';
const supervisorSource = 'dist/runtime/relay/native/windows-job-supervisor.cs';
const supervisorLicense = 'dist/runtime/relay/native/LICENSE';
const notices = 'THIRD-PARTY-NOTICES.md';
const analyticsWorker = 'dist/runtime/analytics/worker.js';
const packageDocs = ['docs/HOOK-MIGRATION.md', 'docs/SOURCE-BASELINE.md', notices];
const bundledRuntimeFiles = [bin.agentdeck.slice(2), analyticsWorker, 'dist/runtime/launcher.js',
  'dist/runtime/hook-dispatch.js', 'dist/runtime/companion-dispatch.js',
  vendorLicense, jsonParserLicense, supervisorSource, supervisorLicense];
const deferredHookChunks = [
  'dist/runtime/alerts/router.js',
  'dist/runtime/alerts/desktop.js',
  'dist/runtime/sources/antigravity-transcripts.js',
];
const standaloneParsers = ['dist/runtime/vendor/smol-toml/index.js', 'dist/runtime/vendor/jsonc-parser/main.js'];
const mediaFiles = ['media/agentdeck.svg', 'media/agentdeck-icon.png', 'media/dashboard.css', 'media/modules/dashboard.js',
  'media/analytics/analytics.js', 'media/analytics/analytics.css'];

function isRuntimeScript(path) {
  return /^dist\/(?:runtime|shared)\/(?:[\w-]+\/)*[\w-]+\.js$/.test(path);
}

async function verifyVsix(expected) {
  const zip = await openPromise(join(dist, 'agentdeck.vsix'));
  const pending = new Map([
    ['extension/LICENSE.txt', expected.license],
    [`extension/${notices}`, expected.notices],
    [`extension/${vendorLicense}`, expected.vendor],
    [`extension/${jsonParserLicense}`, expected.jsonParser],
    [`extension/${supervisorSource}`, expected.supervisorSource],
    [`extension/${supervisorLicense}`, expected.supervisorLicense],
    ['extension/dist/runtime/hook-dispatch.js', expected.hookDispatch],
    ['extension/dist/runtime/companion-dispatch.js', expected.companionDispatch],
  ]);
  const seen = new Set();
  const allowed = new Set(['package.json', 'readme.md', 'LICENSE.txt', extensionMain.slice(2),
    ...packageDocs, ...bundledRuntimeFiles, ...deferredHookChunks, ...mediaFiles]);
  let vsixCliBytes;
  let vsixManifestBytes;
  let workerBytes;
  try {
    for await (const entry of zip.eachEntry()) {
      assert(!seen.has(entry.fileName), `Duplicate VSIX entry ${entry.fileName}`);
      seen.add(entry.fileName);
      if (entry.fileName.startsWith('extension/')) {
        const path = entry.fileName.slice('extension/'.length);
        assert(allowed.has(path), `Unexpected VSIX file ${entry.fileName}`);
        if (path.endsWith('.png')) {
          assert.equal(path, 'media/agentdeck-icon.png', `Unexpected raster PNG asset in VSIX: ${path}`);
        }
      } else {
        assert(['[Content_Types].xml', 'extension.vsixmanifest'].includes(entry.fileName),
          `Unexpected VSIX entry ${entry.fileName}`);
      }
      if (entry.fileName === 'extension/package.json') {
        vsixManifestBytes = await buffer(await zip.openReadStreamPromise(entry));
        const manifest = JSON.parse(vsixManifestBytes);
        assert.equal(manifest.name, name);
        assert.equal(manifest.version, version);
        assert.equal(manifest.main, extensionMain);
        assert.deepEqual(manifest.bin, bin);
      }
      if (entry.fileName === `extension/${bin.agentdeck.slice(2)}`) {
        vsixCliBytes = await buffer(await zip.openReadStreamPromise(entry));
      }
      if (entry.fileName === `extension/${analyticsWorker}`) {
        workerBytes = await buffer(await zip.openReadStreamPromise(entry));
      }
      if (!pending.has(entry.fileName)) continue;
      const expectedBytes = pending.get(entry.fileName);
      assert.equal(entry.uncompressedSize, expectedBytes.length, `Unexpected VSIX entry size for ${entry.fileName}`);
      const actual = await buffer(await zip.openReadStreamPromise(entry));
      assert(actual.equals(expectedBytes), `Incorrect VSIX contents for ${entry.fileName}`);
    }
    for (const path of allowed) {
      assert(seen.has(`extension/${path}`), `Missing VSIX file ${path}`);
    }
  } finally {
    zip.close();
  }
  await verifyVsixCli(vsixManifestBytes, vsixCliBytes, workerBytes);
  await verifyVsixAnalyticsWorker(workerBytes);
}

async function verifyVsixAnalyticsWorker(bytes) {
  const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client');
  const scratch = await mkdtemp(join(tmpdir(), 'agentdeck-vsix-worker-'));
  try {
    const worker = join(scratch, 'worker.js');
    const handle = 'a'.repeat(64);
    const timestamp = '2026-12-09T08:15:00Z';
    const usage = JSON.stringify({ type: 'event_msg', timestamp, payload: {
      type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
    } }) + '\n';
    const patch = JSON.stringify({ type: 'response_item', timestamp, payload: {
      type: 'custom_tool_call', name: 'apply_patch', call_id: 'packaged-fixture', input: 'private fixture content',
    } }) + '\n';
    const content = usage + patch;
    await writeFile(worker, bytes);
    await writeFile(join(scratch, 'fixture.jsonl'), content);
    const result = await new AnalyticsWorkerClient(worker).scan({
      root: scratch, files: [{ relativePath: 'fixture.jsonl', handle }], previous: {}, codex: { previous: {} },
    });
    assert.equal(result.bytesRead, Buffer.byteLength(content));
    assert.equal(result.files[handle].cursor.byteOffset, Buffer.byteLength(content));
    assert.deepEqual(result.files[handle].codex.records, [
      { kind: 'usage', observedAt: '2026-12-09T08:15:00.000Z', inputTokens: 10, freshInputTokens: 6,
        cacheReadTokens: 4, outputTokens: 2, reasoningTokens: 0 },
      { kind: 'patch', observedAt: '2026-12-09T08:15:00.000Z' },
    ]);
  } finally {
    await rm(scratch, cleanupOptions);
  }
}

async function verifyVsixCli(manifestBytes, cliBytes, workerBytes) {
  const scratch = await mkdtemp(join(tmpdir(), 'agentdeck-vsix-cli-'));
  try {
    const extRoot = join(scratch, 'extension');
    const cliFile = join(extRoot, bin.agentdeck.slice(2));
    const env = fixtureEnvironment(scratch);
    const agentDeckHome = env.AGENTDECK_HOME;
    const claudeDir = env.CLAUDE_CONFIG_DIR;
    const worker = join(extRoot, analyticsWorker);
    await mkdir(dirname(worker), { recursive: true });
    await mkdir(claudeDir, { recursive: true });
    await writeFile(join(extRoot, 'package.json'), manifestBytes);
    await writeFile(cliFile, cliBytes);
    await writeFile(worker, workerBytes);
    const claudeConfig = join(claudeDir, '.claude.json');
    await writeFile(claudeConfig, JSON.stringify({
      mcpServers: {
        codex: { command: process.execPath, args: [join(agentDeckHome, 'launcher.cjs'), 'mcp', 'codex'] },
        keep: { command: 'custom-server' },
      },
    }, null, 2) + '\n');
    const options = { cwd: scratch, encoding: 'utf8', windowsHide: true, env };
    const stdout = execFileSync(process.execPath, [cliFile, 'mcp', 'remove', 'claude'], options);
    const result = JSON.parse(stdout);
    assert.deepEqual(result.changes, [{ name: 'codex', action: 'remove' }]);
    const updated = JSON.parse(await readFile(claudeConfig, 'utf8'));
    assert.equal(updated.mcpServers.codex, undefined);
    assert.deepEqual(updated.mcpServers.keep, { command: 'custom-server' });

    const sessions = join(env.CODEX_HOME, 'sessions', '2026', '12', '09');
    await mkdir(sessions, { recursive: true });
    await writeFile(join(sessions, 'rollout-2026-12-09T08-00-00-package-fixture.jsonl'), JSON.stringify({
      type: 'event_msg', timestamp: '2026-12-09T08:15:00Z', payload: {
        type: 'token_count', info: { last_token_usage: { input_tokens: 10, cached_input_tokens: 4, output_tokens: 2 } },
      },
    }) + '\n');
    const usage = JSON.parse(execFileSync(process.execPath,
      [cliFile, 'analytics', 'summary', '--provider', 'codex', '--tz', 'UTC', '--json'], options));
    assert.equal(usage.providers[0].usage.totalTokens, 12);
  } finally {
    await rm(scratch, cleanupOptions);
  }
}

async function verifyRuntime(expected) {
  const archive = join(dist, `${name}-${version}.tgz`);
  const entries = execFileSync('tar', ['-tf', archive], { encoding: 'utf8', windowsHide: true }).trim().split(/\r?\n/);
  const seen = new Set(entries);
  assert.equal(seen.size, entries.length, 'Duplicate runtime package entry');
  const packageFiles = ['package.json', 'README.md', 'LICENSE', 'dist/shared/providers.js',
    ...packageDocs, ...bundledRuntimeFiles, ...standaloneParsers];
  for (const file of packageFiles) assert(seen.has(`package/${file}`), `Missing runtime package file ${file}`);
  for (const entry of seen) {
    const path = entry.slice('package/'.length);
    assert(entry.startsWith('package/') && (packageFiles.includes(path) || isRuntimeScript(path)),
      `Unexpected runtime package entry ${entry}`);
    assert(!path.endsWith('.png'), `Unexpected raster PNG asset in runtime package: ${path}`);
  }
  const scratch = await mkdtemp(join(tmpdir(), 'agentdeck-runtime-cli-'));
  try {
    execFileSync('tar', ['-xf', archive, '-C', scratch], { windowsHide: true });
    const cli = join(scratch, 'package', bin.agentdeck.slice(2));
    const env = fixtureEnvironment(scratch);
    const run = (...args) => execFileSync(process.execPath, [cli, ...args],
      { cwd: scratch, env, windowsHide: true, timeout: 15000, encoding: 'utf8' });
    assert.equal(run('--version').trim(), version);
    assert.match(run('--help'), /hooks rollback.*<backup-id>/);
    assert.match(run('analytics', '--help'), /archive import.*--dry-run/);
    const report = JSON.parse(run('analytics', 'summary', '--provider', 'codex', '--period', '7d', '--json'));
    assert.equal(report.providers[0].usage.totalTokens, 0);
    run('hooks', 'plan', 'claude');
    console.log('Standalone archive passed version, help, seven-day report and hook plan checks.');
  } finally {
    await rm(scratch, cleanupOptions);
  }
  const manifest = JSON.parse(execFileSync('tar', ['-xOf', archive, 'package/package.json'], { windowsHide: true }));
  assert.equal(manifest.name, name);
  assert.equal(manifest.version, version);
  assert.deepEqual(manifest.bin, bin);
  assert.equal(manifest.main, undefined, 'Runtime manifest should omit the VS Code entry point');
  for (const [file, bytes] of [
    ['LICENSE', expected.license], [notices, expected.notices], [vendorLicense, expected.vendor],
    [jsonParserLicense, expected.jsonParser],
    [supervisorSource, expected.supervisorSource], [supervisorLicense, expected.supervisorLicense],
  ]) {
    const actual = execFileSync('tar', ['-xOf', archive, `package/${file}`], { windowsHide: true });
    assert(actual.equals(bytes), `Incorrect runtime package contents for ${file}`);
  }
}

async function main() {
  const [license, thirdParty, vendor, jsonParser, nativeSource, nativeLicense, hookDispatch, companionDispatch] = await Promise.all([
    readFile(join(root, 'LICENSE')),
    readFile(join(root, notices)),
    readFile(resolve(dirname(require.resolve('smol-toml')), '..', 'LICENSE')),
    readFile(resolve(dirname(require.resolve('jsonc-parser')), '..', '..', 'LICENSE.md')),
    readFile(join(root, 'src', 'runtime', 'relay', 'native', 'windows-job-supervisor.cs')),
    readFile(join(root, 'src', 'runtime', 'relay', 'native', 'LICENSE')),
    readFile(join(dist, 'runtime', 'hook-dispatch.js')),
    readFile(join(dist, 'runtime', 'companion-dispatch.js')),
  ]);
  const hookSource = hookDispatch.toString('utf8');
  for (const deferred of ['./alerts/router.js', './alerts/desktop.js', './sources/antigravity-transcripts.js']) {
    assert(hookSource.includes(deferred), `VSIX hook-dispatch.js must keep ${deferred} external.`);
  }
  const expected = {
    license, notices: thirdParty, vendor, jsonParser, supervisorSource: nativeSource, supervisorLicense: nativeLicense,
    hookDispatch, companionDispatch,
  };
  assert(thirdParty.toString('utf8').includes('GrowthJack'), 'THIRD-PARTY-NOTICES.md must include GrowthJack MIT attribution.');
  await verifyVsix(expected);
  await verifyRuntime(expected);
  for (const archive of ['agentdeck.vsix', `${name}-${version}.tgz`]) {
    const digest = createHash('sha256').update(await readFile(join(dist, archive))).digest('hex');
    console.log(`SHA256 ${archive} ${digest}`);
  }
  console.log('Verified contents, entry points, licenses, and third-party notices in the VSIX and runtime package.');
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
