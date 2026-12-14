import type { AlertEvent } from '../shared/alerts.js';
import { PROVIDER_CATALOG, type LiveProvider } from '../shared/providers.js';
import { relayJobLabel } from '../shared/relay.js';
import type { LiveRow } from '../shared/rpc.js';

const eventNames: Readonly<Record<string, string>> = {
  sessionstart: 'Session started', sessionend: 'Session ended', userpromptsubmit: 'Prompt submitted', beforesubmitprompt: 'Prompt submitted',
  turnstarted: 'Turn started', preinvocation: 'Model invocation started',
  postinvocation: 'Model responded',
  posttooluse: 'Tool finished', posttoolusefailure: 'Tool failed',
  permissionrequest: 'Approval requested', permissionresult: 'Approval resolved',
  subagentstart: 'Subagent started', subagentstop: 'Subagent stopped', stop: 'Turn ended',
  stopfailure: 'Turn failed', interrupt: 'Turn interrupted', notification: 'Notification received',
  fleetqueued: 'Job queued', fleetrunning: 'Job running', fleetcancelling: 'Job cancelling',
  fleetdone: 'Job finished', fleetfailed: 'Job failed', fleetcancelled: 'Job cancelled',
  fleettimedout: 'Job timed out', fleetrunnerlost: 'Job runner lost',
};

export function providerDisplayName(provider: LiveProvider): string {
  return PROVIDER_CATALOG[provider].name;
}

export function textElement<K extends keyof HTMLElementTagNameMap>(tag: K, text: string, className?: string): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  el.textContent = text;
  if (className) el.className = className;
  return el;
}

export function timeElement(value: string): HTMLTimeElement {
  const time = new Date(value);
  const el = textElement('time', time.toLocaleString());
  el.dateTime = value;
  return el;
}

export function shortTime(value: string): string {
  return new Date(value).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
}

export function eventName(event: AlertEvent | LiveRow['last']): string {
  if (event.kind === 'relay.job') return relayJobLabel(event.status);
  if (event.kind === 'account.switched') {
    const action = event.reason === 'auto' ? 'Automatically switched' : 'Switched';
    const from = event.fromAccountLabel ? ` from “${event.fromAccountLabel}”` : '';
    return `${action}${from} to “${event.toAccountLabel}”`;
  }
  if (event.kind === 'quota.reset' || event.kind === 'quota.low') {
    const period = event.window === 'five-hour' ? '5-hour' : 'Weekly';
    const pool = event.pool && PROVIDER_CATALOG.antigravity.pools[event.pool];
    const window = pool ? `${pool} ${period}` : period;
    if (event.kind === 'quota.reset') return `${window} scheduled reset`;
    const remaining = Math.round((100 - event.usedPercent) * 10) / 10;
    return `${window} quota has ${remaining}% left`;
  }
  const source = event.sourceEvent?.toLowerCase();
  const sourceLabel = source && Object.hasOwn(eventNames, source) ? eventNames[source] : undefined;
  if (source?.startsWith('fleet') && sourceLabel) return sourceLabel;
  if (event.kind === 'agent.failed') return source === 'subagentstop' ? 'Subagent failed' : 'Turn failed';
  if (event.kind === 'agent.interrupted') return source === 'subagentstop' ? 'Subagent interrupted' : 'Turn interrupted';
  if (event.kind === 'agent.finished') return source === 'subagentstop' ? 'Subagent finished' : 'Turn finished';
  return sourceLabel ?? event.sourceEvent ?? 'Activity';
}

export function alertAction(event: AlertEvent): string {
  if (event.kind === 'agent.idle') return 'Possible idle session (inferred)';
  if (event.kind === 'agent.needsInput' && !event.sourceEvent) return 'Waiting for input';
  return eventName(event);
}
