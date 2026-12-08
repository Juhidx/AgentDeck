import { dirname, isAbsolute, join } from 'node:path';
import * as vscode from 'vscode';
import { sweepStaleArtifacts } from '../runtime/artifact-cleanup';
import { mergeQuotaNexusHistory } from '../runtime/quota-nexus-history';
import { quotaNexusSnapshotName, readQuotaNexusHistory, UnreadableQuotaNexusSource } from '../runtime/quota-nexus-state';

const settingsImported = 'agentDeck.quotaNexusSettingsImported';
const migrationCompleted = 'agentDeck.quotaNexusImported';

type SettingsWorkspace = Pick<typeof vscode.workspace, 'getConfiguration'>;
type MigrationState = Pick<vscode.Memento, 'get' | 'update'>;
type SettingValue = boolean | number | string;

const sharedBooleanSettings = [
  'refresh.pauseWhenUnfocused',
  'statusBar.show',
  'antigravity.enable',
  'claudeCode.fetchUsageLimits',
  'copilot.enable',
];

const sharedChoices = [
  { key: 'display.percentMode', values: ['used', 'left'] },
  { key: 'statusBar.format', values: ['descriptive', 'compact', 'minimal'] },
  { key: 'contextWindow.display', values: ['auto', 'antigravity', 'claudeCode', 'codex', 'all', 'off'] },
];

export async function importQuotaNexusSettings(state: MigrationState, workspace: SettingsWorkspace = vscode.workspace): Promise<void> {
  if (state.get<boolean>(migrationCompleted) || state.get<boolean>(settingsImported)) return;

  const legacy = workspace.getConfiguration('quotaNexus');
  const globalValue = (key: string) => legacy.inspect<unknown>(key)?.globalValue;
  const writeIfUnset = async (key: string, value: SettingValue) => {
    // VS Code configuration objects represent a snapshot. Re-read before each write.
    const target = workspace.getConfiguration('agentDeck');
    const setting = target.inspect<SettingValue>(key);
    if (setting && setting.globalValue === undefined) await target.update(key, value, vscode.ConfigurationTarget.Global);
  };

  for (const key of sharedBooleanSettings) {
    const value = globalValue(key);
    if (typeof value === 'boolean') await writeIfUnset(key, value);
  }
  for (const { key, values } of sharedChoices) {
    const value = globalValue(key);
    if (typeof value === 'string' && values.includes(value)) await writeIfUnset(key, value);
  }
  const interval = globalValue('refresh.activeInterval');
  if (typeof interval === 'number' && Number.isSafeInteger(interval) && interval >= 30_000 && interval <= 300_000) {
    await writeIfUnset('refresh.activeIntervalMs', interval);
  }

  await state.update(settingsImported, true);
}

export async function importQuotaNexusHistory(context: Pick<vscode.ExtensionContext, 'globalState' | 'globalStorageUri'>,
  report: (message: string) => void): Promise<void> {
  const { globalState, globalStorageUri } = context;
  if ((globalStorageUri.scheme !== 'file' && globalStorageUri.scheme !== 'vscode-userdata') || globalStorageUri.authority) return;
  const scratchRoot = globalStorageUri.with({ scheme: 'file' }).fsPath;
  if (!isAbsolute(scratchRoot)) return;
  await sweepStaleArtifacts(scratchRoot, quotaNexusSnapshotName, 'directory').catch(() => undefined);
  if (globalState.get<boolean>(migrationCompleted) || !globalState.get<boolean>(settingsImported)) return;

  const profile = dirname(scratchRoot);
  const history = await readQuotaNexusHistory(join(profile, 'state.vscdb'), vscode.env.appRoot, scratchRoot).catch((error: unknown) => {
    if (!(error instanceof UnreadableQuotaNexusSource)) throw error;
    report(`Quota Nexus history import skipped. ${error.message}`);
  });
  await mergeQuotaNexusHistory(history, profile);
  await globalState.update(migrationCompleted, true);
}
