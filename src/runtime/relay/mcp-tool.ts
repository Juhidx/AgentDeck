export interface RelayMcpTool {
  readonly definition: {
    name: string;
    description: string;
    inputSchema: object;
    annotations?: {
      readOnlyHint?: boolean;
      destructiveHint?: boolean;
      idempotentHint?: boolean;
      openWorldHint?: boolean;
    };
  };
  /** Cancellation ends the request. The detached job retains its own lifecycle. */
  readonly cancellable?: boolean;
  run(input: unknown, signal: AbortSignal): Promise<unknown>;
}
