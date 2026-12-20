const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const zlib = require('node:zlib');
const {
  hasNativeZstd,
  maxZstdCompressedBytes,
  maxZstdDecodedBytes,
  streamZstdLines,
  validateZstdHeader,
} = require('../dist/runtime/analytics/zstd.js');
const { CodexAnalyticsCollector } = require('../dist/runtime/analytics/codex.js');
const { ClaudeAnalyticsCollector } = require('../dist/runtime/analytics/claude.js');
const { AnalyticsIndexStore } = require('../dist/runtime/analytics/index-store.js');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state.js');
const { AnalyticsWorkerClient } = require('../dist/runtime/analytics/worker-client.js');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter.js');
const { AnalyticsTimeline } = require('../dist/shared/analytics-timeline.js');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences.js');
const { evaluateMilestones, renderMilestoneBadgeSvg } = require('../dist/shared/analytics-milestones.js');

function buildZstdHeader({ fcsFlag = 0, singleSegment = true, reserved = 0, dictIdFlag = 0, windowDescriptor, fcsBytes = [42] }) {
  const fhd = ((fcsFlag & 0b11) << 6) | ((singleSegment ? 1 : 0) << 5) | ((reserved & 1) << 3) | (dictIdFlag & 0b11);
  const bytes = [0x28, 0xB5, 0x2F, 0xFD, fhd];
  if (!singleSegment && windowDescriptor !== undefined) bytes.push(windowDescriptor & 0xFF);
  bytes.push(...fcsBytes);
  return Buffer.from(bytes);
}

test('validateZstdHeader enforces RFC 8878 magic, explicit size, no dictionary, and window/compressed/decoded ceilings', () => {
  // Valid single-segment 1-byte FCS (42 bytes).
  const ok1 = validateZstdHeader(buildZstdHeader({ fcsFlag: 0, singleSegment: true, fcsBytes: [42] }), 30);
  assert.equal(ok1.ok, true);
  assert.equal(ok1.frameContentSize, 42);
  assert.equal(ok1.windowSize, 42);

  // Valid windowed 2-byte FCS (1000 + 256 = 1256 bytes, window = 1 MiB -> exponent=10 -> wd = 10 << 3).
  const fcs2 = Buffer.alloc(2);
  fcs2.writeUInt16LE(1000, 0);
  const ok2 = validateZstdHeader(buildZstdHeader({ fcsFlag: 1, singleSegment: false, windowDescriptor: 10 << 3, fcsBytes: [...fcs2] }), 400);
  assert.equal(ok2.ok, true);
  assert.equal(ok2.frameContentSize, 1256);

  // Reject bad magic.
  assert.equal(validateZstdHeader(Buffer.from([0x00, 0x00, 0x00, 0x00, 0x20, 0x10]), 20).ok, false);
  // Reject dictionary ID.
  assert.equal(validateZstdHeader(buildZstdHeader({ dictIdFlag: 1, singleSegment: true, fcsBytes: [10] }), 20).ok, false);
  // Reject missing explicit frame content size (!singleSegment && fcsFlag === 0).
  assert.equal(validateZstdHeader(buildZstdHeader({ fcsFlag: 0, singleSegment: false, windowDescriptor: 0, fcsBytes: [] }), 20).ok, false);
  // Reject window > 64 MiB (exponent = 17 -> 2^(10+17) = 128 MiB).
  assert.equal(validateZstdHeader(buildZstdHeader({ fcsFlag: 1, singleSegment: false, windowDescriptor: 17 << 3, fcsBytes: [0, 0] }), 20).ok, false);
  // Reject compressed size > 2 GiB.
  assert.equal(validateZstdHeader(buildZstdHeader({ fcsFlag: 0, singleSegment: true, fcsBytes: [42] }), maxZstdCompressedBytes + 1).ok, false);
  // Reject decoded size > 4 GiB (8-byte FCS).
  const fcs8 = Buffer.alloc(8);
  fcs8.writeBigUInt64LE(BigInt(maxZstdDecodedBytes) + 1n, 0);
  assert.equal(validateZstdHeader(buildZstdHeader({ fcsFlag: 3, singleSegment: false, windowDescriptor: 10 << 3, fcsBytes: [...fcs8] }), 500).ok, false);
});

