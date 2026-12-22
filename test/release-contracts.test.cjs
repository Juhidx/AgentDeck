const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const ts = require('typescript');
const { test } = require('node:test');
const { contributes } = require('../package.json');
const root = join(__dirname, '..');
const read = file => readFileSync(join(root, file), 'utf8');

test('The release manifest agrees with the documented command titles, defaults and scopes', () => {
  const rows = new Map(read('docs/ARCHITECTURE.md').split(/\r?\n/)
    .filter(line => line.startsWith('| `agentDeck.'))
    .map(line => line.split(/(?<!\\)\|/).slice(1).map(cell => cell.trim().replaceAll('`', '')))
    .map(([key, ...cells]) => [key, cells]));
  const differences = [];
  for (const { command, title } of contributes.commands) {
    if (rows.get(command)?.[0] !== title) differences.push([command, rows.get(command)?.[0], title]);
  }
  for (const [key, spec] of Object.entries(contributes.configuration.properties)) {
    const [, , value, scope] = rows.get(key) ?? [];
    if (scope !== spec.scope || value?.replaceAll('**', '').replaceAll("'", '"') !== JSON.stringify(spec.default)) {
      differences.push([key, value, scope, spec.default, spec.scope]);
    }
  }
  assert.deepEqual(differences, []);
});

test('Both RPC inventories cover the TypeScript message unions in their correct direction', () => {
  const program = ts.createProgram(['rpc', 'analytics-rpc'].map(name => join(root, 'src/shared', name + '.ts')),
    { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.Node16, skipLibCheck: true, types: [] });
  const checker = program.getTypeChecker();
  const ui = read('docs/UI-DESIGN.md');
  const differences = [];
  for (const [file, name, section] of [
    ['rpc', 'ExtensionToWebview', ui.split('**Extension → Webview:**')[1].split('\n')[0]],
    ['rpc', 'WebviewToExtension', ui.split('**Webview → Extension:**')[1].split('\n')[0]],
    ['analytics-rpc', 'AnalyticsExtensionToWebview', ui.split('#### Host → Explorer')[1].split('####')[0]],
    ['analytics-rpc', 'AnalyticsWebviewToExtension', ui.split('#### Explorer → Host')[1].split('###')[0]],
  ]) {
    const source = program.getSourceFile(join(root, 'src/shared', file + '.ts'));
    const alias = source.statements.find(node => ts.isTypeAliasDeclaration(node) && node.name.text === name);
    const union = checker.getTypeAtLocation(alias);
    const types = checker.getTypeOfSymbolAtLocation(union.getProperty('type'), alias);
    assert.ok(types.isUnion());
    const actual = types.types.map(item => item.value);
    const listed = [...section.matchAll(/`(ready|[a-z]+:[A-Za-z]+)`/g)].map(match => match[1]);
    const inbound = name.endsWith('ToExtension');
    const analytics = name.startsWith('Analytics');
    const dispatcher = read(inbound
      ? (analytics ? 'src/extension/analytics-panel.ts' : 'src/extension/dashboard.ts')
      : (analytics ? 'src/webview/analytics/explorer.ts' : 'src/webview/dashboard.ts'));
    const cases = text => new Set([...text.matchAll(/(?:case |=== )'([^']+)'/g)].map(match => match[1]));
    const handlers = cases(dispatcher);
    const parser = cases(source.text);
    for (const tag of actual) {
      if (!handlers.has(tag)) differences.push([name, 'handler', tag]);
      if (inbound && !parser.has(tag)) differences.push([name, 'parser', tag]);
    }
    for (const tag of actual) if (!listed.includes(tag)) differences.push([name, 'missing', tag]);
    for (const tag of listed) if (!actual.includes(tag)) differences.push([name, 'obsolete', tag]);
  }
  assert.deepEqual(differences, []);
});
