const assert = require('node:assert/strict');
const { readFile, readdir, stat, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout } = require('node:timers/promises');
const { formatAnalyticsCost, LiteLlmPricingCache, PricingCatalog, PricingOverrides } =
  require('../dist/runtime/analytics');
const { tempDirectory } = require('./helpers/fixture.cjs');

const strict = { mode: 'strict' };
const exact = { mode: 'exact' };
const catalogLimit = 16 * 1024 * 1024;

test('analytics pricing policies distinguish exact, strict, Claude estimates and amount heatmaps', () => {
  const catalog = new PricingCatalog(new PricingOverrides(JSON.stringify({
    'gpt-5.3-codex': { input: 2, output: 4 },
    'gateway/*': 'ignore',
    'gateway/special-*': { input: 7, output: 9 },
    'gateway/special-free': 0,
  })));
  assert.equal(catalog.resolve('gpt-5.3-codex', exact).price.input, 1.75);
  assert.equal(catalog.resolve('gpt-5.3-codex', strict).price.input, 2);
  assert.equal(catalog.resolve('gateway/special-free', strict).price.input, 0);
  assert.equal(catalog.resolve('gateway/special-paid', strict).price.input, 7);
  assert.deepEqual(catalog.resolve('gateway/other', strict), { source: 'ignored' });
  assert.equal(catalog.resolve('gateway/other', exact).source, 'unpriced');

  const unknown = 'claude-sonnet-future';
  const estimated = { mode: 'estimated', backend: 'anthropic' };
  const bedrock = { mode: 'estimated', backend: 'bedrock' };
  assert.equal(catalog.resolve(unknown, estimated).source, 'family');
  assert.equal(catalog.resolve(unknown, bedrock).price.output, 16.5);
  assert.ok(Math.abs(catalog.resolve('claude-sonnet-4-6', bedrock).price.cacheWrite1h - 6.6) < 1e-10);
  assert.equal(catalog.resolve(unknown, strict).source, 'unpriced');
  assert.equal(catalog.resolve(unknown, { mode: 'heatmap-estimate', provider: 'claude' }).source, 'unpriced');
  assert.equal(catalog.resolve('gpt-5.3-codex', { mode: 'heatmap-estimate', provider: 'codex' }).price.input, 1.75);
  assert.equal(catalog.resolve('gateway/special-paid', { mode: 'heatmap-estimate', provider: 'claude' }).price.input, 7);
  assert.equal(catalog.resolve('totally-unknown', estimated).source, 'unpriced');
  assert.equal(catalog.unresolvedClaudeModelCount, 1);

  assert.throws(() => catalog.updateOverrides('{"gateway/*":{"input":-1,"output":2}}'), /invalid/);
  assert.throws(() => new PricingOverrides('{"constructor":0}'), /invalid/);
  assert.throws(() => new PricingOverrides(' '.repeat(16 * 1024 + 1)), /16 KiB/);
  assert.equal(catalog.resolve('gpt-5.3-codex', strict).price.input, 2);
  assert.equal(formatAnalyticsCost(1.0907, 'EUR', 2, 'en-US'), '≈€1.00');
  assert.equal(formatAnalyticsCost(1.09, 'USD', 2, 'en-US'), '$1.09');
  for (const invalid of [NaN, Infinity, -Infinity, -0]) {
    assert.equal(formatAnalyticsCost(invalid, 'USD', 2, 'en-US'), '$0.00');
  }
});

