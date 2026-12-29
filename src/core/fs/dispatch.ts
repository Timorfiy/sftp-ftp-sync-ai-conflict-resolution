import { AsyncLocalStorage } from 'async_hooks';

// File operations can wait for a passive data socket or a free SFTP handle.
// Recheck the originating transfer immediately before the final wire command.
const dispatch = new AsyncLocalStorage<() => void>();
export function withFileDispatch<T>(check: () => void, action: () => Promise<T>): Promise<T> {
  return dispatch.run(check, action);
}

export function checkFileDispatch(): void {
  dispatch.getStore()?.();
}
