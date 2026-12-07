import { redactCredentials } from '../private-text';

const ansiControlSequence = new RegExp(`${String.fromCharCode(27)}\\[[0-?]*[ -/]*[@-~]`, 'g');

export function sanitizeWorkerOutput(text: string): string {
  return redactCredentials(text.replace(ansiControlSequence, '')
    .replace(/[\p{Cc}\p{Cf}]/gu, char => /[\n\r\t]/.test(char) ? char : '')).trim();
}

export function formatWorkerOutput(text: string) {
  const characters = Array.from(sanitizeWorkerOutput(text));
  const limit = 16_384;
  return { output: characters.slice(0, limit).join(''), output_truncated: characters.length > limit };
}
