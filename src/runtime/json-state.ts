import { readSnapshot, quarantineCorruptFile, RuntimeError } from './files';

export class CorruptJsonStateError extends RuntimeError {
  constructor(message: string, readonly content: Buffer) {
    super(message);
  }
}

export function decodeJsonState<T>(content: Buffer, parse: (value: unknown) => T | undefined, message: string): T {
  let value: unknown;
  try {
    value = JSON.parse(content.toString('utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new CorruptJsonStateError(message, content);
  }
  const parsed = parse(value);
  if (parsed === undefined) throw new CorruptJsonStateError(message, content);
  return parsed;
}

export async function readJsonState<T>(path: string, parse: (value: unknown) => T | undefined,
  message: string, recover = false): Promise<T | undefined> {
  const { content } = await readSnapshot(path);
  if (content === null) return;
  try {
    return decodeJsonState(content, parse, message);
  } catch (error) {
    if (!recover || !(error instanceof CorruptJsonStateError)) throw error;
    await quarantineCorruptFile(path, error.content);
  }
}
