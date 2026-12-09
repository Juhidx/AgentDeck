import { relayModelPattern, type RelayModelOverrides, type RelayProvider } from '../../../shared/relay';
import { RuntimeError } from '../../files';
import type { RelayMcpTool } from '../mcp-tool';

export abstract class RelayProviderAdapter {
  abstract readonly provider: RelayProvider;
  abstract readonly reasoningEfforts: readonly string[];
  /** Byte limits before the adapter adds its own prompt framing. */
  readonly maxPromptBytes?: number;
  readonly maxWritePromptBytes?: number;

  prepareWrite?(overrides: RelayModelOverrides, workspace: string): Promise<{ executable: string; args: string[] }>;
  supportsWrite?(): boolean | Promise<boolean>;
  framePrompt?(prompt: string, stage?: { allowedFiles: readonly string[] }): string;
  completedAnswer?(stdout: string): string | undefined;
  extraTools?(): readonly RelayMcpTool[];
  isEnabled?(): boolean | Promise<boolean>;
  cleanupRun?(directory: string, jobId: string): Promise<void>;

  async readyForRead(): Promise<boolean> {
    return await this.isEnabled?.() !== false;
  }

  async prepare(overrides: RelayModelOverrides, workspace = process.cwd()) {
    return this.prepareRead(this.validateOverrides(overrides), workspace);
  }

  protected abstract prepareRead(overrides: RelayModelOverrides, workspace: string): Promise<{ executable: string; args: string[] }>;

  protected validateOverrides({ model, reasoningEffort }: RelayModelOverrides): RelayModelOverrides {
    return readRelayOverrides(model, reasoningEffort, this.reasoningEfforts);
  }
}

export async function stagedWriteAvailability(adapter: Pick<RelayProviderAdapter, 'prepareWrite' | 'supportsWrite'>,
  supervisorSupportsWrites: boolean): Promise<'unsupported' | 'unavailable' | 'available'> {
  if (typeof adapter.prepareWrite !== 'function') return 'unsupported';
  if (!supervisorSupportsWrites) return 'unavailable';
  try {
    return await adapter.supportsWrite?.() === false ? 'unavailable' : 'available';
  } catch {
    // A provider write probe can fail while its read tools are still usable.
    return 'unavailable';
  }
}

export function readRelayOverrides(model: unknown, effort: unknown, efforts: readonly string[]): RelayModelOverrides {
  if ((model !== undefined && (typeof model !== 'string' || !relayModelPattern.test(model))) ||
      (effort !== undefined && (typeof effort !== 'string' || !efforts.includes(effort)))) {
    throw new RuntimeError('Invalid Relay model or reasoning effort.');
  }
  return { ...(model && { model }), ...(effort && { reasoningEffort: effort }) };
}
