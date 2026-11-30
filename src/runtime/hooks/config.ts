import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, readFile, unlink } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { errorCode, errorCodeSuffix, FileSnapshot, fingerprint, hash, json, object, readSnapshot, RuntimeError, writeAtomically } from '../files';
import { withFileLock } from '../locks';
import { installedRuntime, launcherPath } from '../install';
import { agentDeckHome } from '../paths';
import { planCursorConfig } from './cursor-config';
import { planKimiConfig } from './kimi-config';
import { HookProvider } from './events';
import { buildHandler, configPath, isOwnedHandler, legacyOwner, registrations } from './registration';

export type HookMode = 'plan' | 'apply' | 'remove';

export interface HookChange {
  action: 'add' | 'remove';
  event: string;
  matcher?: string;
  owner: 'AgentDeck' | 'Frenemy' | 'Notifier';
}

interface HookPlan {
  path: string;
  changes: HookChange[];
  legacy: HookChange[];
  notice?: string;
  backup?: string;
}

export async function configureHooks(provider: HookProvider, mode: HookMode, replaceLegacy = false, workspace?: string): Promise<HookPlan> {
  const path = configPath(provider, workspace);
  await verifyWorkspace(workspace);
  if (mode === 'plan') return (await planHooks(provider, mode, replaceLegacy, path)).plan;

  return withFileLock(`${path}.agentdeck.lock`, async () => {
    const update = await planHooks(provider, mode, replaceLegacy, path);
    if (mode === 'apply' && update.plan.legacy.length > 0 && !replaceLegacy) {
      throw new RuntimeError('Recognized legacy hooks are present. Preview with hooks plan and pass --replace-legacy for cutover.');
    }
    if (update.content === undefined) return update.plan;

    const backup = randomUUID();
    const directory = join(agentDeckHome(), 'hook-backups');
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeAtomically(join(directory, `${backup}.json`), json({
      path, before: update.before.content?.toString('base64') ?? null, mode: update.before.mode,
      after: hash(update.content),
    }), { createOnly: true });
    try {
      await replaceConfig(path, update.before, update.content, update.before.mode);
    } catch (error) {
      // The old file is intact when publish fails. Keep the backup for inspection.
      const detail = error instanceof RuntimeError ? ` ${error.message}` : '';
      throw new RuntimeError(`Hook config could not be updated${errorCodeSuffix(error)}. Backup ${backup}.${detail}`);
    }
    return { ...update.plan, backup };
  });
}

