import { isDeepStrictEqual } from 'node:util';
import type { Node } from 'jsonc-parser';
import { type FileSnapshot, object, RuntimeError } from '../files';

/** Edits server fields in place so unrelated values retain their original JSON representation. */
export class JsonMcpConfig {
  constructor(
    readonly path: () => string,
    readonly registrationDefaults: Readonly<Record<string, unknown>> = {},
  ) {}

  edit(snapshot: FileSnapshot, update: (servers: Record<string, unknown>) => void): string | undefined {
    const text = snapshot.content?.toString('utf8') ?? '';
    const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
    const source = text.slice(bom.length);
    let candidate = source.trim() ? source : '{}\n';
    const document = readDocument(candidate);
    const original = object(document.mcpServers);
    if (Object.hasOwn(document, 'mcpServers') && !original) throw new RuntimeError('mcpServers must be a JSON object.');
    const servers: Record<string, unknown> = { ...original };
    update(servers);
    if (isDeepStrictEqual(servers, { ...original })) return;

    const { applyEdits, findNodeAtLocation, modify, parseTree } =
      require('../vendor/jsonc-parser/main') as typeof import('jsonc-parser');
    const root = parseTree(candidate);
    const table = root && findNodeAtLocation(root, ['mcpServers']);
    requireUniqueKeys(root);
    requireUniqueKeys(table);
    const formattingOptions = { insertSpaces: true, tabSize: 2, eol: source.includes('\r\n') ? '\r\n' : '\n' };
    const edit = (path: string[], value: unknown) => {
      candidate = applyEdits(candidate, modify(candidate, path, value, { formattingOptions }));
    };
    for (const name of new Set([...Object.keys(original ?? {}), ...Object.keys(servers)])) {
      const before = original?.[name];
      const after = servers[name];
      if (isDeepStrictEqual(before, after)) continue;
      const path = ['mcpServers', name];
      const previous = object(before);
      const next = object(after);
      if (table) requireUniqueKeys(findNodeAtLocation(table, [name]));
      if (previous && next) {
        for (const key of new Set([...Object.keys(previous), ...Object.keys(next)])) {
          if (!isDeepStrictEqual(previous[key], next[key])) edit([...path, key], next[key]);
        }
      } else {
        edit(path, after);
      }
    }
    const { mcpServers: actualServers, ...actualSettings } = readDocument(candidate);
    const { mcpServers: _previousServers, ...settings } = document;
    if (!isDeepStrictEqual(actualServers, servers) || !isDeepStrictEqual(actualSettings, settings)) {
      throw new RuntimeError('MCP entries could not be edited safely.');
    }
    return bom + candidate;
  }
}

function readDocument(text: string): Record<string, unknown> {
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    throw new RuntimeError('MCP config contains invalid JSON.');
  }
  const record = object(document);
  if (!record) throw new RuntimeError('MCP config must be a JSON object.');
  return record;
}

function requireUniqueKeys(node: Node | undefined): void {
  if (node?.type !== 'object') return;
  const entries = node.children ?? [];
  const keys = new Set(entries.map(property => property.children?.[0]?.value as unknown));
  if (keys.size !== entries.length) throw new RuntimeError('MCP config contains duplicate keys. Resolve them before applying changes.');
}
