import { access } from 'node:fs/promises';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { ConfigFileMigrator } from '../config-migrator';
import { FileSnapshot, readSnapshot, RuntimeError } from '../files';
import { installedRuntime, launcherPath } from '../install';
import { agentDeckHome } from '../paths';
import { HookChange, HookMode, HookPlan, HookProvider, HookProviderAdapter } from './adapter';
import { defaultHookRegistry, HookProviderRegistry } from './registry';

export type { HookChange, HookMode, HookPlan };

interface PreparedHookUpdate {
  result: HookPlan;
  content?: string;
}

/**
 * Coordinates safe hook planning, atomic cutover, backups, and rollback across all registered providers.
 */
export class HookMigrationService {
  constructor(
    private readonly registry: HookProviderRegistry = defaultHookRegistry,
    private readonly migrator = new ConfigFileMigrator(() => join(agentDeckHome(), 'hook-backups'), 'Hook'),
  ) {}

  async inspect(provider: HookProvider): Promise<{ configured: boolean; legacy: HookChange[] }> {
    const adapter = this.registry.get(provider);
    const path = adapter.configPath();
    await adapter.verifyWorkspace();
    const [snapshot, runtime] = await Promise.all([readSnapshot(path), installedRuntime().catch(() => null)]);
    const context = { snapshot, mode: 'plan' as const, replaceLegacy: false, node: runtime?.node ?? process.execPath,
      launcher: launcherPath() };
    const plan = adapter.planConfig(context);
    if (runtime || plan.notice) return { configured: !plan.changes.length && !plan.notice, legacy: plan.legacy };

    // Compare registrations by event and matcher when the Node path is unavailable. The adapter's
    // removal plan identifies owned launcher hooks independently of the executable in each entry.
    const owned = adapter.planConfig({ ...context, mode: 'remove' });
    const expected = adapter.planConfig({ ...context, snapshot: { ...snapshot, content: null } });
    const registrations = (changes: HookChange[]) => changes.filter(change => change.owner === 'AgentDeck')
      .map(({ event, matcher }) => JSON.stringify([event, matcher])).sort();
    const configured = isDeepStrictEqual(registrations(owned.changes), registrations(expected.changes));
    return { configured, legacy: plan.legacy };
  }

  async configure(
    provider: HookProvider,
    mode: HookMode,
    replaceLegacy = false,
    workspace?: string,
  ): Promise<HookPlan> {
    const adapter = this.registry.get(provider);
    const path = adapter.configPath(workspace);
    await adapter.verifyWorkspace(workspace);
    if (mode === 'plan') {
      return (await this.prepareUpdate(adapter, mode, replaceLegacy, await readSnapshot(path), path)).result;
    }
    if (mode === 'remove' && (await readSnapshot(path)).content === null) return { path, changes: [], legacy: [] };

    const { result, backup } = await this.migrator.update(path, async before => {
      const update = await this.prepareUpdate(adapter, mode, replaceLegacy, before, path);
      if (mode === 'apply' && update.result.legacy.length > 0 && !replaceLegacy) {
        throw new RuntimeError('Recognized legacy hooks are present. Preview with hooks plan and pass --replace-legacy for cutover.');
      }
      return update;
    });
    return backup === undefined ? result : { ...result, backup };
  }

  async rollback(provider: HookProvider, id: string, workspace?: string): Promise<void> {
    this.migrator.validateBackupId(id);
    const adapter = this.registry.get(provider);
    const path = adapter.configPath(workspace);
    await adapter.verifyWorkspace(workspace);
    await this.migrator.rollback(path, id);
  }

  async removeAll(
    workspaces: readonly string[] = [],
    onFailure?: (provider: HookProvider, error: unknown) => void,
  ): Promise<HookPlan[]> {
    const adapters = this.registry.list();
    for (const adapter of adapters.filter(candidate => candidate.supportsWorkspace)) {
      for (const workspace of workspaces) await adapter.verifyWorkspace(workspace);
    }
    const removed: HookPlan[] = [];
    for (const adapter of adapters) {
      const scopes = adapter.supportsWorkspace ? [undefined, ...workspaces] : [undefined];
      for (const workspace of scopes) {
        try {
          const result = await this.configure(adapter.provider, 'remove', false, workspace);
          if (result.changes.length) removed.push(result);
        } catch (error) {
          if (!onFailure) throw error;
          onFailure(adapter.provider, error);
        }
      }
    }
    return removed;
  }

  private async prepareUpdate(
    adapter: HookProviderAdapter,
    mode: HookMode,
    replaceLegacy: boolean,
    before: FileSnapshot,
    path: string,
  ): Promise<PreparedHookUpdate> {
    const launcher = launcherPath();
    const runtime = mode === 'remove' ? null : await installedRuntime();
    if (mode === 'apply') {
      if (!runtime) throw new RuntimeError('Run agentdeck runtime install before applying hooks.');
      await access(launcher).catch(() => { throw new RuntimeError('The launcher is missing. Run agentdeck runtime install.'); });
    }
    const node = runtime?.node ?? process.execPath;
    const update = adapter.planConfig({ snapshot: before, mode, replaceLegacy, node, launcher });
    const plan: HookPlan = { path, changes: update.changes, legacy: update.legacy };
    if (update.notice !== undefined) plan.notice = update.notice;
    return update.content === undefined ? { result: plan } : { result: plan, content: update.content };
  }
}

export const defaultHookMigrationService = new HookMigrationService();
