import { errorCodeSuffix, RuntimeError } from './files';
import { defaultHookMigrationService } from './hooks/config';
import { defaultMcpMigrationService } from './relay/mcp-migration';

/** Removes each owned registration independently, retaining the plans and backup IDs for successful files. */
export async function removeOwnedRegistrations(workspaces: readonly string[] = []) {
  const failures: string[] = [];
  const failure = (kind: 'Hook' | 'MCP', provider: string, error: unknown) => {
    const reason = error instanceof RuntimeError ? error.message : `Could not update the config${errorCodeSuffix(error)}.`;
    failures.push(`${kind} cleanup failed for ${provider}. ${reason}`);
  };
  // Invalid workspace arguments fail before either subsystem edits a config.
  const hooks = await defaultHookMigrationService.removeAll(workspaces,
    (provider, error) => failure('Hook', provider, error));
  const mcp = await defaultMcpMigrationService.removeAll((provider, error) => failure('MCP', provider, error));
  return { removed: [...hooks, ...mcp], failures };
}