test('manual LiteLLM refresh shares one request, persists validated rates and preserves cache on failure', async t => {
  const directory = join(await tempDirectory(t, 'AgentDeck pricing '), 'analytics');
  const path = join(directory, 'pricing-cache.json');
  let requests = 0;
  let mode = 'good';
  const store = new LiteLlmPricingCache(directory, async (url, options) => {
    requests++;
    assert.match(url, /^https:\/\/raw\.githubusercontent\.com\//);
    assert.equal(options.redirect, 'error');
    if (mode === 'large-header') return new Response('body', { headers: { 'content-length': String(catalogLimit + 1) } });
    if (mode === 'large-body') return new Response(new Uint8Array(catalogLimit + 1));
    if (mode === 'too-many-entries') {
      return Response.json(Object.fromEntries(Array.from({ length: 16_385 }, (_, index) =>
        ['model-' + index, { mode: 'chat', input_cost_per_token: 0, output_cost_per_token: 0 }])));
    }
    if (mode === 'invalid') return Response.json({ 'invalid-model': { mode: 'chat', input_cost_per_token: -1 } });
    const fixture = {
      'claude-sonnet-4-6': { mode: 'chat', input_cost_per_token: 0.000002, output_cost_per_token: 0.000004,
        cache_creation_input_token_cost_above_1hr: 0.000009 },
      'claude-3-opus-20240229': { mode: 'chat', input_cost_per_token: 0.00001, output_cost_per_token: 0.00002 },
      'embedding-model': { mode: 'embedding', input_cost_per_token: 0, output_cost_per_token: 0 },
    };
    const body = JSON.stringify(fixture);
    return new Response(body.padEnd(catalogLimit, ' '));
  });
  const catalog = new PricingCatalog(undefined, store);
  await catalog.load();
  await assert.rejects(stat(directory), { code: 'ENOENT' });
  assert.equal(requests, 0);
  const refresh = catalog.refreshLiteLlm();
  assert.equal(catalog.refreshLiteLlm(), refresh);
  assert.equal((await refresh).entryCount, 2);
  assert.equal(requests, 1);
  assert.equal(catalog.resolve('claude-sonnet-4-6', strict).price.cacheWrite1h, 9);
  assert.equal(catalog.resolve('claude-sonnet-4-6', exact).price.cacheWrite1h, 6);
  const bedrock = { mode: 'estimated', backend: 'bedrock' };
  assert.deepEqual(catalog.resolve('claude-sonnet-4-6', bedrock), {
    source: 'litellm', price: { input: 2.2, output: 4.4, cacheWrite1h: 9.9 },
  });
  assert.deepEqual(catalog.resolve('claude-3-opus-20240229', bedrock), {
    source: 'litellm', price: { input: 11, output: 22 },
  });
  assert.equal(catalog.resolve('embedding-model', strict).source, 'unpriced');

  const saved = await readFile(path, 'utf8');
  for (const failure of ['large-header', 'large-body', 'too-many-entries', 'invalid']) {
    mode = failure;
    await assert.rejects(catalog.refreshLiteLlm(), /exceeds 16 MiB|no usable/);
    assert.equal(await readFile(path, 'utf8'), saved);
    assert.equal(catalog.resolve('claude-sonnet-4-6', strict).source, 'litellm');
  }
  const reloaded = new PricingCatalog(undefined, store);
  await reloaded.load();
  assert.equal(reloaded.resolve('claude-sonnet-4-6', strict).source, 'litellm');
  await writeFile(path, '{bad');
  const recovered = new PricingCatalog(undefined, store);
  await recovered.load();
  assert.equal(recovered.resolve('claude-sonnet-4-6', strict).source, 'built-in');
  assert.equal((await readdir(directory)).filter(name => name.startsWith('pricing-cache.json.corrupt-')).length, 1);
});

test('LiteLLM refresh aborts a pending request at its deadline', async t => {
  const directory = await tempDirectory(t, 'AgentDeck pricing ');
  const cache = new LiteLlmPricingCache(directory, async (_url, { signal }) => {
    await setTimeout(10_000, undefined, { signal });
  }, 20);
  const catalog = new PricingCatalog(undefined, cache);
  await assert.rejects(catalog.refreshLiteLlm(), { name: 'AbortError' });
  assert.deepEqual(await readdir(directory), []);
});

test('built-in pricing covers current OpenAI, Gemini, and Claude 5.5 models including provider-qualified IDs and LiteLLM exact fallback', async t => {
  const directory = join(await tempDirectory(t, 'AgentDeck pricing models '), 'analytics');
  const store = new LiteLlmPricingCache(directory, async () => Response.json({
    'future-openai-model': { mode: 'chat', input_cost_per_token: 0.000003, output_cost_per_token: 0.000012 },
  }));
  const catalog = new PricingCatalog(new PricingOverrides(JSON.stringify({
    'future-openai-model': { input: 99, output: 99 },
  })), store);
  await catalog.refreshLiteLlm();

  for (const model of [
    'gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6-luna', 'codex-auto-review',
    'gemini-4-neon', 'gemini-4-hydrogen', 'gemini-pro-orchestrator-neon', 'gemini-3.8-flash',
    'claude-opus-5-5', 'claude-sonnet-5-5',
    'google/gemini-4-neon', 'anthropic/claude-opus-5-5', 'openai/gpt-6.3-astra',
  ]) {
    assert.equal(catalog.resolve(model, strict).source, 'built-in', `${model} should resolve in strict mode`);
    assert.equal(catalog.resolve(model, exact).source, 'built-in', `${model} should resolve in exact mode`);
  }

  assert.equal(catalog.resolve('google/gemini-4-neon', exact).price.input, 3);
  assert.equal(catalog.resolve('gpt-6.3-astra', exact).price.input, 8);
  assert.equal(catalog.resolve('claude-opus-5-5', exact).price.output, 20);
  assert.deepEqual(catalog.resolve('future-openai-model', exact), {
    source: 'litellm', price: { input: 3, output: 12 },
  });
  assert.equal(catalog.resolve('future-openai-model', strict).source, 'override');
});
