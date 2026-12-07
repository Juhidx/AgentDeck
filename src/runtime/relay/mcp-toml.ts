import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { type FileSnapshot, object, RuntimeError } from '../files';
import { codexHome } from '../paths';

const serverTable = /^\[\s*(?:mcp_servers|"mcp_servers"|'mcp_servers')\s*\.\s*(?:"([\w-]+)"|'([\w-]+)'|([\w-]+))(?=\s*[.\]])/;
const tableHeader = /^[ \t]*\[[^\r\n]+?\][ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/;

/** Rewrites selected Codex server tables and validates the entire resulting document before publication. */
export class CodexMcpConfig {
  path(): string {
    return join(codexHome(), 'config.toml');
  }

  edit(snapshot: FileSnapshot, update: (servers: Record<string, unknown>) => void): string | undefined {
    const text = snapshot.content?.toString('utf8') ?? '';
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    const source = text.slice(bom.length);
    const { parse, stringify } = require('../vendor/smol-toml') as {
      parse: (input: string, options: { integersAsBigInt: true }) => Record<string, unknown>;
      stringify: (document: Record<string, unknown>, options: { numbersAsFloat: true }) => string;
    };
    const read = (input: string) => parse(input, { integersAsBigInt: true });
    let document: Record<string, unknown>;
    try {
      document = read(source);
    } catch {
      throw new RuntimeError('Codex MCP config contains invalid TOML.');
    }

    const stored = document.mcp_servers;
    const original = object(stored);
    if (stored !== undefined && !original) throw new RuntimeError('Codex mcp_servers must be a table.');
    const servers: Record<string, unknown> = { ...original };
    update(servers);
    const names = new Set([...Object.keys(original ?? {}), ...Object.keys(servers)]);
    const changed = [...names].filter(name => !isDeepStrictEqual(original?.[name], servers[name]));
    if (!changed.length) return;

    const retained = omitTables(source, new Set(changed));
    const replacements = Object.fromEntries(changed.filter(name => Object.hasOwn(servers, name))
      .map(name => {
        // The TOML parser represents every table with a null prototype.
        const table = Object.assign(Object.create(null) as Record<string, unknown>, servers[name]);
        servers[name] = table;
        return [name, table];
      }));
    const newline = source.includes('\r\n') ? '\r\n' : '\n';
    const added = Object.keys(replacements).length ?
      stringify({ mcp_servers: replacements }, { numbersAsFloat: true }).replaceAll('\n', newline) : '';
    const boundary = retained && !retained.endsWith('\n') && added ? newline : '';
    const candidate = retained + boundary + added;

    try {
      const observed = read(candidate);
      const { mcp_servers: oldServers, ...unrelated } = document;
      const { mcp_servers: newServers, ...actualUnrelated } = observed;
      if (isDeepStrictEqual({ ...object(newServers) }, servers) && isDeepStrictEqual(actualUnrelated, unrelated)) {
        return bom + candidate;
      }
    } catch {
      // Unsupported layouts are left intact if a lossless table edit is unavailable.
    }
    throw new RuntimeError('Codex MCP entries could not be edited safely. Use separate [mcp_servers.<name>] tables.');
  }
}

function omitTables(source: string, names: ReadonlySet<string>): string {
  const headers = topLevelHeaders(source);
  let retained = '';
  let position = 0;
  for (const [index, header] of headers.entries()) {
    const match = serverTable.exec(header.line.trim());
    const name = match && (match[1] ?? match[2] ?? match[3]);
    if (!name || !names.has(name)) continue;
    const end = headers[index + 1]?.index ?? source.length;
    const section = source.slice(header.index, end);
    // Keep trailing comments and blank lines that may describe the next table.
    const lines = section.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    while (lines.length > 1 && /^[ \t]*(?:#[^\r\n]*)?(?:\r?\n)?$/.test(lines.at(-1)!)) lines.pop();
    retained += source.slice(position, header.index);
    position = header.index + lines.join('').length;
  }
  return retained + source.slice(position);
}

interface ValueContext {
  quote: '"' | "'" | undefined;
  multiline: boolean;
  depth: number;
}

function topLevelHeaders(source: string) {
  const headers: Array<{ index: number; line: string }> = [];
  const context: ValueContext = { quote: undefined, multiline: false, depth: 0 };
  for (const match of source.matchAll(/[^\n]*\n|[^\n]+$/g)) {
    const line = match[0];
    if (!context.quote && context.depth === 0 && tableHeader.test(line)) headers.push({ index: match.index, line });
    scanValueContext(line, context);
  }
  return headers;
}

// The TOML parser already validated the document. Track only the value
// boundaries needed to distinguish a real header from text inside a value.
function scanValueContext(line: string, context: ValueContext): void {
  const tokens = /"+|'+|[\\#[\]{}]/g;
  let match: RegExpExecArray | null;
  while ((match = tokens.exec(line)) !== null) {
    const token = match[0];
    if (context.quote) {
      if (token === '\\' && context.quote === '"') tokens.lastIndex++;
      else if (token[0] === context.quote && (!context.multiline || token.length >= 3)) {
        context.quote = undefined;
        context.multiline = false;
      }
      continue;
    }
    if (token === '#') return;
    if (token === '[' || token === '{') context.depth++;
    else if (token === ']' || token === '}') context.depth--;
    else if ((token[0] === '"' || token[0] === "'") && (token.length === 1 || (token.length >= 3 && token.length < 6))) {
      context.quote = token[0];
      context.multiline = token.length >= 3;
    }
  }
}
