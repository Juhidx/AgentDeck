const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdir, rm, writeFile } = require('node:fs/promises');
const { once } = require('node:events');
const { createServer } = require('node:http');
const { join } = require('node:path');
const vscode = require('vscode');
const { eventually } = require('../helpers/fixture.cjs');
const { moduleAt, refreshProfiles } = require('./support.cjs');

async function verifyAntigravity(extension, initial, messages) {
  assert.deepEqual(initial, { provider: 'antigravity', status: 'unavailable' });
  assert.ok(process.env.ANTIGRAVITY_HOME, 'Point Antigravity discovery at a dedicated fixture root');
  const directory = join(process.env.ANTIGRAVITY_HOME, 'daemon');
  const groups = [
    { displayName: 'Gemini Models', buckets: [{ window: '5h', remainingFraction: 0.6 }] },
    { displayName: 'Claude and GPT models', buckets: [{ window: 'weekly', remainingFraction: 0.2 }] },
  ];
  let email;
  const server = createServer((request, response) => {
    request.resume();
    if (request.url.endsWith('/GetUserStatus')) {
      response.end(JSON.stringify(email ? { userStatus: { email } } : {}));
    } else {
      response.end(JSON.stringify({ response: { groups, ...(email && { email }) } }));
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  const hub = join(directory, `hub_${port}.json`);
  const transcriptDirectory = join(process.env.ANTIGRAVITY_HOME, 'brain', 'smoke-conversation', '.system_generated', 'logs');
  const transcript = join(transcriptDirectory, 'transcript.jsonl');
  const reading = () => messages.findLast(message =>
    message.type === 'quotas:profile' && message.snapshot.provider === 'antigravity')?.snapshot;
  try {
    await mkdir(directory, { recursive: true });
    await mkdir(transcriptDirectory, { recursive: true });
    await writeFile(transcript, [
      JSON.stringify({ type: 'USER_INPUT', content: 'Review usage for reader@example.test' }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 3000, cache_read_tokens: 2000, context_window_size: 10000 }),
    ].join('\n'));
    await writeFile(hub, JSON.stringify({ pid: process.pid, httpPort: port, csrfToken: 'smoke-token' }));
    let { antigravity } = await refreshProfiles();
    // A settings-triggered refresh can already be in progress when the fixture becomes available.
    if (!antigravity.context || !antigravity.windows?.length) ({ antigravity } = await refreshProfiles());
    assert.deepEqual(antigravity.windows.map(window => [window.pool, window.usedPercent]), [['gemini', 40], ['claude-gpt', 80]]);
    assert.equal(antigravity.context.active.usedPercent, 50);
    assert.doesNotMatch(JSON.stringify(antigravity), /reader@example/);
    assert.deepEqual(reading(), { ...antigravity, pace: reading()?.pace });
    console.log('AgentDeck published both quota pools from a local Antigravity fixture hub.');

    email = 'first-antigravity@example.test';
    const refresh = async () => (await vscode.commands.executeCommand('agentDeck.refreshAll'))
      .filter(card => card.provider === 'antigravity');
    let cards = await refresh();
    if (!cards.some(card => card.source === 'local-hub')) cards = await refresh();
    const [first] = cards;
    assert.equal(cards.length, 1);
    assert.equal(first.source, 'local-hub');
    assert.equal(first.isActive, true);
    assert.equal(reading().context.active.usedPercent, 50);

    const { AccountManager } = moduleAt(extension, 'extension', 'account-manager.js');
    const { createAccountVaultRegistry } = moduleAt(extension, 'runtime', 'accounts', 'registry.js');
    const details = [];
    const errors = [];
    let chosenEmail = 'second-antigravity@example.test';
    let prompts = 0;
    const manager = new AccountManager(createAccountVaultRegistry(), refresh, message => details.push(message), {
      showInformationMessage: async (_message, options, action) => {
        if (!options?.modal) return;
        assert.equal(action, 'Check Sign-in');
        email = chosenEmail;
        prompts++;
        return action;
      },
      showErrorMessage: async message => { errors.push(message); },
      showWarningMessage: async message => { errors.push(message); },
    });
    try {
      await manager.handle({ type: 'accounts:action', action: 'signInAntigravity', provider: 'antigravity' });
      await manager.handle({ type: 'accounts:read', provider: 'antigravity', requestId: randomUUID() });
      assert.equal(details.at(-1).accounts.length, 2);
      assert.deepEqual(details.at(-1).backups, []);
      assert.equal((await refresh()).find(card => card.accountId === first.accountId)?.source, 'cached-inactive');

      const target = { provider: 'antigravity', accountId: first.accountId };
      assert.equal(await manager.switchAccount(target), undefined);
      assert.match(errors.pop(), /Sign in to that account in Antigravity/);
      chosenEmail = 'first-antigravity@example.test';
      const switched = await manager.switchAccount(target);
      assert.equal(switched.changed, true);
      assert.equal(switched.account.accountId, first.accountId);
      assert.equal(prompts, 3);
      assert.deepEqual(errors, []);
      assert.doesNotMatch(JSON.stringify(details) + JSON.stringify(await refresh()), /antigravity@example|smoke-token/);
      console.log('AgentDeck guided and verified Antigravity sign-in and switching through the Accounts drawer.');
    } finally {
      manager.dispose();
    }
  } finally {
    await rm(hub, { force: true });
    await rm(transcript, { force: true });
    await new Promise(resolve => server.close(resolve));
  }
}

async function verifyUsageGrants(initial, messages) {
  const codex = vscode.workspace.getConfiguration('agentDeck.codex');
  const claude = vscode.workspace.getConfiguration('agentDeck.claudeCode');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(codex.get('fetchResetGrants'), false);
  assert.equal(claude.get('fetchUsageLimits'), false);
  const optIns = () => messages.findLast(message => message.type === 'quotas:optIns');
  assert.deepEqual(optIns(), { type: 'quotas:optIns', codexResetGrants: false, claudeUsageLimits: false });
  assert.equal(initial.codex.resetGrants, undefined);
  assert.equal(initial.claude.resetGrants, undefined);
  assert.ok(process.env.CODEX_HOME && process.env.CLAUDE_CONFIG_DIR, 'Use dedicated provider fixtures');
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  const codexAuth = join(process.env.CODEX_HOME, 'auth.json');
  const claudeAuth = join(process.env.CLAUDE_CONFIG_DIR, '.credentials.json');
  const originalFetch = global.fetch;
  const expiry = new Date(Date.now() + 2 * 3600_000).toISOString();
  await writeFile(codexAuth, JSON.stringify({ tokens: { access_token: 'fixture-codex-token' } }), { flag: 'wx' });
  await writeFile(claudeAuth, JSON.stringify({ claudeAiOauth: { accessToken: 'fixture-claude-token' } }), { flag: 'wx' });
  global.fetch = async (url, options) => {
    assert.equal(options.method, 'GET');
    if (url === 'https://chatgpt.com/backend-api/wham/rate-limit-reset-credits') {
      assert.equal(options.headers.Authorization, 'Bearer fixture-codex-token');
      return Response.json({ credits: [{ status: 'available', reset_type: 'codex_rate_limits', expires_at: expiry }] });
    }
    assert.equal(url, 'https://api.anthropic.com/api/oauth/usage?cedar_ember=1');
    assert.equal(options.headers.Authorization, 'Bearer fixture-claude-token');
    return Response.json({ seven_day: { utilization: 49, resets_at: expiry },
      cedar_ember: { eligible: true, grants: [{ type: 'weekly', resets_left: 2, ends_at: expiry }] } });
  };
  try {
    await codex.update('fetchResetGrants', true, target);
    await claude.update('fetchUsageLimits', true, target);
    await eventually(() => optIns()?.codexResetGrants && optIns()?.claudeUsageLimits);
    const { codex: codexReading, claude: claudeReading } = await eventually(async () => {
      const profiles = await refreshProfiles();
      return profiles.codex.resetGrants?.length && profiles.claude.resetGrants?.length && profiles;
    }, { attempts: 12, interval: 150, message: 'Opt-in grants were not published for both fixture accounts.' });
    assert.equal(codexReading.windows[0].usedPercent, 42);
    assert.deepEqual(codexReading.resetGrants, [{ kind: 'full', expiresAt: expiry, count: 1 }]);
    assert.equal(claudeReading.windows.find(window => window.kind === 'secondary').usedPercent, 49);
    assert.equal(claudeReading.windows.find(window => window.kind === 'primary').usedPercent, 65);
    assert.deepEqual(claudeReading.resetGrants, [{ kind: 'weekly', expiresAt: expiry, count: 2 }]);
    console.log('AgentDeck published opt-in Codex and Claude usage reset grants from fixtures.');
  } finally {
    await codex.update('fetchResetGrants', undefined, target);
    await claude.update('fetchUsageLimits', undefined, target);
    await eventually(() => optIns()?.codexResetGrants === false && optIns()?.claudeUsageLimits === false);
    await Promise.all([rm(codexAuth, { force: true }), rm(claudeAuth, { force: true })]);
    global.fetch = originalFetch;
  }
}

async function verifyCopilot(extension, messages) {
  const config = vscode.workspace.getConfiguration('agentDeck.copilot');
  const target = vscode.ConfigurationTarget.Global;
  assert.equal(config.inspect('enable').globalValue, false);
  const credentials = join(process.env.XDG_CONFIG_HOME, 'github-copilot');
  await mkdir(credentials, { recursive: true });
  const tokenPath = join(credentials, 'hosts.json');
  const token = 'fixture-copilot-local';
  await writeFile(tokenPath, JSON.stringify({ 'github.com': { oauth_token: token } }));
  const originalFetch = global.fetch;
  let requests = 0;
  let latest;
  let unexpectedAuth = false;
  global.fetch = async (url, options) => {
    if (url !== 'https://api.github.com/copilot_internal/user') return originalFetch(url, options);
    if (options.headers.Authorization !== 'Bearer ' + token) {
      unexpectedAuth = true;
      return new Response(null, { status: 401 });
    }
    requests++;
    return Response.json({
      quota_snapshots: { premium_interactions: { entitlement: 200, remaining: 150 } },
      quota_reset_date_utc: new Date(Date.now() + 60 * 60_000).toISOString(),
    });
  };
  try {
    await config.update('enable', true, target);
    const copilot = await eventually(async () => {
      const { copilot } = await refreshProfiles();
      latest = copilot?.status;
      return copilot?.status === 'available' && copilot;
    }, { attempts: 12, interval: 150, message: 'Copilot did not publish the fixture premium quota.' });
    assert.deepEqual(copilot.premium, { used: 50, limit: 200, unit: 'requests' });
    const message = messages.findLast(message => message.type === 'quotas:profile' && message.snapshot.provider === 'copilot');
    assert.deepEqual(message.snapshot.premium, copilot.premium);
    const before = requests;
    assert.ok(before > 0);
    const { CopilotQuotaCollector } = moduleAt(extension, 'runtime/quotas/copilot.js');
    const { CopilotAuth, readLocalCopilotToken } = moduleAt(extension, 'runtime/quotas/copilot-auth.js');
    const auth = new CopilotAuth([readLocalCopilotToken]);
    assert.deepEqual(await new CopilotQuotaCollector({ auth }).collect(), copilot);
    assert.equal(requests, before);
    console.log('AgentDeck published a fixture Copilot Premium reading through the quota dashboard.');
  } catch (error) {
    throw new Error(`Copilot smoke failed at status ${latest} after ${requests} fixture requests. Unexpected credential: ${unexpectedAuth}.`,
      { cause: error });
  } finally {
    await config.update('enable', false, target);
    global.fetch = originalFetch;
    await rm(tokenPath, { force: true });
  }
}

module.exports = { verifyAntigravity, verifyCopilot, verifyUsageGrants };
