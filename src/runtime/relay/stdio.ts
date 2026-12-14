import { TextDecoder } from 'node:util';
import { isRelayRoute, maxRelayPromptBytes, providerForRoute } from '../../shared/relay';
import { object, RuntimeError } from '../files';
import { runtimeVersion } from '../install';
import { activeAgyWorkspace, AgyWorkspaceReader } from './agy-read';
import { RelayConsultSlots, RelayConsultTool } from './consult';
import { activeCopilotNotifyJob, CopilotNotifyTool } from './copilot-notify';
import { RelayStatusTool } from './status';
import { DurableRelayJobs } from './durable-jobs';
import { RelayCancelTool, RelayRecoverTool, RelayStartTool, RelayWriteStartTool } from './job-tools';
import type { RelayMcpTool } from './mcp-tool';
import { stagedWriteAvailability } from './providers/adapter';
import { defaultRelayAdapters } from './providers/registry';
import { StageStopVerifier } from './stage-quiescence';
import { CrewStageTool } from './stage-tools';
import { StagedRelayWorkspaces } from './staged-workspaces';
import { createProcessSupervisor } from './supervisor-factory';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
// A one-byte character can become a six-byte JSON escape. Reserve room for
// the request envelope, workspace path, and optional arguments separately.
const maxFrameBytes = maxRelayPromptBytes * 6 + 64 * 1024;
const maxPendingResponses = 32;
const utf8 = new TextDecoder('utf-8', { fatal: true });

type RequestId = string | number;

function rpcError(id: RequestId | null, code: number, message: string) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

function rpcResult(id: RequestId, result: object) {
  return { jsonrpc: '2.0', id, result };
}

class RelayStdioSession {
  private phase: 'new' | 'initializing' | 'ready' = 'new';
  private readonly tools: Map<string, RelayMcpTool>;
  private readonly inFlightTools = new Map<RequestId, AbortController | undefined>();

  constructor(tools: RelayMcpTool[], private readonly version: string) {
    this.tools = new Map(tools.map(tool => [tool.definition.name, tool]));
    if (this.tools.size !== tools.length) throw new RuntimeError('Duplicate Relay tool names.');
  }

  disconnect() {
    for (const controller of this.inFlightTools.values()) controller?.abort();
  }

  async receive(frame: Buffer | null) {
    if (!frame) return rpcError(null, -32700, 'Message exceeds the supported size.');
    let message: unknown;
    try {
      message = JSON.parse(utf8.decode(frame));
    } catch {
      return rpcError(null, -32700, 'Invalid JSON.');
    }
    const request = object(message);
    const id = request?.id;
    if (typeof id !== 'string' && (typeof id !== 'number' || !Number.isSafeInteger(id)) && id !== undefined) {
      return rpcError(null, -32600, 'Invalid request ID.');
    }
    if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return rpcError(id ?? null, -32600, 'Invalid request.');
    }
    if (id === undefined) {
      if (request.method === 'notifications/initialized' && this.phase === 'initializing') this.phase = 'ready';
      if (request.method === 'notifications/cancelled') {
        const requestId = object(request.params)?.requestId;
        if (typeof requestId === 'string' || typeof requestId === 'number') this.inFlightTools.get(requestId)?.abort();
      }
      return;
    }
    if (this.inFlightTools.has(id)) return rpcError(null, -32600, 'This request ID is already in use.');
    if (request.params !== undefined && !object(request.params)) return rpcError(id, -32602, 'Invalid parameters.');
    if (request.method === 'ping') return rpcResult(id, {});
    if (request.method === 'initialize') return this.initialize(id, object(request.params));
    if (this.phase !== 'ready') return rpcError(id, -32002, 'The server is not initialized.');
    if (request.method === 'tools/list') return rpcResult(id, { tools: Array.from(this.tools.values(), tool => tool.definition) });
    if (request.method === 'tools/call') {
      const params = object(request.params);
      const tool = typeof params?.name === 'string' ? this.tools.get(params.name) : undefined;
      if (!tool) return rpcError(id, -32602, 'Unknown tool.');
      return this.callTool(id, tool, params?.arguments);
    }
    return rpcError(id, -32601, 'Unknown method.');
  }

  private async callTool(id: RequestId, tool: RelayMcpTool, args: unknown) {
    const controller = new AbortController();
    this.inFlightTools.set(id, tool.cancellable ? controller : undefined);
    try {
      const result = await tool.run(args, controller.signal);
      if (controller.signal.aborted) return;
      return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
    } catch (error) {
      if (controller.signal.aborted) return;
      const message = error instanceof RuntimeError ? error.message : 'Could not complete the Relay request.';
      return rpcResult(id, { isError: true, content: [{ type: 'text', text: message }] });
    } finally {
      this.inFlightTools.delete(id);
    }
  }

  private initialize(id: RequestId, params: Record<string, unknown> | undefined) {
    if (this.phase !== 'new') return rpcError(id, -32600, 'The server already received initialize.');
    const requested = params?.protocolVersion;
    if (typeof requested !== 'string' || typeof object(params?.clientInfo)?.name !== 'string' ||
        typeof object(params?.clientInfo)?.version !== 'string' || !object(params?.capabilities)) {
      return rpcError(id, -32602, 'Invalid initialization parameters.');
    }
    this.phase = 'initializing';
    return rpcResult(id, {
      protocolVersion: protocolVersions.find(version => version === requested) ?? protocolVersions[0],
      capabilities: { tools: {} },
      serverInfo: { name: 'agentdeck-relay', version: this.version },
    });
  }
}

