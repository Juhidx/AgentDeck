import { relayJobIdentifier } from '../../shared/events';
import { object, RuntimeError } from '../files';
import { type RelayRecoverTool, requireRelayController, workspaceArgument, workspaceProperty } from './job-tools';
import { maxStageFiles, maxStagePathBytes, stageDigestPattern } from './stage-files';
import type { StagedRelayWorkspaces } from './staged-workspaces';

const controls = {
  status: 'List stages or inspect one stage by ID. Returns file names and an apply review revision when available.',
  apply: 'Apply reviewed staged files after verifying the worker stopped. Windows only. Missing files require explicit delete_files.',
  abandon: 'Discard a stage and release its file claims. Attached stages require verified worker exit.',
  recover: 'Restore an interrupted stage apply by stage_id, or recover an orphaned Relay worker by job_id.',
} as const;

const jobIdentifier = { type: 'string', pattern: '^[a-f0-9]{16}$' };
type Control = keyof typeof controls;
type StageWorkspaceControls = Pick<StagedRelayWorkspaces, 'list' | 'inspect' | 'apply' | 'abandon' | 'recover'>;

/** Provides the same file-claim and worker checks as the standalone Relay commands. */
export class CrewStageTool {
  readonly definition;

  constructor(
    private readonly control: Control,
    private readonly stages: StageWorkspaceControls,
    private readonly jobRecovery: Pick<RelayRecoverTool, 'run'>,
    private readonly currentDirectory = () => process.cwd(),
    private readonly env = process.env,
  ) {
    this.definition = {
      name: `crew_job_${control}`,
      description: controls[control],
      inputSchema: {
        type: 'object',
        properties: {
          stage_id: jobIdentifier,
          working_directory: workspaceProperty,
          ...(control === 'recover' && { job_id: jobIdentifier }),
          ...(control === 'apply' && {
            delete_files: {
              type: 'array', maxItems: maxStageFiles, uniqueItems: true,
              items: { type: 'string', minLength: 1, maxLength: maxStagePathBytes },
            },
            review_revision: { type: 'string', pattern: stageDigestPattern.source,
              description: 'Optional revision from the reviewed stage status. A changed revision blocks apply.' },
          }),
        },
        ...(control === 'recover' && { oneOf: [{ required: ['stage_id'] }, { required: ['job_id'] }] }),
        ...((control === 'apply' || control === 'abandon') && { required: ['stage_id'] }),
        additionalProperties: false,
      },
      annotations: { readOnlyHint: control === 'status', destructiveHint: control !== 'status', openWorldHint: false },
    };
  }

  async run(input: unknown) {
    const args = input === undefined && this.control === 'status' ? {} : object(input);
    if (!args || Object.keys(args).some(key => !Object.hasOwn(this.definition.inputSchema.properties, key))) {
      throw new RuntimeError('Invalid Relay stage arguments.');
    }
    const { stage_id, job_id, working_directory, delete_files, review_revision } = args;
    const stageId = relayJobIdentifier(stage_id);
    if (stage_id !== undefined && !stageId) throw new RuntimeError('Invalid Relay stage ID.');
    const workspace = workspaceArgument(working_directory, this.currentDirectory);
    if (this.control === 'status') return stageId ? this.stages.inspect(workspace, stageId) : this.stages.list(workspace);
    requireRelayController(this.env);
    if (this.control === 'recover' && job_id !== undefined) {
      if (stageId) throw new RuntimeError('Provide only one Relay stage or job ID.');
      return this.jobRecovery.run({ job_id, working_directory: workspace });
    }
    if (!stageId) throw new RuntimeError('A Relay stage ID is required.');

    switch (this.control) {
      case 'apply': {
        if (review_revision !== undefined && (typeof review_revision !== 'string' || !stageDigestPattern.test(review_revision))) {
          throw new RuntimeError('Invalid Relay stage review revision.');
        }
        const approval = review_revision === undefined ? undefined : { reviewRevision: review_revision };
        return this.stages.apply(workspace, stageId, deletionPaths(delete_files), approval);
      }
      case 'abandon':
        return this.stages.abandon(workspace, stageId);
      case 'recover':
        return this.stages.recover(workspace, stageId);
    }
  }
}

function deletionPaths(value: unknown): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > maxStageFiles ||
      !value.every((path): path is string => typeof path === 'string' && path.length > 0 && Buffer.byteLength(path) <= maxStagePathBytes) ||
      new Set(value).size !== value.length) throw new RuntimeError('Invalid Relay deletion paths.');
  return value;
}