test('streamZstdLines degrades cleanly when runtime lacks native Zstd and streams archived Codex .jsonl.zst on Node >=22.15', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h6-zstd-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexDir = join(root, 'codex');
  const analyticsDir = join(root, 'analytics');
  const sessionsDir = join(codexDir, 'sessions', '2026', '03', '20');
  const archivedDir = join(codexDir, 'archived_sessions');
  await mkdir(sessionsDir, { recursive: true });
  await mkdir(archivedDir, { recursive: true });

  const activeLine = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-03-20T10:00:00Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 40, output_tokens: 20 } } },
  }) + '\n';
  await writeFile(join(sessionsDir, 'rollout-2026-03-20T10-00-00-active1.jsonl'), activeLine, 'utf8');

  const archivedLine = JSON.stringify({
    type: 'event_msg',
    timestamp: '2026-03-19T09:00:00Z',
    payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 300, cached_input_tokens: 100, output_tokens: 50 } } },
  }) + '\n';

  // Always verify graceful degradation when decompressor is unavailable.
  const dummyZst = join(archivedDir, 'rollout-2026-03-19T09-00-00-archived1.jsonl.zst');
  const degraded = await streamZstdLines(dummyZst, 128, new AbortController().signal, () => undefined, () => undefined, {
    createDecompress: null,
  });
  assert.equal(degraded.status, 'zstd-unsupported-runtime');

  if (!hasNativeZstd() || typeof zlib.zstdCompressSync !== 'function') {
    // On Node 20.x without native Zstd, collector still indexes .jsonl accurately and ignores .jsonl.zst cleanly.
    await writeFile(dummyZst, buildZstdHeader({ fcsFlag: 0, singleSegment: true, fcsBytes: [10] }));
    const state = new AnalyticsStateStore(analyticsDir);
    const store = new AnalyticsIndexStore(analyticsDir);
    const collector = new CodexAnalyticsCollector({ home: codexDir, state, store });
    const snap = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
    const total = Object.values(snap.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0);
    assert.equal(total, 120);
    return;
  }

  // On Node >=22.15 with native Zstd, compress real archive and verify end-to-end Codex indexing + 0-byte warm rescan.
  const compressed = zlib.zstdCompressSync(Buffer.from(archivedLine, 'utf8'));
  await writeFile(dummyZst, compressed);

  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  let totalScannedBytes = 0;
  const rawWorker = new AnalyticsWorkerClient();
  const countingWorker = {
    scan: async (req, signal, onProgress) => {
      const res = await rawWorker.scan(req, signal, onProgress);
      totalScannedBytes += res.bytesRead;
      return res;
    },
  };
  const collector = new CodexAnalyticsCollector({ home: codexDir, state, store, worker: countingWorker });
  const snap1 = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  const total1 = Object.values(snap1.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0);
  assert.equal(total1, 120 + 350);
  assert.ok(totalScannedBytes > 0);

  // Warm rescan reads 0 bytes.
  totalScannedBytes = 0;
  const snap2 = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  const total2 = Object.values(snap2.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0);
  assert.equal(total2, 120 + 350);
  assert.equal(totalScannedBytes, 0);
});

