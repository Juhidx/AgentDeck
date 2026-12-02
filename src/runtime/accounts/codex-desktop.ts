import { homedir } from 'node:os';
import { join } from 'node:path';
import { DesktopRestartMode } from '../../shared/accounts';
import { LockBusyError, withFileLock } from '../locks';
import { agentDeckHome, codexHome } from '../paths';
import { CodexDesktopSource, createCodexDesktopSource, DesktopRestartOutcome } from '../sources/codex-desktop';
import { accountDirectory } from './private-files';

type ConfirmRestart = (desktopRunning: boolean) => Promise<boolean>;

export class CodexDesktopRestart {
  constructor(
    private readonly home = agentDeckHome(),
    private readonly source: CodexDesktopSource | undefined = createCodexDesktopSource(),
    private readonly sharesProfile = usesDefaultCodexProfile,
  ) {}

  async afterSwitch(mode: DesktopRestartMode, confirm?: ConfirmRestart,
    stillCurrent: () => boolean | Promise<boolean> = () => true): Promise<DesktopRestartOutcome | undefined> {
    if (mode === 'off' || (mode === 'manual' && !confirm) || !(await stillCurrent())) return;
    const source = this.sharesProfile() ? this.source : undefined;
    const instance = await source?.find();
    if (!(await stillCurrent())) return;
    if (mode === 'manual' && !(await confirm?.(!!instance))) return;
    if (!source || !instance) return;

    await accountDirectory(this.home, ['accounts', 'codex'], true);
    try {
      return await withFileLock(join(this.home, 'accounts', 'codex', 'desktop-restart.lock'),
        async () => (await stillCurrent()) ? source.restart(instance) : undefined);
    } catch (error) {
      if (!(error instanceof LockBusyError)) throw error;
    }
  }
}

export function desktopRestartIssue(outcome: DesktopRestartOutcome | undefined): string | undefined {
  if (outcome === 'still-running') return 'The Codex desktop app stayed open. Quit and reopen it to use the current sign-in.';
  if (outcome === 'reopen-failed') return 'The Codex desktop app closed. Open it again to use the current sign-in.';
  if (outcome === 'unavailable') return 'AgentDeck could not restart the Codex desktop app. Quit and reopen it to use the current sign-in.';
}

function usesDefaultCodexProfile(): boolean {
  const defaultProfile = join(homedir(), '.codex');
  const profile = codexHome();
  return process.platform === 'win32' ? profile.toLowerCase() === defaultProfile.toLowerCase() : profile === defaultProfile;
}
