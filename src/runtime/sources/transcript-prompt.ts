import { object, readBoundedFile } from '../files';

const maxTranscriptBytes = 512 * 1024;

export async function readTranscriptPrompt(
  path: string, extract: (record: Record<string, unknown> | undefined) => string | undefined,
): Promise<string | undefined> {
  const { bytes } = await readBoundedFile(path, { maxBytes: maxTranscriptBytes });
  for (const line of bytes.toString('utf8').split('\n')) {
    if (!line.includes('"user"') && !line.includes('"user_message"')) continue;
    try {
      const prompt = extract(object(JSON.parse(line)));
      if (prompt && userText(prompt)) return prompt;
    } catch {
      // A live writer can leave an incomplete JSON line at the end of the file.
    }
  }
}

export function promptContent(content: unknown, textType: string): string | undefined {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const part of content) {
      const block = object(part);
      if (block?.type === textType && typeof block.text === 'string' && userText(block.text)) return block.text;
    }
  }
}

export function userText(text: string): string | undefined {
  let prompt = text.trim();
  if (/^# AGENTS\.md\b/i.test(prompt)) {
    const instructions = /^# AGENTS\.md[^\n]*\n\s*<instructions>[\s\S]*?<\/instructions>/i.exec(prompt);
    if (!instructions) return;
    prompt = prompt.slice(instructions[0].length).trimStart();
  }
  const decorations = /^<(environment_context|user_instructions|system-reminder|ide_opened_file|ide_selection|permissions|collaboration_mode|local-command[-\w]*|command-name|command-message|task-notification)\b[^>]*>[\s\S]*?<\/\1>/i;
  for (let match = decorations.exec(prompt); match; match = decorations.exec(prompt)) prompt = prompt.slice(match[0].length).trimStart();
  if (/^<user_request>/i.test(prompt)) return /^<user_request>([\s\S]*?)<\/user_request>/i.exec(prompt)?.[1]?.trim();
  if (prompt && !prompt.startsWith('<')) return prompt;
}
