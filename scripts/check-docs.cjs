'use strict';

const fs = require('node:fs');
const path = require('node:path');

const defaultRoot = path.resolve(__dirname, '..');
const supportedMermaidStarts = [
  /^flowchart\s+(?:TB|TD|BT|RL|LR)\b/,
  /^graph\s+(?:TB|TD|BT|RL|LR)\b/,
  /^sequenceDiagram\b/,
  /^stateDiagram(?:-v2)?\b/,
  /^classDiagram\b/,
  /^erDiagram\b/,
  /^xychart-beta\b/,
];

function collectMarkdownFiles(root) {
  const results = [];
  const topEntries = fs.readdirSync(root, { withFileTypes: true });
  for (const entry of topEntries) {
    if (entry.isFile() && entry.name.endsWith('.md')) {
      results.push(path.join(root, entry.name));
    }
  }
  for (const dir of ['docs', 'research']) {
    const fullDir = path.join(root, dir);
    if (!fs.existsSync(fullDir)) continue;
    for (const entry of fs.readdirSync(fullDir, { withFileTypes: true })) {
      if (entry.isFile() && entry.name.endsWith('.md')) {
        results.push(path.join(fullDir, entry.name));
      }
    }
  }
  return results.sort();
}

function checkLinksAndMermaid(root, files, violations) {
  let diagramCount = 0;
  for (const file of files) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    const text = fs.readFileSync(file, 'utf8');
    const lines = text.split(/\r?\n/);
    let inFence = false;
    let fenceMarker = '';
    let mermaidStartLine = -1;
    let mermaidLines = [];

    for (let index = 0; index < lines.length; index++) {
      const line = lines[index];
      const fenceMatch = /^(`{3,})(.*)$/.exec(line.trim());
      if (fenceMatch) {
        const ticks = fenceMatch[1];
        const info = fenceMatch[2].trim();
        if (!inFence) {
          inFence = true;
          fenceMarker = ticks;
          if (info === 'mermaid') {
            mermaidStartLine = index + 1;
            mermaidLines = [];
          }
        } else if (ticks.length >= fenceMarker.length && info === '') {
          if (mermaidStartLine !== -1) {
            diagramCount++;
            validateMermaid(rel, mermaidStartLine, mermaidLines, violations);
            mermaidStartLine = -1;
            mermaidLines = [];
          }
          inFence = false;
          fenceMarker = '';
        }
        continue;
      }

      if (inFence) {
        if (mermaidStartLine !== -1) mermaidLines.push(line);
        continue;
      }

      if (/file:\/\//i.test(line)) {
        violations.push(`Link: ${rel}:${index + 1} contains a local file:// URL.`);
      }

      const stripped = line.replace(/`[^`]*`/g, '');
      const linkPattern = /!?\[[^\]]*\]\(([^)]+)\)/g;
      let match;
      while ((match = linkPattern.exec(stripped)) !== null) {
        const rawTarget = match[1].trim().split(/\s+/)[0];
        if (!rawTarget || /^(?:https?:|mailto:|#)/i.test(rawTarget)) continue;
        const targetPath = rawTarget.split('#')[0];
        if (!targetPath) continue;
        const resolved = path.resolve(path.dirname(file), decodeURIComponent(targetPath));
        if (!fs.existsSync(resolved)) {
          violations.push(`Link: ${rel}:${index + 1} references missing path "${rawTarget}".`);
        }
      }
    }

    if (inFence) {
      violations.push(`Markdown: ${rel} has an unclosed code fence.`);
    }
  }
  return diagramCount;
}

function validateMermaid(rel, startLine, lines, violations) {
  const first = lines.map(line => line.trim()).find(line => line.length > 0 && !line.startsWith('%%'));
  if (!first || !supportedMermaidStarts.some(pattern => pattern.test(first))) {
    violations.push(`Mermaid: ${rel}:${startLine} has unsupported or missing diagram header "${first ?? ''}".`);
    return;
  }
  if (/^(?:flowchart|graph)\b/.test(first)) {
    let subgraphs = 0;
    for (const raw of lines) {
      const trimmed = raw.trim();
      if (/^subgraph\b/.test(trimmed)) subgraphs++;
      else if (trimmed === 'end') subgraphs--;
      if (subgraphs < 0) {
        violations.push(`Mermaid: ${rel}:${startLine} has an unmatched "end" statement.`);
        return;
      }
    }
    if (subgraphs !== 0) {
      violations.push(`Mermaid: ${rel}:${startLine} has ${subgraphs} unclosed subgraph block(s).`);
    }
  }
}

function extractSection(text, heading) {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === heading);
  if (start === -1) return undefined;
  let end = lines.length;
  for (let index = start + 1; index < lines.length; index++) {
    if (/^#{2,3}\s/.test(lines[index])) {
      end = index;
      break;
    }
  }
  return lines.slice(start + 1, end).join('\n');
}

function parseStatusTable(sectionText, idColumn, statusColumn) {
  const entries = new Map();
  for (const rawLine of sectionText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || /^\|[\s:|-]+\|$/.test(line)) continue;
    const cells = line.slice(1, -1).split('|').map(cell => cell.trim());
    const idCell = cells[idColumn];
    const statusCell = cells[statusColumn];
    if (!idCell || !statusCell || !idCell.includes('`')) continue;
    const codeMatch = /`([^`]+)`/.exec(idCell);
    if (!codeMatch) continue;
    entries.set(codeMatch[1], statusCell);
  }
  return entries;
}

function checkArchitectureParity(root, violations) {
  const archPath = path.join(root, 'docs', 'ARCHITECTURE.md');
  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(archPath) || !fs.existsSync(pkgPath)) {
    violations.push('Parity: Missing docs/ARCHITECTURE.md or package.json.');
    return;
  }

  const arch = fs.readFileSync(archPath, 'utf8');
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

  const commandSection = extractSection(arch, '### Master VS Code Commands (`package.json#contributes.commands`)');
  if (!commandSection) {
    violations.push('Parity: docs/ARCHITECTURE.md is missing "### Master VS Code Commands" section.');
  } else {
    const docCommands = parseStatusTable(commandSection, 0, 2);
    const pkgCommands = new Set((pkg.contributes?.commands ?? []).map(entry => entry.command));
    for (const command of pkgCommands) {
      const status = docCommands.get(command);
      if (!status) {
        violations.push(`Parity: Shipped command "${command}" in package.json is missing from docs/ARCHITECTURE.md.`);
      } else if (!status.includes('[DONE]')) {
        violations.push(`Parity: Shipped command "${command}" in docs/ARCHITECTURE.md should be marked [DONE] (found "${status}").`);
      }
    }
    for (const [command, status] of docCommands) {
      if (status.includes('[DONE]') && !pkgCommands.has(command)) {
        violations.push(`Parity: Command "${command}" is marked [DONE] in docs/ARCHITECTURE.md but missing from package.json.`);
      }
    }
  }

  const settingSection = extractSection(arch, '### VS Code Settings (`agentDeck.*`)');
  if (!settingSection) {
    violations.push('Parity: docs/ARCHITECTURE.md is missing "### VS Code Settings (`agentDeck.*`)" section.');
  } else {
    const docSettings = parseStatusTable(settingSection, 0, 1);
    const pkgSettings = new Set(Object.keys(pkg.contributes?.configuration?.properties ?? {}));
    for (const setting of pkgSettings) {
      const status = docSettings.get(setting);
      if (!status) {
        violations.push(`Parity: Shipped setting "${setting}" in package.json is missing from docs/ARCHITECTURE.md.`);
      } else if (!status.includes('[DONE]')) {
        violations.push(`Parity: Shipped setting "${setting}" in docs/ARCHITECTURE.md should be marked [DONE] (found "${status}").`);
      }
    }
    for (const [setting, status] of docSettings) {
      if (status.includes('[DONE]') && !pkgSettings.has(setting)) {
        violations.push(`Parity: Setting "${setting}" is marked [DONE] in docs/ARCHITECTURE.md but missing from package.json.`);
      }
    }
  }

  const registryPath = path.join(root, 'src', 'runtime', 'commands', 'registry.ts');
  const cliPath = path.join(root, 'src', 'runtime', 'cli.ts');
  const cliSection = extractSection(arch, '### CLI Commands (`agentdeck` / `launcher.cjs`)');
  if (fs.existsSync(registryPath) && fs.existsSync(cliPath) && cliSection) {
    const registryText = fs.readFileSync(registryPath, 'utf8');
    const cliText = fs.readFileSync(cliPath, 'utf8');
    const commandPattern = /^\s*\[\s*'([a-z0-9-]+)'\s*,/gm;
    let match;
    while ((match = commandPattern.exec(registryText)) !== null) {
      const name = match[1];
      const internal = name === 'hook' || name === 'deliver-alert' || name === 'watch-quota-resets' || name.startsWith('relay-');
      if (internal) {
        if (!cliSection.includes(`\`${name}`)) {
          violations.push(`Parity: Internal launcher route "${name}" from registry.ts is missing from docs/ARCHITECTURE.md.`);
        }
      } else {
        if (!cliText.includes(name)) {
          violations.push(`Parity: CLI command "${name}" from registry.ts is missing from src/runtime/cli.ts help output.`);
        }
        if (!cliSection.includes(`agentdeck ${name}`) && !cliSection.includes(`\`agentdeck ${name}`)) {
          violations.push(`Parity: CLI command "${name}" from registry.ts is missing from docs/ARCHITECTURE.md.`);
        }
      }
    }
  }
}

function analyzeDocs(root = defaultRoot) {
  const files = collectMarkdownFiles(root);
  const violations = [];
  const diagramCount = checkLinksAndMermaid(root, files, violations);
  checkArchitectureParity(root, violations);
  return { fileCount: files.length, diagramCount, violations };
}

if (require.main === module) {
  const result = analyzeDocs();
  if (result.violations.length > 0) {
    process.stderr.write(`Documentation check failed with ${result.violations.length} violation(s):\n`);
    for (const violation of result.violations) {
      process.stderr.write(`  - ${violation}\n`);
    }
    process.exitCode = 1;
  } else {
    process.stdout.write(
      `Documentation check passed (${result.fileCount} markdown files, ${result.diagramCount} Mermaid diagrams, 0 violations).\n`,
    );
  }
}

module.exports = { analyzeDocs };
