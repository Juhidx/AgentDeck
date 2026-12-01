import { object } from '../files';

export function codexTokenClaims(token: unknown): Record<string, unknown> | undefined {
  if (typeof token !== 'string' || token.length > 16_384) return;
  const payload = token.split('.')[1];
  if (!payload) return;
  try {
    return object(JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')));
  } catch {
    // Opaque tokens carry no locally readable claims.
  }
}