function hasNonWhitespace(frame: Buffer): boolean {
  for (let index = 0; index < frame.length; index++) {
    const byte = frame[index]!;
    if (byte > 0x20 && byte < 0x80) return true;
    if (byte >= 0x80) return frame.toString('utf8').trim().length > 0;
    if (byte !== 0x20 && byte !== 0x09 && byte !== 0x0d && byte !== 0x0a && byte !== 0x0b && byte !== 0x0c) return true;
  }
  return false;
}

async function* readFrames(input: AsyncIterable<Buffer | string>): AsyncGenerator<Buffer | null> {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    let offset = 0;
    while (offset < bytes.length) {
      const end = bytes.indexOf(10, offset);
      const piece = bytes.subarray(offset, end === -1 ? bytes.length : end);
      size += piece.length;
      if (size <= maxFrameBytes) parts.push(piece);
      else parts = [];
      if (end === -1) break;
      // Discard oversized frames through the next newline and resume at the next request.
      const frame = size <= maxFrameBytes ? Buffer.concat(parts, size) : null;
      if (frame === null || hasNonWhitespace(frame)) yield frame;
      size = 0;
      parts = [];
      offset = end + 1;
    }
  }
  const remaining = size <= maxFrameBytes ? Buffer.concat(parts, size) : null;
  if (remaining === null || hasNonWhitespace(remaining)) yield remaining;
}

export async function runRelayStdio(route: string | undefined, adapters = defaultRelayAdapters,
  supervisor = createProcessSupervisor()): Promise<void | false> {
  if (!isRelayRoute(route)) return false;
  const provider = providerForRoute(route);
  const adapter = await adapters.forExecution(provider);
  const stages = new StagedRelayWorkspaces(new StageStopVerifier(supervisor));
  const jobs = new DurableRelayJobs(undefined, undefined, undefined, supervisor, stages, adapters);
  const status = new RelayStatusTool(route, undefined, undefined, adapter ? jobs : undefined);
  const recovery = new RelayRecoverTool(provider, jobs);
  const controls = (['status', 'apply', 'abandon', 'recover'] as const)
    .map(control => new CrewStageTool(control, stages, recovery));
  const tools: RelayMcpTool[] = [status, ...controls];
  if (adapter) {
    const slots = new RelayConsultSlots();
    const start = new RelayStartTool(route, adapter, jobs);
    tools.push(start, new RelayCancelTool(route, provider, jobs), new RelayConsultTool(route, start, status, undefined, 'read', slots));
    if (await stagedWriteAvailability(adapter, supervisor.supportsStagedWrites) === 'available') {
      const write = new RelayWriteStartTool(route, adapter, jobs);
      tools.push(write, new RelayConsultTool(route, write, status, undefined, 'write', slots));
    }
    tools.push(...(adapter.extraTools?.() ?? []));
  }
  return serveRelayTools(tools);
}

export async function runCopilotNotifyStdio(workspace: string): Promise<void | false> {
  const jobId = await activeCopilotNotifyJob(workspace, process.env.AGENTDECK_RELAY_JOB_ID).catch(() => undefined);
  if (!jobId) return false;
  const notify = new CopilotNotifyTool(jobId);
  try {
    await serveRelayTools([notify]);
  } finally {
    await notify.flush();
  }
}

async function serveRelayTools(tools: RelayMcpTool[]): Promise<void> {
  const session = new RelayStdioSession(tools, await runtimeVersion());
  const pending = new Set<Promise<void>>();
  let writeError: Error | undefined;
  const stopTransport = (error: unknown) => {
    writeError = error instanceof Error ? error : new RuntimeError('The Relay transport could not write a response.');
    process.stdin.destroy();
  };
  process.stdout.on('error', stopTransport);
  try {
    for await (const frame of readFrames(process.stdin)) {
      // Only a subset of slots may wait on workers, leaving room for job controls.
      if (pending.size >= maxPendingResponses) await Promise.race(pending);
      if (writeError) throw writeError;
      const work = session.receive(frame).then(response => response && writeFrame(response)).then(() => undefined)
        .catch(stopTransport).finally(() => pending.delete(work));
      pending.add(work);
    }
  } finally {
    session.disconnect();
    await Promise.all(pending);
    process.stdout.off('error', stopTransport);
  }
  if (writeError) throw writeError;
}

export async function runAgyReadStdio(workspace: string): Promise<void> {
  const root = await activeAgyWorkspace(workspace, process.env.AGENTDECK_RELAY_JOB_ID);
  return serveRelayTools([new AgyWorkspaceReader(root)]);
}

function writeFrame(response: object): Promise<void> {
  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(response)}\n`, error => error ? reject(error) : resolve());
  });
}
