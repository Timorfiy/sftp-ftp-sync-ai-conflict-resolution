import type { Project } from '../access/project';
import type { Database } from '../access/state';
import { digest } from '../access/storage';

/** A changed route, target or database identity must never pick up the old password. */
export function databaseSecret(p: Project, db: Database): string {
  return 'sftpSyncAI.mysql.' + digest(JSON.stringify([
    p.folder.bucket, p.targetId, db.databaseId, db.host, db.port, db.username, db.schema, db.tls, db.caPath,
  ]));
}

export function databaseLoopback(host: string) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}
