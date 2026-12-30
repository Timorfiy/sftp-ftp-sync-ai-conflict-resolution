import { Readable } from 'stream';
import { fstat, ReadStream, Stats } from 'fs';
import { link } from 'fs/promises';
import { promisify } from 'util';
import * as path from 'path';
import { createHash, randomUUID } from 'crypto';
import { FileSystem, FileType, FTPFileSystem, SFTPFileSystem } from './fs';
import { assertChild, inspectPath, serverRefused, statOrMissing, unknownTransfer } from './fs/guardedPath';
import { withFileDispatch } from './fs/dispatch';
import { activeScope } from '../access/scope';
import { codeError } from '../access/storage';
import { beforeChange, changeConfirmed, changeRejected, currentTrace } from '../access/trace';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { ERROR_MSG_STREAM_INTERRUPT } from './fs/fileSystem';
import { Task } from './scheduler';
import logger from '../logger';
import type { BackupConfig, ServiceConfig } from './fileService';
import localFs from './localFs';
import { createBackup, BackupPriority, BackupStorage, hashStream, prepareBackup, PreparedBackup, recordBackupCreation } from './backup';
import { isConflictStatePath } from '../fileHandlers/transfer/conflictStateIsolation';
import { BackupResult } from './backup';
import { withPathFailure } from '../errors/actionable';
import { commitDownload, createDownloadSymlink } from '../modules/watcherSuppression';

let hasWarnedModifedTimePermission = false;
const descriptorStat = promisify(fstat);

const REMOTE_DOWNLOAD_RETRY_LIMIT = 1;
const TRANSIENT_TRANSFER_ERROR_CODES = new Set([
  'ECONNABORTED',
  'ECONNREFUSED',
  'ECONNRESET',
  'EHOSTUNREACH',
  'ENETDOWN',
  'ENETUNREACH',
  'EPIPE',
  'ETIMEDOUT',
]);

function isTransientTransferError(error: unknown): boolean {
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '')
      : '';
  if (TRANSIENT_TRANSFER_ERROR_CODES.has(code.toUpperCase())) {
    return true;
  }

  const message = error instanceof Error ? error.message : String(error);
  return /(?:socket hang up|timed?\s*out|connection.+(?:closed|lost|reset)|server sent fin)/i.test(
    message
  );
}

export enum TransferDirection {
  LOCAL_TO_REMOTE = 'local ➞ remote',
  REMOTE_TO_LOCAL = 'remote ➞ local',
}

interface FileHandle {
  fsPath: string;
  fileSystem: FileSystem;
}

export interface TransferOption {
  serviceConfig?: ServiceConfig;
  agentUpload?: boolean;
  expectedRemoteSha256?: string;
  checkedRemote?: {mtime:number; size:number} | null;
  localDestination?: {
    createOnly: boolean;
    check: (actual: Stats | undefined) => void;
    sha256?: string;
  };
  expectedLocalSha256?: string;
  createOnly?: boolean;
  ensureUploadParent?: () => Promise<void>;
  restore?: { localPath: string; backupId?: string; sha256: string };
  atime: number;
  mtime: number;
  mode?: number;
  filePerm?: number;
  dirPerm?: number;
  fallbackMode?: number;
  perserveTargetMode: boolean;
  useTempFile?: boolean;
  openSsh?: boolean;
  backup?: BackupConfig;
  remotePath?: string;
  localBasePath?: string;
  backupPriority?: BackupPriority;
  onTransferSuccess?: (sha256?: string) => Promise<void>;
  onTransferError?: (error: unknown) => Promise<void>;
}

export interface TransferWarning {
  failureId: 'backup.overwrite-failed' | 'transfer.follow-up';
  message: string;
}

// A downloaded stream is still private staging data. Only the final Local
// filesystem operation changes the user's destination. Identify it by the
// same remote path as the plan, without persisting an absolute local path.
export async function commitLocalChange(remotePath: string, check: () => void, change: () => Promise<void>,
  options: {sha256?:string; preflight?:()=>Promise<void>} = {}) {
  const active = currentTrace();
  const trace = active && active.entry.source !== 'AI' && /^(download|sync)/.test(active.entry.action) ? active : undefined;
  check();
  if (trace) await trace.mark(remotePath,'sending',options.sha256);
  let started = false;
  try {
    if (options.preflight) await options.preflight();
    check();
    started = true;
    await change();
  } catch (error) {
    if (trace) {
      if (!started || ['EACCES','EPERM','ENOENT','EEXIST','ENOTDIR','ENOTEMPTY','EISDIR','ENOTSUP','EROFS',
        'ENOSPC','EXDEV','EBUSY','target_exists'].includes(error?.code)) {
        await trace.mark(remotePath,'refused');
      } else {
        await trace.mark(remotePath,'unknown');
        throw codeError('outcome_unknown','The local destination may have changed. Check it before retrying.');
      }
    }
    throw error;
  }
  if (trace) await trace.mark(remotePath,'confirmed',options.sha256);
}

