'use strict';

const { existsSync, readdirSync, readFileSync, statSync } = require('node:fs');
const { isBuiltin } = require('node:module');
const { dirname, join, relative, resolve } = require('node:path');
const ts = require('typescript');

const defaultRoot = resolve(__dirname, '..');

const DEFAULT_ENTRYPOINTS = [
  'src/extension/extension.ts',
  'src/webview/dashboard.ts',
  'src/webview/analytics/analytics.ts',
  'src/runtime/cli.ts',
  'src/runtime/companion-dispatch.ts',
  'src/runtime/launcher.ts',
  // H1 exposes a standalone library before H2 wires it into the CLI.
  'src/runtime/analytics/index.ts',
  'src/runtime/analytics/worker.ts',
];

function toPosix(projectRoot, filePath) {
  return relative(projectRoot, filePath).split('\\').join('/');
}

function collectSourceFiles(directory) {
  if (!existsSync(directory)) return [];
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      files.push(full);
    }
  }
  return files.sort();
}

function resolveLocalModule(projectRoot, fromFile, specifier) {
  if (!specifier.startsWith('.')) return undefined;
  const base = resolve(dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.mts`,
    `${base}.cts`,
    join(base, 'index.ts'),
  ];
  if (base.endsWith('.js')) {
    candidates.unshift(`${base.slice(0, -3)}.ts`);
  }
  for (const candidate of candidates) {
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      return toPosix(projectRoot, candidate);
    }
  }
  return undefined;
}

function isTypeOnlyImportDeclaration(node) {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (bindings && ts.isNamedImports(bindings) && bindings.elements.length > 0) {
    return bindings.elements.every(element => element.isTypeOnly);
  }
  return false;
}

function extractEdges(projectRoot, filePath) {
  const text = readFileSync(filePath, 'utf8');
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const edges = [];

  function record(specifier, kind, typeOnly) {
    const target = resolveLocalModule(projectRoot, filePath, specifier);
    edges.push({ specifier, target, kind, typeOnly });
  }

  function visit(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      record(node.moduleSpecifier.text, 'static', isTypeOnlyImportDeclaration(node));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const typeOnly = Boolean(node.isTypeOnly) || (
        node.exportClause && ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.length > 0 &&
        node.exportClause.elements.every(element => element.isTypeOnly)
      );
      record(node.moduleSpecifier.text, 'static', typeOnly);
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) &&
        ts.isStringLiteral(node.moduleReference.expression)) {
      record(node.moduleReference.expression.text, 'static', Boolean(node.isTypeOnly));
    } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        record(node.arguments[0].text, 'dynamic', false);
      } else if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        record(node.arguments[0].text, 'dynamic', false);
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return edges;
}

function checkBoundaries(from, edges, violations) {
  for (const edge of edges) {
    const { specifier, target, kind, typeOnly } = edge;

    if (from.startsWith('src/webview/') && (specifier === 'vscode' || specifier.startsWith('node:') ||
        isBuiltin(specifier) || target?.startsWith('src/runtime/') || target?.startsWith('src/extension/'))) {
      violations.push(`Boundary: ${from} must stay browser-only (forbidden ${kind} dependency on "${specifier}").`);
    }

    if (/^src\/(shared|runtime|extension)\//.test(from) && target?.startsWith('src/webview/')) {
      violations.push(`Direction: ${from} cannot depend on src/webview (${target}).`);
    }

    if (from.startsWith('src/shared/')) {
      if (specifier === 'vscode' || specifier.startsWith('node:') || isBuiltin(specifier) ||
          (target && (target.startsWith('src/runtime/') || target.startsWith('src/extension/')))) {
        violations.push(`Boundary: ${from} must stay pure (forbidden ${kind} dependency on "${specifier}").`);
      }
    }

    if (from.startsWith('src/runtime/')) {
      if (specifier === 'vscode' || (target && target.startsWith('src/extension/'))) {
        violations.push(`Boundary: ${from} must stay independent of VS Code (forbidden ${kind} dependency on "${specifier}").`);
      }
    }

    if (from.startsWith('src/runtime/hooks/') && kind === 'static' && !typeOnly) {
      if (specifier === 'node:http' || specifier === 'node:https' || (target && target.startsWith('src/runtime/sources/'))) {
        violations.push(`Hot-path: ${from} must lazy-load "${specifier}" instead of statically importing it.`);
      }
    }

    if (from.startsWith('src/extension/') && !typeOnly) {
      if (specifier === 'node:fs' || specifier === 'node:fs/promises' || specifier === 'fs' || specifier === 'fs/promises') {
        violations.push(`Boundary: ${from} must keep direct filesystem access in src/runtime (found "${specifier}").`);
      }
    }

    if (from.startsWith('src/runtime/accounts/') && target && target.startsWith('src/runtime/quotas/')) {
      violations.push(`Direction: ${from} cannot depend on src/runtime/quotas (${target}).`);
    }

    if (from.startsWith('src/runtime/sources/') && target && target.startsWith('src/runtime/quotas/')) {
      violations.push(`Direction: ${from} cannot depend on src/runtime/quotas (${target}).`);
    }

    if (from.startsWith('src/runtime/alerts/') && target && target.startsWith('src/runtime/accounts/')) {
      violations.push(`Direction: ${from} cannot depend on src/runtime/accounts (${target}).`);
    }
  }
}

function findCycles(graph) {
  const visited = new Set();
  const stack = [];
  const onStack = new Set();
  const cycles = [];
  const seenCycles = new Set();

  function dfs(node) {
    visited.add(node);
    stack.push(node);
    onStack.add(node);

    for (const next of graph.get(node) ?? []) {
      if (!visited.has(next)) {
        dfs(next);
      } else if (onStack.has(next)) {
        const start = stack.indexOf(next);
        const loop = stack.slice(start);
        const canonical = [...loop].sort().join('->');
        if (!seenCycles.has(canonical)) {
          seenCycles.add(canonical);
          cycles.push([...loop, next].join(' -> '));
        }
      }
    }

    stack.pop();
    onStack.delete(node);
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) dfs(node);
  }
  return cycles;
}

function subsystemOf(file) {
  const parts = file.split('/');
  // Track named runtime subpackages (accounts, alerts, commands, hooks, quotas, sources)
  // rather than collapsing top-level runtime utilities and entrypoints into one bucket.
  if (parts[0] === 'src' && parts[1] === 'runtime' && parts.length >= 4) {
    return `runtime/${parts[2]}`;
  }
  return undefined;
}

function findUnreachableFiles(allEdges, entrypoints) {
  const reachable = new Set();
  const queue = [];

  for (const entry of entrypoints) {
    if (allEdges.has(entry)) {
      reachable.add(entry);
      queue.push(entry);
    }
  }

  while (queue.length > 0) {
    const current = queue.shift();
    for (const edge of allEdges.get(current) ?? []) {
      if (edge.target && !reachable.has(edge.target)) {
        reachable.add(edge.target);
        queue.push(edge.target);
      }
    }
  }

  return [...allEdges.keys()].filter(file => !reachable.has(file)).sort();
}

function analyzeArchitecture(projectRoot = defaultRoot, entrypoints = DEFAULT_ENTRYPOINTS) {
  const files = collectSourceFiles(join(projectRoot, 'src'));
  const allEdges = new Map();
  const runtimeGraph = new Map();
  const subsystemGraph = new Map();
  const violations = [];

  for (const file of files) {
    const posix = toPosix(projectRoot, file);
    const edges = extractEdges(projectRoot, file);
    allEdges.set(posix, edges);
    const runtimeTargets = new Set();
    const fromSubsystem = subsystemOf(posix);
    if (fromSubsystem && !subsystemGraph.has(fromSubsystem)) subsystemGraph.set(fromSubsystem, new Set());
    for (const edge of edges) {
      if (edge.target && !edge.typeOnly) {
        runtimeTargets.add(edge.target);
        const toSubsystem = subsystemOf(edge.target);
        if (fromSubsystem && toSubsystem && fromSubsystem !== toSubsystem) {
          subsystemGraph.get(fromSubsystem).add(toSubsystem);
        }
      }
    }
    runtimeGraph.set(posix, [...runtimeTargets].sort());
    checkBoundaries(posix, edges, violations);
  }

  for (const cycle of findCycles(runtimeGraph)) {
    violations.push(`Cycle: ${cycle}`);
  }

  const normalizedSubsystems = new Map(
    [...subsystemGraph.entries()].sort(([a], [b]) => a.localeCompare(b))
      .map(([name, targets]) => [name, [...targets].sort()]),
  );
  for (const cycle of findCycles(normalizedSubsystems)) {
    violations.push(`Subsystem cycle: ${cycle}`);
  }

  for (const orphan of findUnreachableFiles(allEdges, entrypoints)) {
    violations.push(`Unreachable source file: ${orphan}`);
  }

  return { fileCount: files.length, violations };
}

if (require.main === module) {
  const { fileCount, violations } = analyzeArchitecture();
  if (violations.length > 0) {
    console.error(`Architecture check failed (${violations.length} issue${violations.length === 1 ? '' : 's'}):`);
    for (const violation of violations) console.error(`- ${violation}`);
    process.exit(1);
  }
  console.log(`Architecture check passed (${fileCount} TypeScript modules, 0 boundary violations, 0 cycles, 0 unreachable files).`);
}

module.exports = { analyzeArchitecture };
