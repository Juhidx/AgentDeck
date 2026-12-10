#!/usr/bin/env node
import { cliCommands } from './commands/registry';

async function main(args: string[]): Promise<void> {
  const [name, ...options] = args;
  if (!name || name === '--help' || name === '-h') {
    printHelp();
    return;
  }
  const command = cliCommands.get(name);
  if (!command || await command(options) === false) {
    process.stderr.write('Unknown arguments. Run agentdeck --help for usage.\n');
    process.exitCode = 2;
  }
}

function printHelp(): void {
  process.stdout.write([
    'Usage: agentdeck quotas [codex|claude|copilot|antigravity] [--refresh]',
    '       agentdeck quotas <codex|claude|antigravity> <--account <id>|--all-accounts> [--refresh]',
    '       agentdeck events | sessions | alerts | --version',
    '       agentdeck analytics --help',
    '       agentdeck mcp <codex|claude|agy|copilot|kimi>',
    '       agentdeck mcp <plan|apply> <codex|claude|agy|copilot|kimi> [--replace-legacy]',
    '       agentdeck mcp remove <driver> | agentdeck mcp rollback <driver> <backup-id>',
    '       agentdeck relay status <codex|claude|agy|copilot|kimi> [job-id] [working-directory]',
    '       agentdeck relay <cancel|recover> <codex|claude|agy|copilot|kimi> <job-id> [working-directory]',
    '       agentdeck relay stage <working-directory> <allowed-file> ...',
    '       agentdeck relay <inspect-stage|abandon-stage> <working-directory> <stage-id>',
    '       agentdeck relay apply-stage <working-directory> <stage-id> [--delete <allowed-file> ...]',
    '       agentdeck relay recover-stage <working-directory> <stage-id>',
    '       agentdeck claude-statusline [config]',
    '       agentdeck alerts settings [key=value ...]',
    '       agentdeck accounts list <codex|claude|antigravity>',
    '       agentdeck accounts diagnostics',
    '       agentdeck accounts sign-in codex [--label <label>]',
    '       agentdeck accounts import <codex|claude|antigravity> [--label <label>]',
    '       agentdeck accounts import-legacy codex <json-file>',
    '       agentdeck accounts switch <codex|claude> <account-id>',
    '       agentdeck accounts switch antigravity <account-id> (verify after sign-in)',
    '       agentdeck accounts backup <codex|claude> [--list]',
    '       agentdeck accounts restore <codex|claude> <backup-id>',
    '       agentdeck runtime <install|status|prepare-supervisor> (supervisor preparation is Windows-only)',
    '       agentdeck uninstall [--workspace <path>]',
    '       agentdeck hooks <plan|apply> <codex|claude|antigravity|cursor|kimi> [--replace-legacy]',
    '       agentdeck hooks remove <codex|claude|antigravity|cursor|kimi>',
    '       agentdeck hooks rollback <codex|claude|antigravity|cursor|kimi> <backup-id>',
    '       Antigravity and Cursor hook commands also accept --workspace <path>.',
  ].join('\n') + '\n');
}

void main(process.argv.slice(2)).catch(error => {
  const { RuntimeError, errorCodeSuffix } = require('./files') as typeof import('./files');
  const message = error instanceof RuntimeError ? error.message : `AgentDeck could not complete the command${errorCodeSuffix(error)}.`;
  process.stderr.write(`${message}\n`);
  process.exitCode = 1;
});
