import { isRelayRoute, providerForRoute } from '../../shared/relay';
import { DurableRelayJobs } from '../relay/durable-jobs';
import { RelayCancelTool, RelayRecoverTool } from '../relay/job-tools';
import { RelayStatusTool } from '../relay/status';
import { print } from './output';

export async function runRelayCommand([mode, route, jobId, workspace, ...extra]: string[]): Promise<void | false> {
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