test('500-file unchanged corpus reads 0 JSONL bytes on warm refresh, re-projects timezones with 0 reads, and preserves checkpoint on cancel', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h6-bench-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexDir = join(root, 'codex');
  const analyticsDir = join(root, 'analytics');
  const dayDir = join(codexDir, 'sessions', '2026', '03', '20');
  await mkdir(dayDir, { recursive: true });

  const fileCount = 500;
  await Promise.all(Array.from({ length: fileCount }, (_, index) => {
    const id = String(index).padStart(4, '0');
    const line = JSON.stringify({
      type: 'event_msg',
      timestamp: `2026-03-20T${String(index % 24).padStart(2, '0')}:15:00Z`,
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 100, cached_input_tokens: 50, output_tokens: 25 } } },
    }) + '\n';
    return writeFile(join(dayDir, `rollout-2026-03-20T00-00-00-bench${id}.jsonl`), line, 'utf8');
  }));

  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  let bytesRead = 0;
  const rawWorker = new AnalyticsWorkerClient();
  const worker = {
    scan: async (req, signal, onProgress) => {
      const res = await rawWorker.scan(req, signal, onProgress);
      bytesRead += res.bytesRead;
      return res;
    },
  };
  const collector = new CodexAnalyticsCollector({ home: codexDir, state, store, worker });

  // Cold scan indexes all 500 files.
  const cold = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  const totalTokens = Object.values(cold.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0);
  assert.equal(totalTokens, fileCount * 125);
  assert.ok(bytesRead > 0);

  // Warm unchanged scan reads 0 JSONL bytes.
  bytesRead = 0;
  const warm = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });
  assert.equal(bytesRead, 0);
  assert.equal(Object.values(warm.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0), fileCount * 125);

  // Switching timezones re-projects in memory with 0 source reads.
  const utcDays = new AnalyticsTimeline(warm.buckets ?? {}, { timeZone: 'UTC', now: Date.UTC(2026, 2, 20, 23, 0, 0) }).days('all');
  const helsinkiDays = new AnalyticsTimeline(warm.buckets ?? {}, { timeZone: 'Europe/Helsinki', now: Date.UTC(2026, 2, 20, 23, 0, 0) }).days('all');
  const nyDays = new AnalyticsTimeline(warm.buckets ?? {}, { timeZone: 'America/New_York', now: Date.UTC(2026, 2, 20, 23, 0, 0) }).days('all');
  assert.equal(utcDays.reduce((s, d) => s + d.usage.totalTokens, 0), fileCount * 125);
  assert.equal(helsinkiDays.reduce((s, d) => s + d.usage.totalTokens, 0), fileCount * 125);
  assert.equal(nyDays.reduce((s, d) => s + d.usage.totalTokens, 0), fileCount * 125);
  assert.equal(bytesRead, 0);

  // Mid-backfill cancellation leaves the last atomic checkpoint intact.
  const abort = new AbortController();
  abort.abort();
  await assert.rejects(() => collector.refresh({ signal: abort.signal, rebuild: true, reportProgress: () => undefined }));
  const hydrated = await collector.cached(new AbortController().signal);
  assert.equal(Object.values(hydrated?.buckets ?? {}).reduce((sum, b) => sum + b.totalTokens, 0), fileCount * 125);
});