export default class TransferTask implements Task {
  readonly fileType: FileType;
  private readonly _srcFsPath: string;
  private readonly _targetFsPath: string;
  private readonly _srcFs: FileSystem;
  private readonly _targetFs: FileSystem;
  private readonly _transferDirection: TransferDirection;
  private readonly _TransferOption: TransferOption;
  private _handle: Readable;
  private _sha256?: string;
  private _state: 'active' | 'cancelled' | 'settled' = 'active';
  private readonly _warnings: TransferWarning[] = [];

  constructor(
    src: FileHandle,
    target: FileHandle,
    option: {
      fileType: FileType;
      transferDirection: TransferDirection;
      transferOption: TransferOption;
    }
  ) {
    this._srcFsPath = src.fsPath;
    this._targetFsPath = target.fsPath;
    this._srcFs = src.fileSystem;
    this._targetFs = target.fileSystem;
    this._TransferOption = option.transferOption;
    this._transferDirection = option.transferDirection;
    this.fileType = option.fileType;
  }

  get localFsPath() {
    if (this._transferDirection === TransferDirection.REMOTE_TO_LOCAL) {
      return this._targetFsPath;
    } else {
      return this._srcFsPath;
    }
  }

  get srcFsPath() {
    return this._srcFsPath;
  }

  get targetFsPath() {
    return this._targetFsPath;
  }

  get transferType() {
    return this._transferDirection;
  }

  async run() {
    if (this.isCancelled()) {
      return;
    }
    if (isConflictStatePath(this.localFsPath)) {
      return;
    }
    try {
      const src = this._srcFsPath;
      const target = this._targetFsPath;
      const srcFs = this._srcFs;
      const targetFs = this._targetFs;
      switch (this.fileType) {
        case FileType.File:
          await this._transferFileWithRetry();
          break;
        case FileType.SymbolicLink: {
          const linkTarget = await this._source(() => srcFs.readlink(src));
          try {
            await this._target(() =>
              this._transferDirection === TransferDirection.REMOTE_TO_LOCAL
                ? createDownloadSymlink(target, linkTarget, () => targetFs.symlink(linkTarget, target))
                : targetFs.symlink(linkTarget, target)
            );
          } catch (error) {
            const code =
              error && typeof error === 'object' && 'code' in error
                ? (error as { code?: unknown }).code
                : undefined;
            if (code !== 4 && code !== 'EEXIST') {
              throw error;
            }
          }
          break;
        }
        default:
          logger.warn(`Unsupported file type (type = ${this.fileType}). File ${src}`);
      }

      // A late stop can arrive while saving the receipt. A completed
      // transfer still counts, even when the remaining queue is cancelled.
      this._state = 'settled';
      if (this._TransferOption.onTransferSuccess) {
        try { await this._TransferOption.onTransferSuccess(this._sha256); }
        catch { this._warn('The transfer completed. Refresh Activity and verify its recorded state.'); }
      }
    } catch (error) {
      if (error?.code === 'outcome_unknown' || serverRefused(error)) this._state = 'settled';
      if (this._TransferOption.onTransferError) {
        try { await this._TransferOption.onTransferError(error); }
        catch { logger.warn('The failure could not be recorded in conflict history.'); }
      }
      throw error;
    }
  }

  cancel() {
    if (this._state !== 'active') return;
    this._state = 'cancelled';
    if (this._handle && !this._handle.destroyed && !this._handle.readableEnded) {
      FileSystem.abortReadableStream(this._handle);
    }
  }

  isCancelled(): boolean {
    return this._state === 'cancelled';
  }

  getWarnings(): readonly TransferWarning[] {
    return [...this._warnings];
  }

  private _warn(message: string) {
    const trace = currentTrace();
    if (trace) trace.entry.warning = 'follow_up_failed';
    this._warnings.push({ failureId: 'transfer.follow-up', message });
    logger.warn(message);
  }

  private _sourcePathKind(): 'local' | 'remote' {
    return this._transferDirection === TransferDirection.LOCAL_TO_REMOTE
      ? 'local'
      : 'remote';
  }

  private _targetPathKind(): 'local' | 'remote' {
    return this._transferDirection === TransferDirection.LOCAL_TO_REMOTE
      ? 'remote'
      : 'local';
  }

