import type { Project } from '../access/project';
import { RemoteSession } from './session';
import { alreadyMoved, commitFile, moveFile, removeFile, writePlan } from './publication';
import { downloadFile } from './io';

export { closeDirectoryCursor, reserveCursor } from './directory';
export { fileCapabilities, replacementState } from './session';
export { pendingRemoteCleanup, cleanupRemoteStages } from './cleanup';

export interface FileOptions {
  signal?: AbortSignal;
  ownerSignal?: AbortSignal;
  check?: () => void;
  checkLocal?: () => void;
  owner?: string;
  progress?: (bytes: number) => void;
  encoding?: (file: string) => string;
  /** Only supplied by the extension's verified backup command. */
  restoreId?: string;
}
export interface RemoteStat {
  type: 'file' | 'directory';
  size: number;
  mtime: number;
  sha256?: string;
  revision?: string;
}
export interface RemoteRead {
  bytes: Buffer;
  sha256: string;
  revision: string;
  size: number;
  mtime: number;
}
export type RemoteEntry = RemoteStat & { name: string };
export type RemotePage = { entries: RemoteEntry[]; cursor?: string };
export type WriteSource = Buffer | { localPath: string; sha256: string };
export interface WriteOptions {
  mode: 'create' | 'replace';
  expectedRevision?: string;
  expectedReplacement?: 'create' | 'direct' | 'safe';
  createParents?: boolean;
}
export interface WritePlan {
  replacement: 'safe' | 'direct' | 'create';
  directoriesNeeded: string[];
  backupRequired: boolean;
}
export interface WriteResult {
  status: 'created' | 'updated' | 'unchanged';
  revision: string;
  sha256: string;
  backupCreated: boolean;
  replacement?: WritePlan['replacement'];
  directoriesCreated?: string[];
}
export interface RemoteFiles {
  stat(path: string, hash?: boolean): Promise<RemoteStat | undefined>;
  read(path: string, maxBytes: number): Promise<RemoteRead>;
  readRange(path: string, offset: number, length: number): Promise<Buffer>;
  list(path: string, limit?: number, cursor?: string): Promise<RemotePage>;
  plan(path: string, options: WriteOptions): Promise<WritePlan>;
  write(path: string, source: WriteSource, options: WriteOptions): Promise<WriteResult>;
  remove(path: string, revision: string): Promise<{ status: 'deleted' | 'notFound'; backupCreated: boolean }>;
  alreadyMoved(from: string, to: string, revision: string): Promise<boolean>;
  move(from: string, to: string, revision: string): Promise<{
    status: 'moved' | 'alreadyMoved'; revision: string; sha256: string; directoriesCreated: string[];
  }>;
  download(path: string, localPath: string, expectedSha256?: string, createOnly?: boolean): Promise<void>;
}

/** Each instance captures one project generation. It cannot redirect an
 * operation to the current tab, a later profile, or a fresh transport. */
export function remoteFiles(project: Project, options: FileOptions = {}): RemoteFiles {
  const session = new RemoteSession(project, options);
  return {
    stat: (path, hash = false) => session.run([path], () => session.stat(path, hash)),
    read: (path, maxBytes) => session.run([path], () => session.read(path, maxBytes)),
    readRange: (path, offset, length) => session.run([path], () => session.readRange(path, offset, length)),
    list: (path, limit = 100, cursor) => session.run([path], () => session.list(path, limit, cursor), true),
    plan: (path, write) => session.run([path], () => writePlan(session, path, write)),
    write: (path, source, write) => session.run([path], () => commitFile(session, path, source, write)),
    remove: (path, revision) => session.run([path], () => removeFile(session, path, revision)),
    alreadyMoved: (from, to, revision) => session.run([from, to], () => alreadyMoved(session, from, to, revision)),
    move: (from, to, revision) => session.run([from, to], () => moveFile(session, from, to, revision)),
    download: (path, local, sha256, createOnly = false) => session.run([path], () => downloadFile(session, path, local, sha256, createOnly)),
  };
}
