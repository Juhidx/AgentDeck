import { execFile } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { object, readBoundedFile } from '../files';

export type CopilotTokenSource = () => PromiseLike<string | undefined>;

const ghPositiveTtlMs = 5 * 60_000;
const ghInitialBackoffMs = 60_000;
const ghMaxBackoffMs = 15 * 60_000;

interface GhTokenCacheEntry {
  token: string | undefined;
  expiresAt: number;
  failures: number;
}

let ghTokenCache: GhTokenCacheEntry | undefined;
let ghTokenInFlight: Promise<string | undefined> | undefined;

export function invalidateGhTokenCache(): void {
  ghTokenCache = undefined;
}

export class CopilotAuth {
  constructor(private readonly sources: readonly CopilotTokenSource[] = [readGhToken, readLocalCopilotToken]) {}

  invalidate(): void {
    invalidateGhTokenCache();
  }

  async token(): Promise<string | undefined> {
    for (const source of this.sources) {
      try {
        const token = (await source())?.trim();
        if (token && /^[a-zA-Z0-9._-]{1,2048}$/.test(token)) return token;
      } catch {
        // A missing authentication provider should leave the next source available.
      }
    }
  }
}

export function readGhToken(clock = Date.now): Promise<string | undefined> {
  const now = clock();
  if (ghTokenCache && now < ghTokenCache.expiresAt) return Promise.resolve(ghTokenCache.token);
  if (ghTokenInFlight) return ghTokenInFlight;
  const run = new Promise<string | undefined>(resolve => {
    execFile(process.platform === 'win32' ? 'gh.exe' : 'gh', ['auth', 'token', '--hostname', 'github.com', '--no-refresh'], {
      cwd: homedir(), encoding: 'utf8', windowsHide: true, timeout: 3000, maxBuffer: 8 * 1024,
      env: { ...process.env, GH_PROMPT_DISABLED: '1', GH_DEBUG: '' },
    }, (error, stdout) => {
      const token = error ? undefined : stdout?.trim() || undefined;
      const doneAt = clock();
      if (token) {
        ghTokenCache = { token, expiresAt: doneAt + ghPositiveTtlMs, failures: 0 };
      } else {
        const failures = (ghTokenCache?.failures ?? 0) + 1;
        const backoff = Math.min(ghMaxBackoffMs, ghInitialBackoffMs * 2 ** (failures - 1));
        ghTokenCache = { token: undefined, expiresAt: doneAt + backoff, failures };
      }
      resolve(token);
    });
  }).finally(() => {
    if (ghTokenInFlight === run) ghTokenInFlight = undefined;
  });
  ghTokenInFlight = run;
  return run;
}

export async function readLocalCopilotToken(
  roots = [process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), process.env.LOCALAPPDATA].filter(root => root !== undefined),
): Promise<string | undefined> {
  for (const root of new Set(roots)) {
    for (const name of ['apps.json', 'hosts.json']) {
      const entries = await readConfig(join(root, 'github-copilot', name));
      if (!entries) continue;
      const exact = object(entries['github.com'])?.oauth_token;
      if (typeof exact === 'string' && exact.trim()) return exact;
      const tokens = new Set<string>();
      for (const [key, value] of Object.entries(entries)) {
        if (!/^github\.com:[a-z0-9._-]+$/i.test(key)) continue;
        const token = object(value)?.oauth_token;
        if (typeof token === 'string' && token.trim()) tokens.add(token.trim());
      }
      if (tokens.size === 1) return tokens.values().next().value;
      // Multiple stored accounts without an active account are ambiguous.
      if (tokens.size > 1) return;
    }
  }
}

async function readConfig(path: string): Promise<Record<string, unknown> | undefined> {
  const maxBytes = 256 * 1024;
  try {
    const { bytes } = await readBoundedFile(path, { maxBytes, whole: true });
    return object(JSON.parse(bytes.toString('utf8')));
  } catch {
    // Missing or malformed local authentication is equivalent to no saved login.
  }
}