async function planHooks(provider: HookProvider, mode: HookMode, replaceLegacy: boolean, path: string): Promise<{
  plan: HookPlan;
  before: FileSnapshot;
  content?: string;
}> {
  const before = await readSnapshot(path);
  const launcher = launcherPath();
  const runtime = mode === 'remove' ? null : await installedRuntime();
  if (mode === 'apply') {
    if (!runtime) throw new RuntimeError('Run agentdeck runtime install before applying hooks.');
    await access(launcher).catch(() => { throw new RuntimeError('The launcher is missing. Run agentdeck runtime install.'); });
  }
  const node = runtime?.node ?? process.execPath;
  if (provider === 'kimi') {
    const { changes, legacy, content } = planKimiConfig(before.content?.toString('utf8') ?? '', mode, replaceLegacy, node, launcher);
    const plan: HookPlan = { path, changes, legacy };
    return content === undefined ? { plan, before } : { plan, before, content };
  }
  const document = parseConfig(before);
  if (provider === 'cursor') {
    const { changes, legacy, content } = planCursorConfig(document, mode, replaceLegacy, node, launcher);
    const plan: HookPlan = { path, changes, legacy };
    return content === undefined ? { plan, before } : { plan, before, content };
  }

  const oldHooks = object(document.hooks) ?? {};
  const hooks = { ...oldHooks };
  const specs = registrations(provider);
  const changes: HookChange[] = [];
  const legacy: HookChange[] = [];

  for (const event of new Set(specs.map(spec => spec.event))) {
    const next = existingGroups(oldHooks[event], event).flatMap(group => {
      const matcher = typeof group.matcher === 'string' ? { matcher: group.matcher } : {};
      const handlers = group.hooks.filter(handler => {
        const owned = isOwnedHandler(handler, provider, event, launcher);
        const previous = legacyOwner(handler, provider);
        if (previous) legacy.push({ action: 'remove', event, ...matcher, owner: previous });
        const removed = owned ? 'AgentDeck' : (replaceLegacy && mode !== 'remove' ? previous : undefined);
        if (removed) {
          changes.push({ action: 'remove', event, ...matcher, owner: removed });
          return false;
        }
        return true;
      });
      if (handlers.length === group.hooks.length) return [group];
      if (handlers.length === 0 && Object.keys(group).every(key => key === 'hooks' || key === 'matcher')) return [];
      return [{ ...group, hooks: handlers }];
    });

    if (mode !== 'remove') {
      for (const spec of specs.filter(spec => spec.event === event)) {
        const matcher = spec.matcher === undefined ? {} : { matcher: spec.matcher };
        next.push({ ...matcher, hooks: [buildHandler(provider, event, node, launcher)] });
        changes.push({ action: 'add', event, owner: 'AgentDeck', ...matcher });
      }
    }
    if (next.length > 0 || (Array.isArray(oldHooks[event]) && oldHooks[event].length === 0)) hooks[event] = next;
    else delete hooks[event];
  }

  const changed = json(hooks) !== json(oldHooks);
  const plan: HookPlan = { path, changes: changed ? changes : [], legacy };
  if (provider === 'codex' && changed && mode !== 'remove') {
    plan.notice = 'Open /hooks in Codex to review and trust new or changed definitions. Existing trust hashes are preserved.';
  }
  return changed ? { plan, before, content: json({ ...document, hooks }) } : { plan, before };
}

function parseConfig(snapshot: FileSnapshot): Record<string, unknown> {
  if (snapshot.content === null) return {};
  let document: Record<string, unknown> | undefined;
  try {
    document = object(JSON.parse(snapshot.content.toString('utf8').replace(/^\uFEFF/, '')));
  } catch {
    throw new RuntimeError('Hook config contains invalid JSON.');
  }
  if (!document || (Object.hasOwn(document, 'hooks') && !object(document.hooks))) {
    throw new RuntimeError('Hook config must be an object with an optional hooks object.');
  }
  return document;
}

function existingGroups(value: unknown, event: string): Array<Record<string, unknown> & { hooks: Array<Record<string, unknown>> }> {
  if (value === undefined) return [];
  const valid = Array.isArray(value) && value.every(entry => {
    const group = object(entry);
    return group && Array.isArray(group.hooks) && group.hooks.every(handler => object(handler) !== undefined);
  });
  if (!valid) throw new RuntimeError(`Hook groups for ${event} have an unsupported shape.`);
  return value;
}

export async function rollbackHooks(provider: HookProvider, id: string, workspace?: string): Promise<void> {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new RuntimeError('Invalid hook backup ID.');
  const path = configPath(provider, workspace);
  await verifyWorkspace(workspace);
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
    await replaceConfig(path, current, content, mode);
  });
}

async function verifyWorkspace(workspace: string | undefined): Promise<void> {
  if (workspace === undefined) return;
  const info = await lstat(workspace).catch(() => undefined);
  if (!info?.isDirectory()) throw new RuntimeError('The selected Cursor workspace must be an existing directory.');
  const cursorDirectory = await lstat(join(workspace, '.cursor')).catch(error => {
    if (errorCode(error) !== 'ENOENT') throw error;
  });
  if (cursorDirectory && !cursorDirectory.isDirectory()) throw new RuntimeError('The workspace .cursor path must be a directory.');
}

async function replaceConfig(path: string, before: FileSnapshot, next: string | Buffer | null, mode: number): Promise<void> {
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
