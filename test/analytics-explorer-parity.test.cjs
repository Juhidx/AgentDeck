const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdir, readFile, symlink, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { loadExtensionModule } = require('./helpers/vscode.cjs');
const { emptyUsageBucket } = require('../dist/shared/analytics-buckets');
const { defaultAnalyticsPreferences } = require('../dist/shared/analytics-preferences');
const { evaluateMilestones, renderMilestoneBadgeSvg } = require('../dist/shared/analytics-milestones');
const { parseAnalyticsWebviewMessage } = require('../dist/shared/analytics-rpc');
const { AccountOwnershipResolver } = require('../dist/runtime/analytics/project-identity');
const { SessionMetadataReader } = require('../dist/runtime/analytics/session-metadata');
const { SvgArtifactExporter } = require('../dist/runtime/analytics/exporter');

const day = new Date().toISOString().slice(0, 10);
const snapshot = { provider: 'codex', capabilities: { tokens: true, costs: true },
  buckets: { [day + 'T09']: { ...emptyUsageBucket(), totalTokens: 12345, pricedTokens: 10000, costUsd: 200,
    byModel: { model: { tokens: 12345, turns: 3, costUsd: 200, efforts: { low: 4000, medium: 4000, high: 4345 } } } } } };

test('Session labels follow privacy controls and Antigravity requires positive role evidence', async t => {
  const home = await tempDirectory(t, 'Explorer metadata ');
  const alias = join(await tempDirectory(t, 'Explorer alias '), 'home');
  await symlink(home, alias, process.platform === 'win32' ? 'junction' : 'dir');
  const privacy = { enabled: false, maskEmails: true };
  const reader = new SessionMetadataReader(() => privacy, () => [alias], () => home);
  const read = (provider, ids) => reader.read({ provider, sessionRows: ids.map(id => ({
    sessionKey: 'key-' + id, portableSessionDigest: AccountOwnershipResolver.entryDigest(provider, id),
  })) }, new AbortController().signal);
  await writeFile(join(home, 'session_index.jsonl'), JSON.stringify({ id: 'alpha',
    thread_name: 'Review a@example.com password=secret-private-value' }) + '\n');
  assert.deepEqual(await read('codex', ['alpha']), {});
  privacy.enabled = true;
  const masked = await read('codex', ['alpha', 'missing']);
  assert.deepEqual(Object.keys(masked), ['key-alpha']);
  assert.match(masked['key-alpha'].title, /Review \[email\]/);
  assert.doesNotMatch(JSON.stringify(masked), /example.com|secret-private/);
  privacy.maskEmails = false;
  assert.match((await read('codex', ['alpha']))['key-alpha'].title, /a@example.com/);
  privacy.enabled = false;
  assert.deepEqual(await read('codex', ['alpha']), {});
  for (const [id, source] of [['root', 'USER_EXPLICIT'], ['child', 'SUBAGENT'], ['unknown', undefined]]) {
    const folder = join(home, 'brain', id, '.system_generated', 'logs');
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', source }) + '\n');
  }
  assert.deepEqual(await read('antigravity', ['root', 'child', 'unknown']),
    { 'key-root': { role: 'root' }, 'key-child': { role: 'subagent' } });
});

test('Local SVG choices reject empty sections and preserve sealed bytes for each theme and scale', async t => {
  const dir = await tempDirectory(t, 'Explorer SVG ');
  const exporter = new SvgArtifactExporter();
  const options = { provider: 'codex', period: '30d', format: 'svg', kind: 'share-card', timeZone: 'UTC' };
  const parse = sections => parseAnalyticsWebviewMessage({ type: 'analytics:previewExport', kind: options.kind,
    options: { ...options, sections } });
  for (const bad of [[], ['tokens', 'tokens'], ['invalid'], [1], 'cost']) assert.equal(parse(bad), undefined);
  const preview = changes => exporter.preview({ snapshots: [snapshot], options: { ...options, ...changes },
    preferences: defaultAnalyticsPreferences(), dataRevision: 4, pricingRevision: 2 });
  for (const theme of ['dark', 'light']) {
    for (const section of ['tokens', 'cost', 'coverage']) {
      const sealed = preview({ ...parse([section]).options, theme });
      assert.equal(sealed.content.includes('12,345 tok'), section === 'tokens');
      assert.equal(sealed.content.includes('x="360"'), section === 'cost');
      assert.equal(sealed.content.includes('x="536"'), section === 'coverage');
      const path = join(dir, section + '-' + theme + '.svg');
      await exporter.save(sealed.previewId, path, 4, 2);
      assert.equal(await readFile(path, 'utf8'), sealed.content);
      await assert.rejects(exporter.save(sealed.previewId, path, 5, 2), /stale/);
    }
    for (const scale of ['linear', 'quantile', 'log']) {
      for (const rangeDays of [30, 90, 365]) {
        assert.match(preview({ kind: 'activity-heatmap', scale, rangeDays, theme }).content, /<svg/);
      }
    }
  }
});

