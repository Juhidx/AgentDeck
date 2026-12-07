'use strict';

const assert = require('node:assert/strict');
const { mkdir, writeFile } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { test } = require('node:test');
const { analyzeArchitecture } = require('../scripts/check-architecture.cjs');
const { tempDirectory } = require('./helpers/fixture.cjs');

async function writeFiles(root, files) {
  for (const [relativePath, content] of Object.entries(files)) {
    const full = join(root, relativePath);
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content, 'utf8');
  }
}

test('repository source tree satisfies all architectural boundaries, cycle checks, and reachability', () => {
  const result = analyzeArchitecture();
  assert.ok(result.fileCount > 50);
  assert.deepEqual(result.violations, []);
});

test('architecture analyzer detects layer violations, hot-path imports, cycles, and unreachable files', async t => {
  const root = await tempDirectory(t, 'agentdeck-arch-');
  await writeFiles(root, {
    'src/shared/bad.ts': "import { readFile } from 'node:fs/promises';\nimport { join } from 'path';\nexport const x = [readFile, join];\n",
    'src/runtime/cli.ts': [
      "import * as vscode from 'vscode';",
      "import { hook } from './hooks/sample';",
      "import { account } from './accounts/sample';",
      "import { a } from './cycle-a';",
      'export const run = [vscode, hook, account, a];',
    ].join('\n'),
    'src/runtime/hooks/sample.ts': "import { source } from '../sources/sample';\nexport const hook = source;\n",
    'src/runtime/sources/sample.ts': "import { quota } from '../quotas/sample';\nexport const source = quota;\n",
    'src/runtime/accounts/sample.ts': "import { quota } from '../quotas/sample';\nexport const account = quota;\n",
    'src/runtime/quotas/sample.ts': 'export const quota = 1;\n',
    'src/runtime/cycle-a.ts': "import { b } from './cycle-b';\nexport const a = b;\n",
    'src/runtime/cycle-b.ts': "import { a } from './cycle-a';\nexport const b = a;\n",
    'src/runtime/orphan.ts': 'export const unused = true;\n',
    'src/extension/extension.ts': "import { readFileSync } from 'node:fs';\nimport { x } from '../shared/bad';\nexport const activate = [readFileSync, x];\n",
  });

  const { violations } = analyzeArchitecture(root, ['src/extension/extension.ts', 'src/runtime/cli.ts']);
  assert.ok(violations.some(v => v.includes('src/shared/bad.ts must stay pure') && v.includes('"node:fs/promises"')));
  assert.ok(violations.some(v => v.includes('src/shared/bad.ts must stay pure') && v.includes('"path"')));
  assert.ok(violations.some(v => v.includes('src/runtime/cli.ts must stay independent of VS Code')));
  assert.ok(violations.some(v => v.includes('Hot-path: src/runtime/hooks/sample.ts')));
  assert.ok(violations.some(v => v.includes('src/extension/extension.ts must keep direct filesystem access in src/runtime')));
  assert.ok(violations.some(v => v.includes('Direction: src/runtime/accounts/sample.ts')));
  assert.ok(violations.some(v => v.includes('Direction: src/runtime/sources/sample.ts')));
  assert.ok(violations.some(v => v.includes('Cycle: src/runtime/cycle-a.ts -> src/runtime/cycle-b.ts -> src/runtime/cycle-a.ts')));
  assert.ok(violations.some(v => v.includes('Unreachable source file: src/runtime/orphan.ts')));
});

test('architecture analyzer allows type-only and lazy dynamic hook imports', async t => {
  const root = await tempDirectory(t, 'agentdeck-arch-ok-');
  await writeFiles(root, {
    'src/shared/types.ts': 'export interface Shared { id: string }\n',
    'src/runtime/sources/helper.ts': 'export function load(): string { return "ok"; }\n',
    'src/runtime/hooks/sample.ts': [
      "import type { load } from '../sources/helper';",
      "import type { Shared } from '../../shared/types';",
      'export function run(item: Shared): ReturnType<typeof load> {',
      "  const mod = require('../sources/helper') as { load: typeof load };",
      '  return item.id + mod.load();',
      '}',
    ].join('\n'),
    'src/runtime/cli.ts': "import { run } from './hooks/sample';\nexport const main = run;\n",
    'src/extension/extension.ts': "import type { Shared } from '../shared/types';\nexport const id = (s: Shared) => s.id;\n",
  });

  const { violations } = analyzeArchitecture(root, ['src/extension/extension.ts', 'src/runtime/cli.ts']);
  assert.deepEqual(violations, []);
});

test('architecture analyzer enforces both sides of the browser boundary at any depth', async t => {
  const root = await tempDirectory(t, 'agentdeck-arch-browser-');
  const files = {
    'src/webview/nested/component.ts': [
      "import type { Uri } from 'vscode';",
      "import 'node:fs';",
      "import('path');",
      "import '../../extension/extension.js';",
      "import '../../runtime/cli.js';",
      "import '../../shared/model.js';",
    ].join('\n'),
    'src/shared/model.ts': "export * from '../webview/nested/component.js';",
    'src/extension/extension.ts': "import '../webview/nested/component.js';",
    'src/runtime/cli.ts': "import('../webview/nested/component.js');",
  };
  await writeFiles(root, files);
  const result = analyzeArchitecture(root, Object.keys(files));
  const violations = result.violations.filter(violation => !violation.startsWith('Cycle:'));
  assert.equal(violations.length, 8, violations.join('\n'));
  for (const specifier of ['vscode', 'node:fs', 'path', '../../extension/extension.js', '../../runtime/cli.js']) {
    assert.ok(violations.some(violation => violation.includes(`dependency on "${specifier}"`)));
  }
  for (const path of Object.keys(files).slice(1)) {
    assert.ok(violations.some(violation => violation.startsWith(`Direction: ${path} cannot depend on src/webview`)));
  }
});
