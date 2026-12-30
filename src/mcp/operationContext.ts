export type FailureStatus = 'failed' | 'unknown' | 'denied' | 'blocked' | 'cancelled';
export type ToolData = Record<string, any>;

export class OperationError extends Error {
  constructor(readonly code: string, message: string, readonly status: FailureStatus = 'failed',
    readonly result?: ToolData, readonly nextStep?: string) { super(message); }
}

export interface OperationContext {
  readonly operationId: string;
  /** A random identifier assigned to one authenticated exchange by the extension host. */
  readonly owner: string;
  readonly signal: AbortSignal;
  readonly ownerSignal: AbortSignal;
  check(): void;
  approve(title: string, details: string): Promise<void>;
  beforeSend(): Promise<void>;
  /** Persist only safe server acknowledgements, even if delivery is later revoked. */
  recordDatabaseOutcome?(receipt: ToolData): void;
  confirmed(exitCode?:number): Promise<void>;
  refused(): Promise<void>;
  output(stdout: string, stderr: string, truncated: boolean): void;
  verifyFile(path: string, ref: {expectedRevision?: string; uploadOperationId?: string}): Promise<string>;
  fail(code: string, message: string, status?: FailureStatus, result?: ToolData): never;
}
