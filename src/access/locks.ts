import * as path from 'path';
import { codeError, SerialWrites } from './storage';
import { currentTrace, Trace } from './trace';
import { activeScope } from './scope';

interface Route { protocol: string; host: string; port?: number; hop?: any }
type Group = Trace | AbortSignal;
const claims = new Set<{ endpoint: string; names: string[]; parents: string[]; group?: Group }>();
const normalized = (name:string) => path.posix.resolve('/', name).replace(/\/?$/, '/');
const preparations = new WeakMap<Group, SerialWrites>();
const diagnosticCounts = new WeakMap<object,number>();
export const diagnosticLimit = 2;

/** Manual connection tests and MCP diagnostics share one per-project cap.
 * Continuations, cancellation and open personal channels do not consume it. */
export function reserveDiagnostic(project:object) {
  const active = diagnosticCounts.get(project) || 0;
  if (active >= diagnosticLimit) return;
  diagnosticCounts.set(project,active+1);
  return () => {
    const remaining = (diagnosticCounts.get(project) || 1)-1;
    if (remaining) diagnosticCounts.set(project,remaining);
    else diagnosticCounts.delete(project);
  };
}

function directoryGroup() {
  const trace = currentTrace();
  // A burst of save and watcher events has separate receipts but the same
  // file-service lifetime. Switching profiles retires that lifetime.
  if (trace?.entry.source === 'Watcher' || trace?.entry.source === 'Save') return activeScope()?.signal;
  return trace?.entry.batchId ? trace : undefined;
}

/** Siblings from one selection or event stream can share a missing ancestor. Only
 * their directory changes are ordered. No transfer or dialog waits here. */
export function withDirectoryStep<T>(work: (shared:boolean) => Promise<T>): Promise<T> {
  const group = directoryGroup();
  if (!group) return work(false);
  let queue = preparations.get(group);
  if (!queue) preparations.set(group,queue = new SerialWrites());
  return queue.run(() => work(true));
}

/** One coordinator per extension host. Paths on a POSIX server are case and Unicode sensitive. */
export function reservePaths(route: Route, paths: readonly string[]) {
  const end = Array.isArray(route.hop) ? route.hop[route.hop.length - 1] : route.hop;
  const endpoint = JSON.stringify([route.protocol, String(end?.host || route.host).toLowerCase(),
    end?.port ?? route.port ?? (route.protocol === 'ftp' ? 21 : 22)]);
  const claim = {endpoint, names:[] as string[], parents:[] as string[], group:directoryGroup()};
  function include(name:string, parent=false) {
    const key = normalized(name);
    const covers = (held:string) => key.startsWith(held);
    if (claim.names.some(covers) || claim.parents.some(covers)) return;
    const overlaps = (other:string) => covers(other) || other.startsWith(key);
    for (const active of claims) {
      if (active === claim || active.endpoint !== endpoint) continue;
      const sibling = claim.group && active.group === claim.group;
      if (sibling && parent) continue;
      if (active.names.some(overlaps) || (!sibling && active.parents.some(overlaps))) {
        throw codeError('path_busy', 'Another transfer is using a requested remote path.');
      }
    }
    (parent ? claim.parents : claim.names).push(key);
  }
  for (const name of [...paths].sort()) include(name);
  claims.add(claim);
  // Only inspection reveals which ancestor must also be created. Extend
  // synchronously, without releasing the original source or destination.
  return Object.assign(() => { claims.delete(claim); }, {include:(name:string)=>include(name,true)});
}
