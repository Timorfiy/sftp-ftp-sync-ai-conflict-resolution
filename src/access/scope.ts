import { AsyncLocalStorage } from 'async_hooks';
import type FileService from '../core/fileService';

export interface AccessScope {
  /** Supplied by trusted extension handlers only. Never reconstructed from a command argument. */
  service: FileService;
  ai: boolean;
  owner?: string;
  implicitLocal?: boolean;
  /** Private, one-shot exception only for an owner-confirmed reconnect. */
  resuming?: boolean;
  check(): void;
  signal: AbortSignal;
  approveLocal(kind: string, command: string, signature: string, stable: boolean): Promise<boolean>;
}
const scope = new AsyncLocalStorage<AccessScope>();
export function inScope<T>(bound: AccessScope, task: () => T): T { return scope.run(bound, task); }
export function activeScope(): AccessScope | undefined { return scope.getStore(); }
