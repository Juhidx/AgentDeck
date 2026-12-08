import { access, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { providerForRoute, type RelayRoute } from '../../shared/relay';
import { ConfigFileMigrator } from '../config-migrator';
import { errorCode, type FileSnapshot, object, readSnapshot, RuntimeError } from '../files';
import { installedRuntime, launcherPath } from '../install';
import { agentDeckHome, antigravityConfigDirectory, claudeMcpConfigPath, copilotHome, kimiHome } from '../paths';
import { JsonMcpConfig } from './mcp-json';
import { CodexMcpConfig } from './mcp-toml';
import { defaultRelayAdapters } from './providers/registry';

type McpMode = 'plan' | 'apply' | 'remove';

interface McpPlan {
  path: string;
  changes: Array<{ name: RelayRoute; action: 'add' | 'replace' | 'remove' }>;
  legacy: RelayRoute[];
  retainedLegacy: RelayRoute[];
  conflicts: RelayRoute[];
  unavailable: RelayRoute[];
  backup?: string;
}

interface McpRemoval extends McpPlan {
  kind: 'mcp';
  driver: RelayRoute;
}

export interface McpConfigAdapter {
  path(): string;
  readonly registrationDefaults?: Readonly<Record<string, unknown>>;
  edit(snapshot: FileSnapshot, update: (servers: Record<string, unknown>) => void): string | undefined;
}

const configs: ReadonlyMap<RelayRoute, McpConfigAdapter> = new Map<RelayRoute, McpConfigAdapter>([
  ['codex', new CodexMcpConfig()],
  ['claude', new JsonMcpConfig(claudeMcpConfigPath, { type: 'stdio' })],
  ['agy', new JsonMcpConfig(() => join(antigravityConfigDirectory(), 'mcp_config.json'))],
  ['copilot', new JsonMcpConfig(() => join(copilotHome(), 'mcp-config.json'), { type: 'local', tools: ['*'] })],
  ['kimi', new JsonMcpConfig(() => join(kimiHome(), 'mcp.json'))],
]);
const routes: readonly RelayRoute[] = ['codex', 'claude', 'agy', 'copilot', 'kimi'];

export class McpMigrationService {
  constructor(
    private readonly registry = configs,
    private readonly migrator = new ConfigFileMigrator(() => join(agentDeckHome(), 'mcp-backups'), 'MCP'),
    private readonly adapters = defaultRelayAdapters,
  ) {}

  async configure(driver: RelayRoute, mode: McpMode, replaceLegacy = false): Promise<McpPlan> {
    const adapter = this.config(driver);
    const path = adapter.path();
    const home = agentDeckHome();
    const canonicalHome = await canonicalRuntimeHome(home);
    const launcher = launcherPath(canonicalHome);
    const launcherPaths = [launcher, launcherPath(home)].map(normalizePath);
    const runtime = mode === 'remove' ? null : await installedRuntime();
    if (mode === 'apply') {
      if (!runtime) throw new RuntimeError('Run agentdeck runtime install before applying MCP registrations.');
      await access(launcher).catch(() => { throw new RuntimeError('The launcher is missing. Run agentdeck runtime install.'); });
    }

    const execution = new Map(await Promise.all(
      routes.filter(route => mode !== 'remove' && route !== driver)
        .map(async route => [route, await this.adapters.forExecution(providerForRoute(route))] as const),
    ));
    const plan = (snapshot: FileSnapshot) => {
      const changes: McpPlan['changes'] = [];
      const legacy: RelayRoute[] = [];
      const retainedLegacy: RelayRoute[] = [];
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
          const frenemy = isFrenemyServer(entry, route);
          if (!execution.get(route)) {
            unavailable.push(route);
            if (frenemy) retainedLegacy.push(route);
            continue;
          }
          if (frenemy) {
            legacy.push(route);
            if (!replaceLegacy) continue;
          } else if (Object.hasOwn(servers, route) && !owned) {
            conflicts.push(route);
            continue;
          }
          const target = {
            ...adapter.registrationDefaults,
            ...object(entry),
            command: runtime?.node ?? process.execPath,
            args: [launcher, 'mcp', route],
          };
          if (owned && isDeepStrictEqual({ ...owned }, target)) continue;
          servers[route] = target;
          changes.push({ name: route, action: entry === undefined ? 'add' : 'replace' });
        }
      });
      if (mode === 'apply' && legacy.length && !replaceLegacy) {
        throw new RuntimeError('Legacy Frenemy servers are present. Preview with mcp plan and pass --replace-legacy for cutover.');
      }
      const result = { path, changes, legacy, retainedLegacy, conflicts, unavailable };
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

  async inspect(driver: RelayRoute) {
    const adapter = this.config(driver);
    const home = agentDeckHome();
    const canonicalHome = await canonicalRuntimeHome(home);
    const launcherPaths = [launcherPath(canonicalHome), launcherPath(home)].map(normalizePath);
    const registrations = { owned: 0, legacy: 0, conflicts: 0 };
    adapter.edit(await readSnapshot(adapter.path()), servers => {
      for (const route of routes) {
        if (route === driver || !Object.hasOwn(servers, route)) continue;
        const entry = servers[route];
        if (ownedServer(entry, launcherPaths, route)) registrations.owned++;
        else if (isFrenemyServer(entry, route)) registrations.legacy++;
        else registrations.conflicts++;
      }
    });
    return registrations;
  }

  async removeAll(onFailure: (driver: RelayRoute, error: unknown) => void): Promise<McpRemoval[]> {
    const removed: McpRemoval[] = [];
    for (const driver of this.registry.keys()) {
      try {
        const plan = await this.configure(driver, 'remove');
        if (plan.changes.length) removed.push({ ...plan, kind: 'mcp', driver });
      } catch (error) {
        onFailure(driver, error);
      }
    }
    return removed;
  }

  private config(driver: RelayRoute): McpConfigAdapter {
    const adapter = this.registry.get(driver);
    if (!adapter) throw new RuntimeError('MCP registration migration is unavailable for this driver.');
    return adapter;
  }
}

