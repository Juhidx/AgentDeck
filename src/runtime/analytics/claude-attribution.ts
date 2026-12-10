import type { ClaudeAttributedUsage, ClaudeBranchUsage, ClaudeIndexedUsage, ClaudeProjectAttribution,
  ClaudeWorkflowUsage } from '../../shared/analytics';

type UsageTotals = Pick<ClaudeAttributedUsage, 'tokens' | 'turns' | 'pricedTokens' | 'costUsd'>;
type WorkflowIdentity = NonNullable<ClaudeIndexedUsage['workflow']>;

export class ClaudeAttribution {
  private readonly workflowEvidence = new Map<string, WorkflowIdentity | null>();
  private readonly branches = new Map<string, ClaudeBranchUsage>();
  private readonly runs = new Map<string, { usage: ClaudeAttributedUsage; agents: Map<string, ClaudeAttributedUsage> }>();

  recordWorkflow(key: string, workflow: WorkflowIdentity | undefined): void {
    if (!workflow) return;
    // Copies may lack a workflow location. Conflicting native locations are ambiguous.
    const previous = this.workflowEvidence.get(key);
    if (previous === undefined) this.workflowEvidence.set(key, workflow);
    else if (previous && (previous.run !== workflow.run || previous.agent !== workflow.agent)) {
      this.workflowEvidence.set(key, null);
    }
  }

  add(key: string, usage: ClaudeIndexedUsage, totals: UsageTotals, project: ClaudeProjectAttribution | undefined): void {
    const { branch, observedAt } = usage;
    if (branch && project) {
      const current = this.branches.get(branch.handle) ?? {
        ...emptyRow(branch.handle, observedAt), label: branch.label, projectLabel: project.repository?.label ?? project.folderLabel,
      };
      addTotals(current, totals, observedAt);
      this.branches.set(branch.handle, current);
    }

    const workflow = this.workflowEvidence.get(key);
    if (!workflow) return;
    const run = this.runs.get(workflow.run) ?? {
      usage: emptyRow(workflow.run, observedAt), agents: new Map<string, ClaudeAttributedUsage>(),
    };
    const agent = run.agents.get(workflow.agent) ?? emptyRow(workflow.agent, observedAt);
    addTotals(run.usage, totals, observedAt);
    addTotals(agent, totals, observedAt);
    run.agents.set(workflow.agent, agent);
    this.runs.set(workflow.run, run);
  }

  rows(): { branchRows: ClaudeBranchUsage[]; workflowRows: ClaudeWorkflowUsage[] } {
    return {
      branchRows: [...this.branches.values()].sort(byRecentActivity),
      workflowRows: [...this.runs.values()].map(({ usage, agents }) =>
        ({ ...usage, agents: [...agents.values()].sort(byRecentActivity) })).sort(byRecentActivity),
    };
  }
}

function emptyRow(handle: string, observedAt: string): ClaudeAttributedUsage {
  return { handle, firstActiveAt: observedAt, lastActiveAt: observedAt, turns: 0, tokens: 0, pricedTokens: 0, costUsd: 0 };
}

function addTotals(row: ClaudeAttributedUsage, totals: UsageTotals, observedAt: string): void {
  row.turns += totals.turns;
  row.tokens += totals.tokens;
  row.pricedTokens += totals.pricedTokens;
  row.costUsd += totals.costUsd;
  if (observedAt < row.firstActiveAt) row.firstActiveAt = observedAt;
  if (observedAt > row.lastActiveAt) row.lastActiveAt = observedAt;
}

function byRecentActivity(left: ClaudeAttributedUsage, right: ClaudeAttributedUsage): number {
  return right.lastActiveAt.localeCompare(left.lastActiveAt) || left.handle.localeCompare(right.handle);
}