test('Revoking ledger consent during sync prevents the pending repository write', async t => {
  const { AnalyticsArchiveStore } = require('../dist/runtime/analytics/portable-archive');
  const root = await tempDirectory(t, 'Ledger revocation ');
  const project = { projectKey: 'git:' + 'a'.repeat(24), label: 'Fixture' };
  const archive = new AnalyticsArchiveStore(join(root, 'analytics'), Date.now, undefined, { resolve: async () => project });
  const repo = join(root, 'repository');
  await mkdir(repo);
  await archive.setLedgerEnabled(repo, true);
  const origin = archive.originId.bind(archive);
  t.mock.method(archive, 'originId', async () => {
    await archive.setLedgerEnabled(repo, false);
    return origin();
  });
  const result = await archive.syncProjectLedger(repo, [], new Set());
  assert.equal(result.status, 'disabled');
  await assert.rejects(readFile(join(repo, '.agentdeck', 'usage.json')), { code: 'ENOENT' });
});

test('Failed account refresh removes old login evidence and a late response cannot restore it', async () => {
  const { AnalyticsEvidenceLoader } = require('../dist/extension/analytics-evidence-loader');
  const pending = [];
  const sent = [];
  const loader = new AnalyticsEvidenceLoader({ isVisible: () => true, post: (_, message) => sent.push(message) },
    () => new Promise((resolve, reject) => pending.push({ resolve, reject })), { historyFor: async () => [] });
  const old = { accountId: 'acct_old', label: 'Previous', isActive: true, weeklyReadings: [{}] };
  const session = { provider: 'codex', ready: true, accountId: 'all', preferredAccountId: 'all', accounts: { codex: [old] } };
  loader.loadAccounts(session);
  loader.loadAccounts(session);
  pending[1].reject(new Error('Unavailable'));
  await new Promise(resolve => setImmediate(resolve));
  pending[0].resolve([old]);
  await new Promise(resolve => setImmediate(resolve));
  const result = sent.filter(message => message.type === 'analytics:accounts');
  assert.equal(result.length, 1);
  assert.equal(result[0].accounts[0].isActive, false);
  assert.deepEqual(result[0].accounts[0].weeklyReadings, []);
});

test('Individual badge save honors cancellation, disabled state, partial pricing and exact SVG bytes', async t => {
  const file = join(await tempDirectory(t, 'Explorer badge '), 'milestone.svg');
  let chosen;
  let dialogs = 0;
  const { AnalyticsExportArchiveController } = loadExtensionModule(t, 'analytics-panel-actions', {
    Uri: { file: name => name }, window: { showSaveDialog: async () => { dialogs++; return chosen; },
      showInformationMessage() {}, showWarningMessage: message => assert.fail(message) },
  });
  const session = { provider: 'codex', revision: 1, tab: 'milestones', preferences: { timeZone: 'UTC', enableAchievements: false } };
  const controller = new AnalyticsExportArchiveController({ isVisible: () => true, snapshot: () => snapshot });
  const badges = evaluateMilestones(snapshot, 'UTC');
  assert.equal(badges.find(item => item.id.endsWith('effort-breadth-3')).earned, true);
  assert.equal(badges.find(item => item.id.endsWith('equivalent-1000')).earned, false);
  const badge = badges.find(item => item.id.endsWith('equivalent-100'));
  assert.ok(badge.earned);
  assert.match(badge.description, /Partial/);
  assert.match(renderMilestoneBadgeSvg({ ...badge, title: '<title>&' }), /&lt;title&gt;&amp;/);
  await controller.saveBadge(session, badge.id);
  assert.equal(dialogs, 0);
  session.preferences.enableAchievements = true;
  await controller.saveBadge(session, badge.id);
  assert.equal(dialogs, 1);
  await assert.rejects(readFile(file), { code: 'ENOENT' });
  chosen = { fsPath: file };
  await controller.saveBadge(session, badge.id);
  assert.equal(await readFile(file, 'utf8'), renderMilestoneBadgeSvg(badge));
});