async function canonicalRuntimeHome(home: string): Promise<string> {
  return await realpath(home).catch(error => {
    if (errorCode(error) === 'ENOENT') return home;
    throw error;
  });
}

function normalizePath(path: string): string {
  return process.platform === 'win32' ? path.replaceAll('\\', '/').toLowerCase() : path;
}

function ownedServer(entry: unknown, launcherPaths: readonly string[], route: RelayRoute) {
  const record = object(entry);
  const args: unknown = record?.args;
  if (record && isLocalServer(record) && typeof record.command === 'string' && Array.isArray(args) &&
      args.length === 3 && typeof args[0] === 'string' &&
      launcherPaths.includes(normalizePath(args[0])) && args[1] === 'mcp' && args[2] === route) return record;
}

function isNode(command: unknown): boolean {
  return typeof command === 'string' && /(?:^|\/)node(?:js)?(?:\.exe)?$/i.test(normalizePath(command));
}

function isFrenemyServer(entry: unknown, route: RelayRoute): boolean {
  const record = object(entry);
  const args: unknown = record?.args;
  return record !== undefined && isLocalServer(record) && isNode(record.command) &&
    Array.isArray(args) && args.length === 1 && typeof args[0] === 'string' &&
    /^(?:[a-z]:)?\/.*\/frenemy\/[\w.-]+\/tools\/ask-(?:codex|claude|agy|copilot|kimi)-mcp\.mjs$/i.test(normalizePath(args[0])) &&
    normalizePath(args[0]).endsWith(`/ask-${route}-mcp.mjs`);
}

function isLocalServer(entry: Record<string, unknown>): boolean {
  return (entry.type === undefined || entry.type === 'stdio' || entry.type === 'local') &&
    entry.url === undefined && entry.serverUrl === undefined && entry.httpUrl === undefined;
}

export const defaultMcpMigrationService = new McpMigrationService();
