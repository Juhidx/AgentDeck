import { randomUUID } from 'node:crypto';
import { access, mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  errorCodeSuffix,
  FileSnapshot,
  fingerprint,
  hash,
  json,
  object,
  readSnapshot,
  RuntimeError,
  writeAtomically,
} from '../files';
import { installedRuntime, launcherPath } from '../install';
import { withFileLock } from '../locks';
import { agentDeckHome } from '../paths';
import { HookChange, HookMode, HookPlan, HookProvider, HookProviderAdapter } from './adapter';
import { defaultHookRegistry, HookProviderRegistry } from './registry';

export type { HookChange, HookMode, HookPlan };

interface PreparedHookUpdate {
  plan: HookPlan;
  before: FileSnapshot;
  content?: string;
}

/**
 * Coordinates safe hook planning, atomic cutover, backups, and rollback across all registered providers.
 */
export class HookMigrationService {
  constructor(private readonly registry: HookProviderRegistry = defaultHookRegistry) {}

  async configure(
    provider: HookProvider,
    mode: HookMode,
    replaceLegacy = false,
    workspace?: string,
  ): Promise<HookPlan> {
    const adapter = this.registry.get(provider);
    const path = adapter.configPath(workspace);
    await adapter.verifyWorkspace(workspace);
    if (mode === 'plan') return (await this.prepareUpdate(adapter, mode, replaceLegacy, path)).plan;
    if (mode === 'remove' && (await readSnapshot(path)).content === null) return { path, changes: [], legacy: [] };

    return withFileLock(`${path}.agentdeck.lock`, async () => {
      const update = await this.prepareUpdate(adapter, mode, replaceLegacy, path);
      if (mode === 'apply' && update.plan.legacy.length > 0 && !replaceLegacy) {
        throw new RuntimeError('Recognized legacy hooks are present. Preview with hooks plan and pass --replace-legacy for cutover.');
      }
      if (update.content === undefined) return update.plan;

      const backup = randomUUID();
      const directory = join(agentDeckHome(), 'hook-backups');
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeAtomically(join(directory, `${backup}.json`), json({
        path,
        before: update.before.content?.toString('base64') ?? null,
        mode: update.before.mode,
        after: hash(update.content),
      }), { createOnly: true });
      try {
        await this.replaceConfig(path, update.before, update.content, update.before.mode);
      } catch (error) {
        // The old file is intact when publish fails. Keep the backup for inspection.
        const detail = error instanceof RuntimeError ? ` ${error.message}` : '';
        throw new RuntimeError(`Hook config could not be updated${errorCodeSuffix(error)}. Backup ${backup}.${detail}`);
      }
      return { ...update.plan, backup };
    }, { retries: 5 });
  }

  async rollback(provider: HookProvider, id: string, workspace?: string): Promise<void> {
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new RuntimeError('Invalid hook backup ID.');
    const adapter = this.registry.get(provider);
    const path = adapter.configPath(workspace);
    await adapter.verifyWorkspace(workspace);
    const record = object(JSON.parse(await readFile(join(agentDeckHome(), 'hook-backups', `${id}.json`), 'utf8')));
    if (record?.path !== path || (record.before !== null && typeof record.before !== 'string') ||
        typeof record.after !== 'string' || typeof record.mode !== 'number' || !Number.isInteger(record.mode) ||
        record.mode < 0 || record.mode > 0o777) {
      throw new RuntimeError('Hook backup does not match the selected config.');
    }
    const content = record.before === null ? null : Buffer.from(record.before, 'base64');
    const mode = record.mode;
    await withFileLock(`${path}.agentdeck.lock`, async () => {
      const current = await readSnapshot(path);
      if (fingerprint(current) !== record.after) throw new RuntimeError('Hook config changed after this backup. Rollback was skipped.');
      await this.replaceConfig(path, current, content, mode);
    }, { retries: 5 });
  }

  private async prepareUpdate(
    adapter: HookProviderAdapter,
    mode: HookMode,
    replaceLegacy: boolean,
    path: string,
  ): Promise<PreparedHookUpdate> {
    const before = await readSnapshot(path);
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
    return update.content === undefined ? { plan, before } : { plan, before, content: update.content };
  }

  private async replaceConfig(
    path: string,
    before: FileSnapshot,
    next: string | Buffer | null,
    mode: number,
  ): Promise<void> {
    const confirm = async () => {
      const current = await readSnapshot(path);
      if (fingerprint(current) !== fingerprint(before) || current.mode !== before.mode) {
        throw new RuntimeError('Another program changed the hook config. Run the preview again.');
      }
    };
    if (next === null) {
      await confirm();
      await unlink(path);
    } else {
      await mkdir(dirname(path), { recursive: true, mode: 0o700 });
      await writeAtomically(path, next, { mode, createOnly: before.content === null, beforePublish: confirm });
    }
  }
}

export const defaultHookMigrationService = new HookMigrationService();

export async function removeInstalledHooks(workspaces: readonly string[] = []): Promise<HookPlan[]> {
  const adapters = defaultHookRegistry.list();
  for (const adapter of adapters.filter(candidate => candidate.supportsWorkspace)) {
    for (const workspace of workspaces) await adapter.verifyWorkspace(workspace);
  }
  const removed: HookPlan[] = [];
  for (const adapter of adapters) {
    const scopes = adapter.supportsWorkspace ? [undefined, ...workspaces] : [undefined];
    for (const workspace of scopes) {
      const result = await defaultHookMigrationService.configure(adapter.provider, 'remove', false, workspace);
      if (result.changes.length) removed.push(result);
    }
  }
  return removed;
}

export async function configureHooks(
  provider: HookProvider,
  mode: HookMode,
  replaceLegacy = false,
  workspace?: string,
): Promise<HookPlan> {
  return defaultHookMigrationService.configure(provider, mode, replaceLegacy, workspace);
}

export async function rollbackHooks(provider: HookProvider, id: string, workspace?: string): Promise<void> {
  return defaultHookMigrationService.rollback(provider, id, workspace);
}