  private _source<T>(operation: () => Promise<T>): Promise<T> {
    return withPathFailure(this._sourcePathKind(), operation);
  }

  private _target<T>(operation: () => Promise<T>): Promise<T> {
    return withPathFailure(this._targetPathKind(), operation);
  }

  private _recordBackupResult(result: BackupResult): void {
    if (result.status !== 'failed') {
      return;
    }
    const trace = currentTrace();
    if (trace) trace.entry.warning = 'backup_unavailable';
    this._warnings.push({
      failureId: 'backup.overwrite-failed',
      message:
        `Backup failed before overwriting ${this._targetFsPath}. ` +
        'The upload continued; the previous remote text content may not be recoverable.',
    });
  }

  private async _transferFileWithRetry() {
    let retryCount = 0;

    while (true) {
      try {
        await this._transferFile();
        return;
      } catch (error) {
        const canRetry =
          this._transferDirection === TransferDirection.REMOTE_TO_LOCAL &&
          !this.isCancelled() &&
          !this._TransferOption.serviceConfig?.requireManualConnection &&
          retryCount < REMOTE_DOWNLOAD_RETRY_LIMIT &&
          isTransientTransferError(error) &&
          // Real remote filesystems need the handler-level retry to clear the
          // cached client and reconnect. Replaying immediately on the same
          // broken control connection can hang (FTP) or fail deterministically
          // (SFTP). The local/mocked source path keeps the narrow stream retry.
          typeof (this._srcFs as FileSystem & { getClient?: unknown }).getClient !== 'function';
        if (!canRetry) {
          throw error;
        }

        retryCount += 1;
        logger.warn(
          `Retrying remote download after a transient connection error (${retryCount}/${REMOTE_DOWNLOAD_RETRY_LIMIT}): ${this._srcFsPath}`
        );
      }
    }
  }

  private async _backup(): Promise<PreparedBackup | undefined> {
    const { backup, localBasePath, remotePath, serviceConfig, backupPriority, restore } = this._TransferOption;
    if (restore || !backup?.enabled || backup.versions <= 0 || !remotePath) return;
    if (serviceConfig?.targetId && localBasePath) {
      try {
        return await prepareBackup({ config: serviceConfig, remoteFs: this._targetFs, localBasePath },
          this._targetFsPath, { priority: backupPriority, expectedSha256: this._TransferOption.expectedRemoteSha256 });
      } catch {
        this._recordBackupResult({ status: 'failed', reason: 'Backup unavailable.' });
        return;
      }
    }
    const storage: BackupStorage | undefined = backup.location === 'local' && localBasePath
      ? { fs: localFs, root: path.join(localBasePath, backup.folder), pathResolver: path } : undefined;
    this._recordBackupResult(await createBackup(this._targetFsPath, this._targetFs,
      backup, remotePath, storage, { priority: backupPriority }));
  }

