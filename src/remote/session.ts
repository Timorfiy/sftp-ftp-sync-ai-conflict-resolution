import { createHmac, randomBytes, randomUUID } from 'crypto';
import { posix } from 'path';
import type { Project } from '../access/project';
import type { FileAction } from '../access/state';
import { activeScope } from '../access/scope';
import { codeError } from '../access/storage';
import { fileRight, protectedPath, validRelative } from '../access/guards';
import type { ServiceConfig } from '../core/fileService';
import { FileType, SFTPFileSystem } from '../core/fs';
import type { FileStats } from '../core/fs/fileSystem';
import { inspectPath, statOrMissing } from '../core/fs/guardedPath';
import { containsSecret } from '../security/redaction';
import { listPage } from './directory';
import { receive, MAX_BUFFER } from './io';
import type { FileOptions, RemoteRead, RemoteStat } from './files';
import { textEncoding } from './text';

type Availability = 'available' | 'unavailable' | 'unknown';
type Capability = 'read' | 'create' | 'safeReplace' | 'directReplace' | 'move' | 'delete' | 'restore';
type Capabilities = Record<Capability, Availability>;
const empty: Capabilities = { read: 'unknown', create: 'unknown', safeReplace: 'unknown',
  directReplace: 'unknown', move: 'unknown', delete: 'unknown', restore: 'unknown' };
interface Observations {
  generation: number;
  target: string;
  privateDirectory?: string;
  key: Buffer;
  capabilities: Capabilities;
  handles: number;
}
const observations = new WeakMap<Project, Observations>();
const permissionEpochs = new WeakMap<AbortSignal, string>();

function state(project: Project): Observations {
  const prior = observations.get(project);
  if (prior?.generation === project.generation && prior.target === project.targetId) {
    if (prior.privateDirectory !== project.policy.privateDirectory) {
      prior.privateDirectory = project.policy.privateDirectory;
      prior.capabilities.safeReplace = 'unknown';
    }
    return prior;
  }
  const next = { generation: project.generation, target: project.targetId,
    privateDirectory: project.policy.privateDirectory, key: randomBytes(32), capabilities: { ...empty }, handles: 0 };
  observations.set(project, next);
  return next;
}

export function fileCapabilities(project: Project): Capabilities {
  if (!project.isRemote || !project.filesConnected) return { ...empty };
  const capabilities = { ...state(project).capabilities };
  if (!project.config.privateStageDirectory) capabilities.safeReplace = 'unavailable';
  return capabilities;
}

export function replacementState(project: Project): 'safe' | 'direct' | 'unsupported' | 'unknown' {
  const observed = fileCapabilities(project);
  if (observed.safeReplace === 'available') return 'safe';
  if (observed.safeReplace === 'unknown') return 'unknown';
  return project.policy.directOverwrite && observed.directReplace !== 'unavailable' ? 'direct' : 'unsupported';
}

export function stale(): never {
  throw codeError('stale_revision', 'The selected file version changed. Read the current file and compare it with your changes.');
}

export function unavailable(): never {
  throw codeError('not_found', 'The requested file or folder is missing. Refresh the directory.');
}

function safeFailure(error: any) {
  // Internally assigned codes have fixed explanations. Never echo SFTP
  // responses, local system errors, credentials or arbitrary exception text.
  if (typeof error?.code === 'string' && /^[a-z][a-z0-9_]{2,60}$/.test(error.code)) return error;
  if (error?.code === 2) return codeError('not_found', 'The server item disappeared. Refresh the directory.');
  if (error?.code === 3 || ['EACCES', 'EPERM'].includes(error?.code)) {
    return codeError('permission_denied', 'The operation was refused. Check file permissions and access to the parent folder.');
  }
  if (error?.code === 8) return codeError('safe_commit_unsupported', 'This operation is not supported by the selected SFTP server.');
  if (error?.code === 'ENOSPC') return codeError('storage_full', 'Free space in the selected storage and try again.');
  return codeError('file_operation_failed', 'Check the file, permissions, server support and connection in the editor.');
}

function stamp(stat: FileStats) {
  return [stat.type, stat.size, stat.mtime, stat.mode, stat.uid, stat.gid].join('/');
}

export class RemoteSession {
  readonly config: ServiceConfig;
  readonly generation: number;
  readonly target: string;
  readonly owner: string;
  readonly lifetime: AbortSignal;
  readonly signal: AbortSignal;
  readonly agent: boolean;
  readonly options: FileOptions;
  private readonly binding: Observations;
  private readonly grant: string;
  private readonly observed = new Map<string, { stamp: string; sha256: string }>();
  fs: SFTPFileSystem;

