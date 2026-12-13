const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, writeFile } = require('node:fs/promises');
const { join } = require('node:path');
const { tempDirectory } = require('./helpers/fixture.cjs');
const { canonicalDirectory, folderLabel, repositoryRoot, workspaceLabel } = require('../dist/runtime/project-label');
const { defaultHookRegistry } = require('../dist/runtime/hooks/registry');

test('workspaceLabel resolves linked git worktrees and subdirectories to the parent repository name', async t => {
  const root = await tempDirectory(t, 'agentdeck-project-label-');
  const repo = join(root, 'UnrealGame');
  const subdir = join(repo, 'Source', 'Gameplay');
  const worktreeGitDir = join(repo, '.git', 'worktrees', 't3-worker-1');
  const worktree = join(root, 't3-worktrees', 'wt-combat-pass');
  const worktreeSubdir = join(worktree, 'Source', 'Combat');
  const unusualWorktree = join(root, 't3-worktrees', 'wt@feature#42');
  const unusualGitDir = join(repo, '.git', 'worktrees', 'wt-feature-42');
  const plainFolder = join(root, 'Standalone Notes');

  await mkdir(subdir, { recursive: true });
  await mkdir(worktreeGitDir, { recursive: true });
  await mkdir(worktreeSubdir, { recursive: true });
  await mkdir(unusualGitDir, { recursive: true });
  await mkdir(unusualWorktree, { recursive: true });
  await mkdir(plainFolder, { recursive: true });

  await writeFile(join(worktree, '.git'), `gitdir: ${worktreeGitDir}\n`);
  await writeFile(join(unusualWorktree, '.git'), `gitdir: ${unusualGitDir}\n`);

  assert.equal(repositoryRoot(worktree), canonicalDirectory(repo));
  assert.equal(workspaceLabel(repo), 'UnrealGame');
  assert.equal(workspaceLabel(subdir), 'UnrealGame');
  assert.equal(workspaceLabel(worktree), 'UnrealGame');
  assert.equal(workspaceLabel(worktreeSubdir), 'UnrealGame');
  assert.equal(workspaceLabel(unusualWorktree), 'UnrealGame');
  assert.equal(folderLabel(worktree), 'wt-combat-pass');
  assert.equal(folderLabel(unusualWorktree), undefined);
  assert.equal(workspaceLabel(plainFolder), 'Standalone Notes');

  // Verify hook adapters (Codex, Claude, Antigravity) propagate the resolved repository label.
  const antigravity = defaultHookRegistry.get('antigravity');
  const agyEvent = antigravity.normalizeEvent('PreInvocation', {
    hookEventName: 'PreInvocation',
    conversationId: 'traj-worktree-1',
    workspacePaths: [worktree],
  });
  assert.equal(agyEvent?.projectLabel, 'UnrealGame');

  const claude = defaultHookRegistry.get('claude');
  const claudeEvent = claude.normalizeEvent('UserPromptSubmit', {
    hook_event_name: 'UserPromptSubmit',
    session_id: 'claude-worktree-1',
    cwd: worktreeSubdir,
  });
  assert.equal(claudeEvent?.projectLabel, 'UnrealGame');
});

test('workspaceLabel keeps submodule roots separate and preserves fallbacks for non-local paths', async t => {
  const root = await tempDirectory(t, 'agentdeck-submodule-label-');
  const superRepo = join(root, 'SuperGame');
  const submodule = join(superRepo, 'Plugins', 'MeshGen');
  const moduleGitDir = join(superRepo, '.git', 'modules', 'Plugins', 'MeshGen');

  await mkdir(submodule, { recursive: true });
  await mkdir(moduleGitDir, { recursive: true });
  await writeFile(join(submodule, '.git'), `gitdir: ${moduleGitDir}\n`);

  assert.equal(workspaceLabel(submodule), 'MeshGen');
  assert.equal(workspaceLabel(join(root, 'DoesNotExist', 'MissingProject')), 'MissingProject');
  assert.equal(workspaceLabel('/foreign/posix/ExampleRepo'), 'ExampleRepo');
  assert.equal(workspaceLabel('\\\\server\\share\\NetworkRepo'), 'NetworkRepo');
  assert.equal(workspaceLabel('relative/path'), undefined);
});