  private async _transferFile() {
    const source = this._srcFsPath;
    const target = this._targetFsPath;
    const fs = this._targetFs;
    const option = this._TransferOption;
    const config = option.serviceConfig;
    const download = this._transferDirection === TransferDirection.REMOTE_TO_LOCAL;
    const staged = download || !!option.useTempFile;
    const uploadMode = download ? undefined : activeScope()?.uploadMode;
    const localPath = option.restore?.localPath || this.localFsPath;
    const check = () => {
      if (this.isCancelled()) throw codeError(ERROR_MSG_STREAM_INTERRUPT, 'Transfer cancelled.');
      config?.assertCurrent?.(localPath);
    };
    check();
    if (config?.assertCurrent && option.localBasePath) {
      const actual = await requireSafeLocalPath(option.localBasePath, localPath, { type: 'file', allowMissingLeaf: download || !!option.restore });
      if (download) option.localDestination?.check(actual);
      assertChild(config.remotePath, download ? source : target);
    }
    if (download && config?.assertCurrent) await inspectPath(this._srcFs, source, FileType.File, check);

    // LocalFileSystem.get resolves only after the open event. Never race it
    // against SFTP OPEN/TRUNC, including when preserving the destination mode.
    this._handle = await this._source(() => this._srcFs.get(source));
    const input = this._handle;
    let sourceError: Error | undefined;
    const onSourceError = (reason: Error) => { sourceError = reason; };
    input.on?.('error', onSourceError);
    let fd: any;
    let copy: PreparedBackup | undefined;
    let committed = false;
    let dispatched = false;
    let writing = false;
    let prepared = false;
    let existing = false;
    let refused: unknown;
    const checkWire = () => {
      try { check(); }
      catch (error) { refused = error; throw error; }
    };
    let output = target;
    let mode = option.filePerm !== undefined ? parseInt(String(option.filePerm), 8) : option.mode;
    const close = async () => {
      if (fd === undefined) return;
      const opened = fd;
      fd = undefined;
      const connection = (fs as any).getClient?.();
      if (connection?.isClosed?.()) throw unknownTransfer();
      await this._target(() => fs.close(opened));
    };
    const verifyForDispatch = async () => {
      check();
      if (sourceError || input.errored) throw sourceError || input.errored;
      if (config?.assertCurrent) {
        const previous = await inspectPath(fs, target, FileType.File, check);
        existing = !!previous;
        const checked = option.checkedRemote;
        if (checked !== undefined && (checked === null ? existing :
          !previous || checked.size !== previous.size || checked.mtime !== previous.mtime)) {
          throw codeError('conflict','The server file changed during review. Compare the current versions.');
        }
        if (!existing && option.ensureUploadParent) {
          await option.ensureUploadParent();
          if (await inspectPath(fs,target,FileType.File,check)) {
            throw codeError('target_exists','The destination appeared while preparing the upload folder.');
          }
        }
        if (uploadMode && uploadMode !== (existing ? 'replace' : 'create')) {
          throw codeError('file_access_denied','The destination changed after file permissions were checked.');
        }
        if (existing && !staged && option.filePerm === undefined) mode = undefined;
        if (option.createOnly && previous) throw codeError('target_exists', 'The destination appeared before publication.');
        const expected = option.expectedRemoteSha256 || copy?.sha256;
        if (expected && (!previous || await hashStream(await fs.get(target)) !== expected)) {
          throw codeError('conflict', 'The remote version changed. Compare both versions and try again.');
        }
      }
      if (option.expectedLocalSha256 && !option.restore &&
          await hashStream(await this._srcFs.get(source)) !== option.expectedLocalSha256) {
        throw codeError('conflict', 'The approved local file changed. Review it before publishing.');
      }
      if (config?.assertCurrent && option.localBasePath && !option.restore && !staged && input instanceof ReadStream) {
        const [opened, live] = await Promise.all([
          descriptorStat((input as ReadStream & { fd: number }).fd),
          requireSafeLocalPath(option.localBasePath, localPath, { type: 'file' }),
        ]);
        if (!live || opened.dev !== live.dev || opened.ino !== live.ino) {
          throw codeError('conflict', 'The saved source was replaced. Review it before publishing.');
        }
      }
    };
    const prepareDispatch = async () => {
      check();
      if (sourceError || input.errored) throw sourceError || input.errored;
      // The durable intent may block on local storage. The final destination
      // and source checks belong after it, immediately before the wire call.
      await beforeChange(target, this._sha256, copy?.id || option.restore?.backupId);
      try {
        await verifyForDispatch();
        check();
        if (sourceError || input.errored) throw sourceError || input.errored;
      } catch (error) {
        await changeRejected(target);
        throw error;
      }
      dispatched = true;
    };
    try {
      check();
      const previous = staged && (option.perserveTargetMode || !download)
        ? await statOrMissing(fs, target) : undefined;
      if (mode === undefined && option.perserveTargetMode) mode = previous?.mode ?? option.fallbackMode;
      if (staged) {
        let directory = download ? path.dirname(target) : path.posix.dirname(target);
        if (!download && config?.targetId) {
          const privatePath = config.privateStageDirectory;
          if (!privatePath || !path.posix.isAbsolute(privatePath) ||
              !path.posix.relative(config.remotePath, privatePath).startsWith('../')) {
            throw codeError('safe_commit_unsupported', 'Choose a private staging directory or explicitly disable useTempFile for this Local connection.');
          }
          const privacy = await inspectPath(fs, privatePath, FileType.Directory, check);
          if (!privacy || (privacy.mode & 0o077)) throw codeError('private_stage_required', 'Choose a private staging directory with restricted permissions.');
          directory = privatePath;
          if (fs instanceof SFTPFileSystem && previous && !fs.supportsAtomicReplacement()) {
            throw codeError('safe_commit_unsupported', 'This server cannot replace the original atomically. Review useTempFile in Local settings.');
          }
        }
        output = download ? target + '.sftp-sync-' + randomUUID() + '.tmp'
          : path.posix.join(directory, '.sftp-sync-' + randomUUID() + '.tmp');
      }
      if (!download && uploadMode !== 'create') copy = await this._backup();
      if (!staged) await prepareDispatch();
      check();
      fd = await withFileDispatch(checkWire, () => this._target(() => existing && !staged && fs instanceof SFTPFileSystem
        ? fs.openExisting(output) : fs.open(output, staged || option.createOnly || (config?.assertCurrent && !existing) ? 'wx' : 'w',
          staged && !download ? 0o600 : mode)));
      prepared = true;
      const digest = option.onTransferSuccess || config?.targetId ? createHash('sha256') : undefined;
      if (digest) input.pause().on('data', chunk => digest.update(chunk));
      if (sourceError || input.errored) throw sourceError || input.errored;
      check();
      writing = true;
      await withFileDispatch(checkWire, () => this._target(() => fs.put(input, output, {
        mode: !download && staged && fs instanceof SFTPFileSystem ? undefined : mode, fd, autoClose: false,
      })));
      this._sha256 = digest?.digest('hex');
      if (!download && staged && fs instanceof SFTPFileSystem) {
        if (previous) await fs.preserveAttributes(fd, { ...previous, mode: mode ?? previous.mode });
        else if (mode !== undefined) await fs.fchmod(fd, mode);
      }
      if (option.atime && option.mtime) {
        try {
          check();
          await withFileDispatch(check, () => this._target(() => fs.futimes(fd,
            Math.floor(option.atime / 1000), Math.floor(option.mtime / 1000))));
        } catch {
          if (!hasWarnedModifedTimePermission) {
            hasWarnedModifedTimePermission = true;
            logger.warn('The server could not preserve the modification time.');
          }
        }
      }
      await close();
      if (download) {
        const planned = option.localDestination;
        const preflight = planned ? async () => {
          // Recheck after review, streaming, watcher verification and the durable intent.
          const verify = async () => {
            const actual = await requireSafeLocalPath(option.localBasePath!, target, {type:'file', allowMissingLeaf:true});
            check();
            planned.check(actual);
          };
          await verify();
          if (planned.sha256) {
            if (await hashStream(await fs.get(target)) !== planned.sha256) {
              throw codeError('conflict', 'The local sync destination changed. Review it before syncing again.');
            }
            await verify();
          }
        } : undefined;
        await this._target(() => commitDownload(target, output, () => commitLocalChange(source,check,async () => {
          if (!planned?.createOnly) return fs.renameAtomic(output, target);
          // A same-directory link claims a missing name without ever
          // replacing a file that appeared after the final check.
          try { await link(output, target); }
          catch (error) {
            if (error.code === 'EEXIST') throw codeError('target_exists','A local file appeared. Review it before continuing.');
            throw error;
          }
          await fs.unlink(output).catch(() => this._warn('File downloaded. Check the temporary file in its folder.'));
        }, {preflight,sha256:this._sha256})));
      } else if (staged) {
        if (this._sha256 && await hashStream(await fs.get(output)) !== this._sha256) {
          throw new Error('The staged file could not be verified. The original was not replaced.');
        }
        await prepareDispatch();
        writing = false;
        await withFileDispatch(checkWire, () => this._target(() => previous
          ? fs.renameAtomic(output, target) : fs.rename(output, target)));
      }
      if (option.restore) {
        check();
        if (!await inspectPath(fs, target, FileType.File, check) ||
            await hashStream(await fs.get(target)) !== option.restore.sha256) throw unknownTransfer();
      }
      committed = true;
      if (!download) {
        await changeConfirmed(target, this._sha256);
        if (config && (option.createOnly || (option.backup?.enabled && !existing))) {
          await recordBackupCreation(config, target).catch(() => this._warn('The file was created. Review its backup history.'));
        }
      }
    } catch (error) {
      if (dispatched && !committed) {
        const rejectedStor = fs instanceof FTPFileSystem && Number(error.code) === 550 &&
          input instanceof ReadStream && input.bytesRead === 0;
        if (refused || (serverRefused(error) && (!writing || rejectedStor))) {
          dispatched = false;
          await changeRejected(target);
          if (refused) throw refused;
        } else if (config?.targetId) {
          throw unknownTransfer();
        }
      }
      throw error;
    } finally {
      input.removeListener?.('error', onSourceError);
      if (!input.destroyed) input.destroy?.();
      await close().catch(() => undefined);
      if (staged && prepared && !committed && (download || !dispatched)) {
        try {
          if (!download) check();
          await fs.unlink(output);
        } catch { /* A closed session is never reopened to remove a staging object. */ }
      }
      if (copy) {
        await copy.finish(committed ? 'confirmed' : dispatched ? 'unknown' : 'unchanged')
          .catch(() => this._warn('The backup was created. Review retained versions before cleaning up.'));
      }
    }
  }
}