test('Zero-leakage security sweep: persisted analytics and exported SVGs contain 0 secrets/emails/prompts/paths, Claude credentials stay untouched, and sidebar stays analytics-free', async t => {
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-h6-sec-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const secretCanary = 'sk-ant-canary-secret-99887766';
  const emailCanary = 'private.canary@corp.example';
  const promptCanary = 'PRIVATE_CANARY_USER_PROMPT_DO_NOT_PERSIST';
  const pathCanary = join(root, 'SecretClientWorkspace', 'subproject');

  const claudeDir = join(root, 'claude');
  const analyticsDir = join(root, 'analytics');
  const projDir = join(claudeDir, 'projects', 'secret-proj');
  await mkdir(projDir, { recursive: true });

  const credPath = join(claudeDir, '.credentials.json');
  const credPayload = JSON.stringify({ claudeAiOauth: { accessToken: secretCanary, email: emailCanary } });
  await writeFile(credPath, credPayload, 'utf8');
  const credBefore = await stat(credPath);

  const claudeLog = [
    JSON.stringify({
      type: 'user',
      timestamp: '2026-03-20T10:00:00Z',
      sessionId: 'sess-canary-1',
      cwd: pathCanary,
      message: { role: 'user', content: `${promptCanary} ${secretCanary} ${emailCanary}` },
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-03-20T10:00:05Z',
      sessionId: 'sess-canary-1',
      cwd: pathCanary,
      requestId: 'req-1',
      message: {
        id: 'msg-1',
        role: 'assistant',
        model: 'claude-sonnet-4-6',
        content: [{ type: 'text', text: `Reply with ${secretCanary}` }],
        usage: { input_tokens: 1000, cache_read_input_tokens: 2000, output_tokens: 500 },
      },
    }),
  ].join('\n') + '\n';
  await writeFile(join(projDir, 'sess-canary-1.jsonl'), claudeLog, 'utf8');

  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  const collector = new ClaudeAnalyticsCollector({ homes: () => [claudeDir], state, store });
  const snap = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });

  // Claude credentials file must remain strictly untouched.
  const credAfter = await stat(credPath);
  assert.equal(credAfter.mtimeMs, credBefore.mtimeMs);
  assert.equal(await readFile(credPath, 'utf8'), credPayload);

  // Generate all SVG exports & milestone SVGs.
  const exporter = new SvgArtifactExporter(() => Date.UTC(2026, 2, 20, 14, 0, 0));
  const prefs = defaultAnalyticsPreferences();
  const artifacts = [
    exporter.preview({ snapshots: [snap], options: { provider: 'claude', period: '30d', kind: 'activity-heatmap', format: 'svg' }, preferences: prefs, dataRevision: 1, pricingRevision: 1 }).content,
    exporter.preview({ snapshots: [snap], options: { provider: 'claude', period: '30d', kind: 'amount-heatmap', format: 'svg' }, preferences: prefs, dataRevision: 1, pricingRevision: 1 }).content,
    exporter.preview({ snapshots: [snap], options: { provider: 'claude', period: '30d', kind: 'share-card', format: 'svg' }, preferences: prefs, dataRevision: 1, pricingRevision: 1 }).content,
    ...evaluateMilestones(snap, 'UTC').map(badge => renderMilestoneBadgeSvg(badge)),
  ];

  // Recursive check over all files in analyticsDir + all exported SVGs.
  const persistedTexts = [];
  for (const name of await readdir(analyticsDir)) {
    const full = join(analyticsDir, name);
    const info = await stat(full);
    if (info.isFile()) persistedTexts.push(await readFile(full, 'utf8'));
  }

  for (const text of [...persistedTexts, ...artifacts]) {
    assert.equal(text.includes(secretCanary), false, 'Secret canary leaked!');
    assert.equal(text.includes(emailCanary), false, 'Email canary leaked!');
    assert.equal(text.includes(promptCanary), false, 'Raw prompt canary leaked!');
    assert.equal(text.includes(pathCanary), false, 'Full filesystem path leaked!');
    assert.equal(text.includes('SecretClientWorkspace'), false, 'Parent directory path leaked!');
  }

  // Sidebar bundle must remain completely free of UsageAnalyticsCoordinator / analytics explorer internals.
  const sidebarBundle = await readFile(join(__dirname, '..', 'media', 'modules', 'dashboard.js'), 'utf8');
  assert.equal(sidebarBundle.includes('UsageAnalyticsCoordinator'), false);
  assert.equal(sidebarBundle.includes('SvgArtifactExporter'), false);
});