  constructor(readonly project: Project, options: FileOptions = {}) {
    const scope = activeScope();
    this.config = project.config;
    this.generation = project.generation;
    this.target = project.targetId;
    this.options = options;
    this.agent = !!scope?.ai;
    this.owner = scope?.owner || options.owner || 'user';
    this.binding = state(project);
    const signals = [project.signal];
    if (options.ownerSignal) signals.push(options.ownerSignal);
    if (this.agent) {
      const fileAccess = project.serviceSignal('files');
      signals.push(project.aiSignal, fileAccess);
      const key = permissionEpochs.get(fileAccess) || randomUUID();
      permissionEpochs.set(fileAccess, key);
      this.grant = project.sessionId + '/' + key;
    } else this.grant = 'user';
    this.lifetime = AbortSignal.any(signals);
    this.signal = options.signal ? AbortSignal.any([this.lifetime, options.signal]) : this.lifetime;
  }

  check = () => {
    const scope = activeScope();
    if (this.lifetime.aborted || this.generation !== this.project.generation ||
        this.project.targetId !== this.target || this.config.targetId !== this.target ||
        (scope && scope.service !== this.project.service) ||
        (this.agent && (!scope?.ai || !scope.owner || this.owner !== scope.owner)) || (!this.agent && scope?.ai)) {
      throw codeError('session_revoked', 'The connection or access changed. Open the selected project again.');
    }
    if (this.signal.aborted) throw codeError('cancelled', 'This file operation was cancelled.');
    this.config.assertCurrent?.();
    this.options.check?.();
  };

  async run<T>(paths: string[], action: () => Promise<T>, directory = false): Promise<T> {
    try {
      this.check();
      if (!this.project.isRemote || this.config.protocol !== 'sftp') {
        throw codeError('remote_workspace_required', 'Select a Remote project with SFTP.');
      }
      if (!this.project.filesConnected) throw codeError('session_required', 'Use Connect Project before accessing Remote files.');
      if (paths.some(file => !this.allowed(file, directory))) {
        throw codeError('unsafe_path', 'Choose an allowed relative path in the selected project.');
      }
      const fs = await this.project.openFiles(this.config, this.agent);
      this.check();
      if (!(fs instanceof SFTPFileSystem)) throw codeError('sftp_unavailable', 'SFTP is unavailable for this connection.');
      this.fs = fs;
      return await action();
    } catch (error) {
      const safe = safeFailure(error);
      if (error?.directoriesCreated?.length) Object.assign(safe, { directoriesCreated: error.directoriesCreated });
      throw safe;
    }
  }

  absolute(file: string) { return file === '.' ? this.config.remotePath : posix.join(this.config.remotePath, file); }

  allowed(file: string, directory = false): boolean {
    const root = this.config.remotePath;
    if (typeof file !== 'string' || !validRelative(file, directory) || /\p{Cs}/u.test(file) ||
        !posix.isAbsolute(root) || root.split('/').includes('..') || /[\\\p{Cc}\ufffd]/u.test(root)) return false;
    if (file === '.') return true;
    if (protectedPath(file, this.agent) ||
        /(?:^|\/)(?:\.git-credentials|authorized_keys|known_hosts|\.vscode|\.cursor|\.sftp|\.ftpconfig)(?:\/|$)|\.sftp-sync-[a-f\d-]+\.tmp$/i.test(file) ||
        (this.agent && containsSecret(file))) return false;
    const name = this.absolute(file);
    const { backup } = this.config;
    if (backup?.location === 'remote' && backup.folder) {
      const folder = posix.isAbsolute(backup.folder) ? backup.folder : posix.join(root, backup.folder);
      if (name === folder || name.startsWith(folder + '/')) return false;
    }
    return !this.config.ignore?.(name);
  }

  visible(file: string): boolean {
    return this.allowed(file) && (!this.agent || fileRight(this.project.policy, file, 'metadata'));
  }

  require(file: string, ...actions: FileAction[]) {
    this.check();
    if (!this.allowed(file, file === '.') || (this.agent && !fileRight(this.project.policy, file, ...actions))) {
      throw codeError('file_access_denied', 'Review the permitted file actions and paths for this connection.');
    }
  }

  observe(capability: Capability, value: Availability = 'available') {
    this.binding.capabilities[capability] = value;
  }

  reserveHandle(): () => void {
    this.check();
    if (this.binding.handles >= 16) {
      throw codeError('file_handle_limit', 'Close a directory listing or wait for another file transfer to finish.');
    }
    ++this.binding.handles;
    let released = false;
    return () => { if (!released) { released = true; --this.binding.handles; } };
  }

