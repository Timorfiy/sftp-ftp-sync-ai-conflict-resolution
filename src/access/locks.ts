import * as path from 'path';
import { codeError } from './storage';

interface Route { protocol: string; host: string; port?: number; hop?: any }
const claims = new Set<{ endpoint: string; names: string[] }>();

/** One coordinator per extension host. Paths on a POSIX server are case and Unicode sensitive. */
export function reservePaths(route: Route, paths: readonly string[]): () => void {
  const end = Array.isArray(route.hop) ? route.hop[route.hop.length - 1] : route.hop;
  const endpoint = JSON.stringify([route.protocol, String(end?.host || route.host).toLowerCase(),
    end?.port ?? route.port ?? (route.protocol === 'ftp' ? 21 : 22)]);
  const names = [...new Set(paths.map(p => path.posix.resolve('/', p).replace(/\/?$/, '/')))].sort();
  for (const active of claims) {
    if (active.endpoint === endpoint && names.some(key =>
      active.names.some(other => key.startsWith(other) || other.startsWith(key)))) {
      throw codeError('path_busy', 'Another transfer is using a requested remote path.');
    }
  }
  const claim = { endpoint, names };
  claims.add(claim);
  return () => { claims.delete(claim); };
}
