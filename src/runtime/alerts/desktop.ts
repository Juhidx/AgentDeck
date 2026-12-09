import { alertText } from '../../shared/alerts';
import { detachedCompanion } from '../detached-companion';
import { agentDeckHome } from '../paths';
import { DesktopSender, systemDesktopSender } from './desktop-senders';
import { claimAlert, finishAlert } from './router';

export async function queueDesktopAlert(id: string, home = agentDeckHome()): Promise<void> {
  try {
    if (await detachedCompanion.launch(home, ['deliver-alert', id])) return;
  } catch {
    // Missing runtime files or a failed spawn prevent desktop delivery.
  }
  await finishAlert(id, 'failed', home);
}

export async function deliverDesktopAlert(
  id: string,
  home = agentDeckHome(),
  sender: DesktopSender | undefined = systemDesktopSender,
): Promise<void> {
  const claimed = await claimAlert(id, home);
  if (!claimed) return;
  let delivery: 'sent' | 'failed' = 'failed';
  try {
    const { title, body } = alertText(claimed.alert.event);
    if (await sender?.send(title, body, claimed.sound)) delivery = 'sent';
  } catch {
    // Desktop services can be missing, disabled, or unavailable in the current session.
  }
  await finishAlert(id, delivery, home);
}
