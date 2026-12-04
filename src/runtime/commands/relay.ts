import { isRelayRoute, providerForRoute } from '../../shared/relay';
import { DurableRelayJobs } from '../relay/durable-jobs';
import { RelayCancelTool, RelayRecoverTool } from '../relay/job-tools';
import { RelayStatusTool } from '../relay/status';
import { StagedRelayWorkspaces } from '../relay/staged-workspaces';
import { print } from './output';

export async function runRelayCommand(options: string[]): Promise<void | false> {
  const [mode, route, jobId, workspace, ...extra] = options;
  if (mode === 'stage' || mode === 'inspect-stage' || mode === 'abandon-stage') {
    return runStageCommand(mode, options.slice(1));
  }
  if (!isRelayRoute(route) || extra.length) return false;
  const input = { job_id: jobId, working_directory: workspace };
  if (mode === 'status') return print(await new RelayStatusTool(route).run(input));
  if (!jobId || (mode !== 'cancel' && mode !== 'recover')) return false;

  const provider = providerForRoute(route);
  const jobs = new DurableRelayJobs();
  if (mode === 'cancel') return print(await new RelayCancelTool(route, provider, jobs).run(input));

  const result = await new RelayRecoverTool(provider, jobs).run(input);
  print(result);
  if (result.outcome === 'blocked') process.exitCode = 1;
}

async function runStageCommand(mode: 'stage' | 'inspect-stage' | 'abandon-stage', [workspace, ...args]: string[]) {
  if (!workspace || !args.length) return false;
  const stages = new StagedRelayWorkspaces();
  if (mode === 'stage') return print(await stages.prepare(workspace, args));
  const [id] = args;
  if (!id || args.length !== 1) return false;
  if (mode === 'inspect-stage') {
    const result = await stages.inspect(workspace, id);
    print(result);
    if (result.status === 'scope_rejected' || result.status === 'drift_blocked') process.exitCode = 1;
    return;
  }
  const result = await stages.abandon(workspace, id);
  print(result);
  if (result.status === 'blocked') process.exitCode = 1;
}
