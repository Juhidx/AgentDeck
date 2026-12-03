import { TextDecoder } from 'node:util';
import { object, RuntimeError } from '../files';
import { isRelayRoute, RelayStatusTool } from './status';

const protocolVersions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
const maxFrameBytes = 64 * 1024;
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

  constructor(private readonly status: RelayStatusTool, private readonly version: string) {}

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
      return;
    }
    if (request.params !== undefined && !object(request.params)) return rpcError(id, -32602, 'Invalid parameters.');
    if (request.method === 'ping') return rpcResult(id, {});
    if (request.method === 'initialize') return this.initialize(id, object(request.params));
    if (this.phase !== 'ready') return rpcError(id, -32002, 'The server is not initialized.');
    if (request.method === 'tools/list') return rpcResult(id, { tools: [this.status.definition] });
    if (request.method === 'tools/call') {
      const params = object(request.params);
      if (params?.name !== this.status.definition.name) return rpcError(id, -32602, 'Unknown tool.');
      try {
        const status = await this.status.read(params.arguments);
        return rpcResult(id, { content: [{ type: 'text', text: JSON.stringify(status) }] });
      } catch (error) {
        const message = error instanceof RuntimeError ? error.message : 'Could not read the published Relay job status.';
        return rpcResult(id, { isError: true, content: [{ type: 'text', text: message }] });
      }
    }
    return rpcError(id, -32601, 'Unknown method.');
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
      yield size <= maxFrameBytes ? Buffer.concat(parts, size) : null;
      size = 0;
      parts = [];
      offset = end + 1;
    }
  }
}

export async function runRelayStdio(route: string | undefined): Promise<void | false> {
  if (!isRelayRoute(route)) return false;
  const { version } = require('../../../package.json') as { version: string };
  const session = new RelayStdioSession(new RelayStatusTool(route), version);
  for await (const frame of readFrames(process.stdin)) {
    const response = await session.receive(frame);
    if (response) {
      await new Promise<void>((resolve, reject) => {
        process.stdout.write(`${JSON.stringify(response)}\n`, error => error ? reject(error) : resolve());
      });
    }
  }
}
