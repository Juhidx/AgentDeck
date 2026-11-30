import { alertCategory } from '../../shared/alerts';
import { storeEvent } from '../event-store';
import { normalizeHook, HookProvider } from './events';

export async function dispatchHook(provider: HookProvider, eventName: string): Promise<void> {
  // Codex's stop hooks require neutral JSON even when the event could not be recorded.
  if (provider === 'codex' && (eventName === 'Stop' || eventName === 'SubagentStop')) {
    process.stdout.write('{}\n');
  }
  if (process.stdin.isTTY) return;

  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > 4 * 1024 * 1024) return;
      chunks.push(bytes);
    }
    const event = normalizeHook(provider, eventName, JSON.parse(Buffer.concat(chunks).toString('utf8')));
    if (!event) return;
    await storeEvent(event);
    if (!alertCategory(event.kind)) return;
    const { routeAgentEvent } = require('../alerts/router') as typeof import('../alerts/router');
    const alert = await routeAgentEvent(event);
    if (alert?.delivery === 'queued') {
      const { queueDesktopAlert } = require('../alerts/desktop') as typeof import('../alerts/desktop');
      queueDesktopAlert(alert.id);
    }
  } catch {
    // Observation failures must leave the normal provider flow usable.
  }
}
