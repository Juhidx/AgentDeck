import { access, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { providerForRoute, type RelayRoute } from '../../shared/relay';
import { ConfigFileMigrator } from '../config-migrator';
import { errorCode, type FileSnapshot, object, readSnapshot, RuntimeError } from '../files';
import { installedRuntime, launcherPath } from '../install';
import { agentDeckHome } from '../paths';
import { CodexMcpConfig } from './mcp-toml';
import { relayAdapters } from './provider-adapters';

type McpMode = 'plan' | 'apply' | 'remove';

export interface McpConfigAdapter {
  path(): string;
  edit(snapshot: FileSnapshot, update: (servers: Record<string, unknown>) => void): string | undefined;
}

const configs: ReadonlyMap<RelayRoute, McpConfigAdapter> = new Map([['codex', new CodexMcpConfig()]]);
const routes: readonly RelayRoute[] = ['codex', 'claude', 'agy', 'copilot', 'kimi'];

export class McpMigrationService {
  constructor(
    private readonly registry = configs,
    private readonly migrator = new ConfigFileMigrator(() => join(agentDeckHome(), 'mcp-backups'), 'MCP'),
  ) {}

  async configure(driver: RelayRoute, mode: McpMode, replaceLegacy = false) {
    const adapter = this.config(driver);
    const path = adapter.path();
    const home = agentDeckHome();
    const canonicalHome = await realpath(home).catch(error => {
      if (errorCode(error) === 'ENOENT') return home;
      throw error;
    });
    const launcher = launcherPath(canonicalHome);
    const launcherPaths = [launcher, launcherPath(home)].map(normalizePath);
    const runtime = mode === 'remove' ? null : await installedRuntime();
    if (mode === 'apply') {
      if (!runtime) throw new RuntimeError('Run agentdeck runtime install before applying MCP registrations.');
      await access(launcher).catch(() => { throw new RuntimeError('The launcher is missing. Run agentdeck runtime install.'); });
    }

    const plan = (snapshot: FileSnapshot) => {
      const changes: Array<{ name: RelayRoute; action: 'add' | 'replace' | 'remove' }> = [];
      const legacy: RelayRoute[] = [];
      const conflicts: RelayRoute[] = [];
      const unavailable: RelayRoute[] = [];
      const content = adapter.edit(snapshot, servers => {
        for (const route of routes) {
          const entry = servers[route];
          const owned = ownedServer(entry, launcherPaths, route);
          if (mode === 'remove') {
            if (owned) {
              delete servers[route];
              changes.push({ name: route, action: 'remove' });
            }
            continue;
          }
          if (route === driver) continue;
          if (!relayAdapters.has(providerForRoute(route))) {
            unavailable.push(route);
            continue;
          }
          if (owned && owned.command === (runtime?.node ?? process.execPath)) continue;
          if (isFrenemyServer(entry, route)) {
            legacy.push(route);
            if (!replaceLegacy) continue;
          } else if (Object.hasOwn(servers, route) && !owned) {
            conflicts.push(route);
            continue;
          }
          servers[route] = {
            ...object(entry),
            command: runtime?.node ?? process.execPath,
            args: [launcher, 'mcp', route],
          };
          changes.push({ name: route, action: entry === undefined ? 'add' : 'replace' });
        }
      });
      if (mode === 'apply' && legacy.length && !replaceLegacy) {
        throw new RuntimeError('Legacy Frenemy servers are present. Preview with mcp plan and pass --replace-legacy for cutover.');
      }
      const result = { path, changes, legacy, conflicts, unavailable };
      return content === undefined ? { result } : { result, content };
    };

    if (mode === 'plan') return plan(await readSnapshot(path)).result;
    if (mode === 'remove') {
      const snapshot = await readSnapshot(path);
      if (snapshot.content === null) return plan(snapshot).result;
    }
    const { result, backup } = await this.migrator.update(path, async snapshot => plan(snapshot));
    return backup === undefined ? result : { ...result, backup };
  }

  async rollback(driver: RelayRoute, id: string): Promise<void> {
    await this.migrator.rollback(this.config(driver).path(), id);
  }

  private config(driver: RelayRoute): McpConfigAdapter {
    const adapter = this.registry.get(driver);
    if (!adapter) throw new RuntimeError('MCP registration migration is unavailable for this driver.');
    return adapter;
  }
}

function normalizePath(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function ownedServer(entry: unknown, launcherPaths: readonly string[], route: RelayRoute) {
  const record = object(entry);
  const args: unknown = record?.args;
  if (typeof record?.command === 'string' && Array.isArray(args) && args.length === 3 && typeof args[0] === 'string' &&
      launcherPaths.includes(normalizePath(args[0])) && args[1] === 'mcp' && args[2] === route) return record;
}

function isNode(command: unknown): boolean {
  return typeof command === 'string' && /(?:^|\/)node(?:js)?(?:\.exe)?$/i.test(normalizePath(command));
}

function isFrenemyServer(entry: unknown, route: RelayRoute): boolean {
  const record = object(entry);
  const args: unknown = record?.args;
  return isNode(record?.command) && Array.isArray(args) && args.length === 1 && typeof args[0] === 'string' &&
    /^(?:[a-z]:)?\/.*\/frenemy\/[\w.-]+\/tools\/ask-(?:codex|claude|agy|copilot|kimi)-mcp\.mjs$/i.test(normalizePath(args[0])) &&
    normalizePath(args[0]).endsWith(`/ask-${route}-mcp.mjs`);
}

export const defaultMcpMigrationService = new McpMigrationService();
