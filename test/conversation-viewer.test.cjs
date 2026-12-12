const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { mkdir, readFile, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { JSDOM } = require('jsdom');
const { ClaudeConversationReader } = require('../dist/runtime/analytics/claude-conversation');
const { ClaudeSessionSource } = require('../dist/runtime/analytics/claude-session-source');
const { claudeUsageHandle, claudeUsageIdentityNamespace } = require('../dist/runtime/analytics/claude-identities');
const { AnalyticsStateStore } = require('../dist/runtime/analytics/state');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { EventEmitter, loadExtensionModule } = require('./helpers/vscode.cjs');

test('Claude viewer opens only on request, caps rounds, redacts credentials, and renders text with scripts disabled', async t => {
  const directory = await tempDirectory(t, 'AgentDeck Claude viewer ');
  const home = join(directory, 'secondary Claude home');
  const project = join(home, 'projects', 'sample-project');
  const state = new AnalyticsStateStore(join(directory, 'analytics'));
  const sessionId = 'c0decafe-1000-4000-8000-000000000001';
  const namespace = await state.handle('home', claudeUsageIdentityNamespace);
  const key = claudeUsageHandle(namespace, 'session', sessionId);
  const transcript = join(project, `${sessionId}.jsonl`);
  const record = (type, content, options = {}) => ({ sessionId, type, message: { role: type, content }, ...options });
  const records = [];
  for (let index = 1; index <= 12; index++) {
    records.push(record('user', `Question ${index}`));
    records.push(record('assistant', `Answer ${index}`));
  }
  records.push(
    record('user', 'hidden meta prompt', { isMeta: true }),
    record('assistant', 'irrelevant session text', { sessionId: 'other-session' }),
    record('user', [{ type: 'tool_result', content: 'private tool output' }]),
    record('assistant', [{ type: 'thinking', thinking: 'hidden reasoning' },
      { type: 'tool_use', input: { token: 'private tool argument' } },
      { type: 'text', text: 'Example <script>alert("fixture")</script> & api_key="fixture-untyped-value"' },
      { type: 'text', text: 'Bearer fixture-token-12345678901234567890' },
      { type: 'text', text: String.raw`client_secret="fixture\"escaped-example"` }]),
    record('assistant', '', { message: { id: 'duplicate', role: 'assistant', content: 'stale version' } }),
    record('assistant', '', { message: { id: 'duplicate', role: 'assistant', content: 'current version' } }),
  );
  const bytes = records.map(entry => JSON.stringify(entry)).join('\n') + '\n{"partial"';
  await mkdir(project, { recursive: true });
  await writeFile(transcript, bytes);
  const source = new ClaudeSessionSource(() => [join(directory, 'missing profile'), home], state);
  const reader = new ClaudeConversationReader(source);
  const dispose = new EventEmitter();
  const panel = { webview: {}, viewColumn: 2, onDidDispose: dispose.event, dispose: () => dispose.fire() };
  const creations = [];
  const { ConversationViewer } = loadExtensionModule(t, 'conversation-viewer', {
    ViewColumn: { Beside: -2 }, window: { createWebviewPanel: (...args) => { creations.push(args); return panel; } },
  });
  let reads = 0;
  const viewer = new ConversationViewer({ read: (...args) => { reads++; return reader.read(...args); } });
  t.after(() => viewer.dispose());
  assert.equal(await viewer.open(key, () => false), 'cancelled');
  assert.equal(reads, 0);
  assert.equal(await viewer.open('f'.repeat(32), () => true), 'unavailable');
  assert.deepEqual(creations, []);
  assert.equal(await viewer.open(key, () => true), 'opened');
  assert.deepEqual(creations, [['agentDeck.conversationViewer', 'AgentDeck: Claude Conversation', -2, {
    enableScripts: false, enableCommandUris: false, localResourceRoots: [], retainContextWhenHidden: false,
  }]]);
  const html = panel.webview.html;
  const { window } = new JSDOM(html);
  t.after(() => window.close());
  const document = window.document;
  assert.equal(document.querySelectorAll('article').length, 10);
  assert.equal(document.querySelector('article pre').textContent, 'Question 3');
  assert.equal(document.querySelectorAll('script, iframe, a, img, form').length, 0);
  assert.match(document.body.textContent, /Example <script>alert\("fixture"\)<\/script> & api_key=\[redacted\]/);
  assert.match(document.body.textContent, /current version/);
  assert.match(document.body.textContent, /Some text may be omitted/);
  assert.doesNotMatch(html, /fixture-untyped-value|fixture-token-|escaped-example|stale version|hidden meta|hidden reasoning|private tool|irrelevant session/);
  const digest = createHash('sha256').update(document.querySelector('style').textContent).digest('base64');
  assert.equal(document.querySelector('meta[http-equiv]').content,
    `default-src 'none'; style-src 'sha256-${digest}'; base-uri 'none'; form-action 'none'`);
  assert.equal(await readFile(transcript, 'utf8'), bytes);
});

test('Claude viewer cancels pending reads without opening a stale editor', async t => {
  let reads = 0;
  let resolveRead;
  let signal;
  const { ConversationViewer } = loadExtensionModule(t, 'conversation-viewer', {
    window: { createWebviewPanel: () => assert.fail('A cancelled read must not open a window.') },
  });
  const viewer = new ConversationViewer({ read: (_key, requestSignal) => {
    reads++;
    signal = requestSignal;
    return new Promise(resolve => { resolveRead = resolve; });
  } });
  const pending = viewer.open('a'.repeat(32), () => true);
  assert.equal(reads, 1);
  viewer.dispose();
  assert.equal(signal.aborted, true);
  resolveRead({ rounds: [{ prompt: 'Private prompt' }], limited: false });
  assert.equal(await pending, 'cancelled');
});
