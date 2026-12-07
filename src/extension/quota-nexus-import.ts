import * as vscode from 'vscode';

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

  // The full marker also covers quota history. Keep it unset until that phase succeeds.
  await state.update(settingsImported, true);
}