test('CodexAnalyticsCollector indexes .jsonl.zst rollouts in sessions/ and preserves multi-effort breakdowns', async t => {
  const { emptyUsageBucket, mergeUsageBucket } = require('../dist/shared/analytics-buckets');
  const root = await mkdtemp(join(tmpdir(), 'agentdeck-codex-zst-effort-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const codexDir = join(root, 'codex');
  const analyticsDir = join(root, 'analytics');
  const sessionsDir = join(codexDir, 'sessions', '2026', '12', '10');
  await mkdir(sessionsDir, { recursive: true });

  // Active uncompressed rollout with two different efforts on gpt-6.3-astra + single effort on codex-auto-review.
  const activeLines = [
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T10:00:00Z', payload: { turn_id: 't1', model: 'gpt-6.3-astra', effort: 'high' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T10:01:00Z', payload: { type: 'token_count', turn_id: 't1', info: { last_token_usage: { input_tokens: 700, cached_input_tokens: 200, output_tokens: 100 } } } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T10:05:00Z', payload: { turn_id: 't2', model: 'gpt-6.3-astra', effort: 'medium' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T10:06:00Z', payload: { type: 'token_count', turn_id: 't2', info: { last_token_usage: { input_tokens: 150, cached_input_tokens: 50, output_tokens: 50 } } } }),
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T10:10:00Z', payload: { turn_id: 't3', model: 'codex-auto-review', effort: 'low' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T10:11:00Z', payload: { type: 'token_count', turn_id: 't3', info: { last_token_usage: { input_tokens: 90, cached_input_tokens: 0, output_tokens: 10 } } } }),
  ].join('\n') + '\n';
  await writeFile(join(sessionsDir, 'rollout-2026-12-10T10-00-00-active-efforts.jsonl'), activeLines, 'utf8');

  // Compressed .jsonl.zst rollout inside sessions/ (not archived_sessions/).
  const zstLines = [
    JSON.stringify({ type: 'turn_context', timestamp: '2026-12-10T08:00:00Z', payload: { turn_id: 'z1', model: 'gpt-6.2-sol', effort: 'low' } }),
    JSON.stringify({ type: 'event_msg', timestamp: '2026-12-10T08:01:00Z', payload: { type: 'token_count', turn_id: 'z1', info: { last_token_usage: { input_tokens: 400, cached_input_tokens: 100, output_tokens: 50 } } } }),
  ].join('\n') + '\n';
  const zstPath = join(sessionsDir, 'rollout-2026-12-10T08-00-00-compressed-session.jsonl.zst');
  if (hasNativeZstd() && typeof zlib.zstdCompressSync === 'function') {
    await writeFile(zstPath, zlib.zstdCompressSync(Buffer.from(zstLines, 'utf8')));
  } else {
    await writeFile(zstPath, buildZstdHeader({ fcsFlag: 0, singleSegment: true, fcsBytes: [10] }));
  }

  const state = new AnalyticsStateStore(analyticsDir);
  const store = new AnalyticsIndexStore(analyticsDir);
  const collector = new CodexAnalyticsCollector({ home: codexDir, state, store });
  t.after(() => collector.dispose());
  const snap = await collector.refresh({ signal: new AbortController().signal, reportProgress: () => undefined });

  const combined = emptyUsageBucket();
  for (const bucket of Object.values(snap.buckets ?? {})) mergeUsageBucket(combined, bucket);

  // Multi-effort model preserves per-effort token breakdown instead of wiping effort to undefined.
  assert.equal(combined.byModel['gpt-6.3-astra'].effort, undefined);
  assert.deepEqual(combined.byModel['gpt-6.3-astra'].efforts, { high: 800, medium: 200 });
  // Single-effort model retains scalar effort for backwards compatibility.
  assert.equal(combined.byModel['codex-auto-review'].effort, 'low');

  if (hasNativeZstd() && typeof zlib.zstdCompressSync === 'function') {
    assert.equal(combined.byModel['gpt-6.2-sol']?.tokens, 450, 'compressed .jsonl.zst inside sessions/ must be indexed');
    assert.equal(combined.byModel['gpt-6.2-sol']?.effort, 'low');
  }

  // Prototype-named effort labels (e.g. toString, __proto__) must not collide with Object.prototype.
  const { addModelUsage } = require('../dist/shared/analytics-buckets');
  const protoBucket = emptyUsageBucket();
  addModelUsage(protoBucket, 'gpt-6.3-astra', { tokens: 100, turns: 1, costUsd: 0, effort: 'toString' });
  addModelUsage(protoBucket, 'gpt-6.3-astra', { tokens: 50, turns: 1, costUsd: 0, effort: '__proto__' });
  addModelUsage(protoBucket, 'gpt-6.3-astra', { tokens: 25, turns: 1, costUsd: 0, effort: 'toString' });
  assert.equal(protoBucket.byModel['gpt-6.3-astra'].efforts.toString, 125);
  assert.equal(Object.hasOwn(protoBucket.byModel['gpt-6.3-astra'].efforts, '__proto__'), false);
});