  /** No plaintext cursor, client hash or other project can authorize a write.
   * The digest is carried inside the signed reference, not in an unbounded map. */
  revision(file: string, sha256: string): string {
    const encoding = this.options.encoding?.(file) || textEncoding(this.project, file);
    const signature = createHmac('sha256', this.binding.key).update(JSON.stringify([
      this.target, this.generation, this.owner, this.grant, file, encoding, sha256,
    ])).digest();
    return Buffer.concat([signature, Buffer.from(sha256, 'hex')]).toString('base64url');
  }

  expected(file: string, revision?: string): string {
    if (!revision || !/^[\w-]{86}$/.test(revision)) return stale();
    const sha256 = Buffer.from(revision, 'base64url').subarray(32).toString('hex');
    if (this.revision(file, sha256) !== revision) return stale();
    return sha256;
  }

  async inspect(file: string) {
    const { remotePath: root } = this.config;
    const base = await inspectPath(this.fs, root, FileType.Directory, this.check);
    if (!base) throw codeError('root_unavailable', 'The configured SFTP root is missing or inaccessible.');
    if (file === '.') return { stat: base, missing: [] as string[] };
    const pieces = file.split('/');
    const missing: string[] = [];
    let stat: FileStats | undefined;
    let relative = '';
    for (const [index, piece] of pieces.entries()) {
      this.check();
      relative = relative ? relative + '/' + piece : piece;
      if (!this.allowed(relative)) throw codeError('unsafe_path', 'A path component is protected.');
      stat = missing.length ? undefined : await statOrMissing(this.fs, this.absolute(relative));
      if (stat && (stat.target || stat.type === FileType.SymbolicLink || stat.type === FileType.Unknown ||
          (index < pieces.length - 1 && stat.type !== FileType.Directory))) {
        throw codeError('unsafe_path', 'Only regular files and directories without links are supported.');
      }
      if (!stat && index < pieces.length - 1) missing.push(relative);
    }
    this.check();
    return { stat, missing };
  }

  async directory(file: string) {
    const { stat } = await this.inspect(file);
    if (!stat) return unavailable();
    if (stat.type !== FileType.Directory) throw codeError('not_directory', 'Select a directory.');
    return stat;
  }

  async file(file: string) {
    const { stat } = await this.inspect(file);
    if (!stat) return unavailable();
    if (stat.type !== FileType.File) throw codeError('not_file', 'Select a regular file.');
    return stat;
  }

  async hash(file: string, stat: FileStats, allowRecent = false): Promise<string> {
    const known = this.observed.get(file);
    if (allowRecent && known && known.stamp === stamp(stat)) return known.sha256;
    const { sha256 } = await receive(this, this.absolute(file), stat);
    this.remember(file, stat, sha256);
    return sha256;
  }

  private remember(file: string, stat: FileStats, sha256: string) {
    if (this.observed.size >= 128) this.observed.delete(this.observed.keys().next().value!);
    this.observed.set(file, { stamp: stamp(stat), sha256 });
    this.observe('read');
  }

  async stat(file: string, hash: boolean): Promise<RemoteStat | undefined> {
    this.require(file, hash ? 'read' : 'metadata');
    const { stat } = await this.inspect(file);
    if (!stat) return undefined;
    const type = stat.type === FileType.Directory ? 'directory' : 'file';
    if (!hash || type === 'directory') return { type, size: stat.size, mtime: stat.mtime };
    const sha256 = await this.hash(file, stat);
    return { type, size: stat.size, mtime: stat.mtime, sha256, revision: this.revision(file, sha256) };
  }

  async read(file: string, maxBytes: number): Promise<RemoteRead> {
    this.require(file, 'read');
    const stat = await this.file(file);
    if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || stat.size > Math.min(maxBytes, MAX_BUFFER)) {
      throw codeError('file_too_large', 'Use bounded reads or Download As for larger files.');
    }
    const { sha256, bytes } = await receive(this, this.absolute(file), stat, { length: stat.size });
    this.remember(file, stat, sha256);
    return { bytes: bytes!, sha256, revision: this.revision(file, sha256), size: stat.size, mtime: stat.mtime };
  }

  async readRange(file: string, offset: number, length: number) {
    this.require(file, 'read');
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1 || length > 2 * 1024 * 1024 + 8) {
      throw codeError('invalid_offset', 'Use a nonnegative byte offset and a bounded range.');
    }
    const stat = await this.file(file);
    if (offset > stat.size) throw codeError('invalid_offset', 'The offset is beyond the end of the file.');
    const { bytes } = await receive(this, this.absolute(file), stat, { offset, length: Math.min(length, stat.size - offset) });
    this.observe('read');
    return bytes!;
  }

  list(file: string, limit: number, cursor?: string) {
    this.require(file, 'metadata');
    return listPage(this, file, limit, cursor);
  }
}
