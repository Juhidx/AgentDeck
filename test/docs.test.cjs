'use strict';

const assert = require('node:assert/strict');
const { mkdir, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { analyzeDocs } = require('../scripts/check-docs.cjs');
const { tempDirectory } = require('./helpers/fixture.cjs');

async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const full = join(root, relativePath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
}

test('repository documentation passes link, Mermaid, and package/CLI parity checks', () => {
  const result = analyzeDocs();
  assert.ok(result.fileCount >= 10);
  assert.ok(result.diagramCount >= 10);
  assert.deepEqual(result.violations, []);
});

test('documentation analyzer detects broken links, file URLs, bad Mermaid, and package/CLI drift', async t => {
  const root = await tempDirectory(t, 'agentdeck-docs-');
  await writeFiles(root, {
    'package.json': JSON.stringify({
      contributes: {
        commands: [{ command: 'agentDeck.shipped', title: 'Shipped' }],
        configuration: { properties: { 'agentDeck.shippedSetting': { type: 'boolean' } } },
      },
    }),
    'src/runtime/cli.ts': 'function printHelp() { return "Usage: agentdeck known"; }\n',
    'src/runtime/commands/registry.ts': [
      'export const cliCommands = new Map([',
      "  ['known', async () => {}],",
      "  ['undocumented', async () => {}],",
      "  ['relay-secret', async () => {}],",
      ']);',
    ].join('\n'),
    'README.md': 'See [missing](docs/MISSING.md) and file:///tmp/local.md\n',
    'docs/ARCHITECTURE.md': [
      '### CLI Commands (`agentdeck` / `launcher.cjs`)',
      '| Command | Status | Purpose |',
      '| :--- | :--- | :--- |',
      '| `agentdeck known` | `[DONE]` | Known |',
      '',
      '### Master VS Code Commands (`package.json#contributes.commands`)',
      '| Command ID | Title | Milestone / Status | Purpose |',
      '| :--- | :--- | :--- | :--- |',
      '| `agentDeck.ghost` | Ghost | `[DONE]` | Missing from package.json |',
      '',
      '### VS Code Settings (`agentDeck.*`)',
      '| Setting Key | Status | Type | Default | Scope | Purpose |',
      '| :--- | :--- | :--- | :--- | :--- | :--- |',
      '| `agentDeck.shippedSetting` | Milestone F | `boolean` | `true` | application | Wrong status |',
      '| `agentDeck.ghostSetting` | `[DONE]` | `boolean` | `true` | application | Missing from package.json |',
      '',
      '```mermaid',
      'flowchart TD',
      '  subgraph A',
      '    X --> Y',
      '```',
    ].join('\n'),
  });

  const { violations } = analyzeDocs(root);
  assert.ok(violations.some(v => v.includes('missing path "docs/MISSING.md"')));
  assert.ok(violations.some(v => v.includes('local file:// URL')));
  assert.ok(violations.some(v => v.includes('unclosed subgraph')));
  assert.ok(violations.some(v => v.includes('Shipped command "agentDeck.shipped"')));
  assert.ok(violations.some(v => v.includes('Command "agentDeck.ghost"')));
  assert.ok(violations.some(v => v.includes('Shipped setting "agentDeck.shippedSetting"')));
  assert.ok(violations.some(v => v.includes('Setting "agentDeck.ghostSetting"')));
  assert.ok(violations.some(v => v.includes('CLI command "undocumented" from registry.ts is missing from src/runtime/cli.ts')));
  assert.ok(violations.some(v => v.includes('CLI command "undocumented" from registry.ts is missing from docs/ARCHITECTURE.md')));
  assert.ok(violations.some(v => v.includes('Internal launcher route "relay-secret"')));
});
