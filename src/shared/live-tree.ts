import { LiveSession } from './sessions';

export interface LiveTreeNode {
  key: string;
  viaProvider?: LiveSession['provider'];
  children: LiveTreeNode[];
}

function sessionKey(provider: LiveSession['provider'], sessionId: string): string {
  return `${provider}:${sessionId}`;
}

export function liveWorkerTree(rows: readonly LiveSession[]): LiveTreeNode[] {
  const sessions = new Map(rows.map(row => [sessionKey(row.provider, row.sessionId), row]));
  const children = new Map<string, string[]>();
  const roots: string[] = [];
  for (const [key, row] of sessions) {
    const parent = row.parentSessionId && !row.detachedFromParent
      ? sessionKey(row.parentProvider ?? row.provider, row.parentSessionId) : undefined;
    if (!parent || parent === key || !sessions.has(parent)) {
      roots.push(key);
      continue;
    }
    const siblings = children.get(parent) ?? [];
    siblings.push(key);
    children.set(parent, siblings);
  }

  const visited = new Set<string>();
  const tree: LiveTreeNode[] = [];
  // Remaining sessions can occur in a cycle. Start one root per unvisited
  // component in source order so malformed lineage cannot hide any worker.
  for (const root of [...roots, ...sessions.keys()]) {
    const stack: Array<{ key: string; branch: LiveTreeNode[]; depth: number; viaProvider?: LiveSession['provider'] }> =
      [{ key: root, branch: tree, depth: 0 }];
    while (stack.length) {
      const { key, branch, depth, viaProvider } = stack.pop()!;
      if (visited.has(key)) continue;
      visited.add(key);
      const node: LiveTreeNode = { key, children: [] };
      if (viaProvider) node.viaProvider = viaProvider;
      branch.push(node);
      for (const child of [...(children.get(key) ?? [])].reverse()) {
        if (depth < 2) stack.push({ key: child, branch: node.children, depth: depth + 1 });
        else stack.push({ key: child, branch, depth, viaProvider: sessions.get(key)!.provider });
      }
    }
  }
  return tree;
}
