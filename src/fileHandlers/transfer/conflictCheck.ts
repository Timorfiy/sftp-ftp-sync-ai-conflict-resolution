import { randomUUID } from 'crypto';
import { activeScope } from '../../access/scope';
import { codeError } from '../../access/storage';
import { FileType } from '../../core/fs/fileSystem';
import { hashStream } from '../../core/backup';
import type { FileStats } from '../../core/fs/fileSystem';
import { TransferDirection } from '../../core/transferTask';
import logger from '../../logger';
import type { FileHandlerContext } from '../createFileHandler';
import type {
  FileTransferContext,
  TransferLifecycleOption,
} from './transfer';
import {
  acceptBatchOverwrite,
  captureConflict,
  markConflictFailed,
  markConflictUploaded,
  markConflictUploading,
  waitForConflictDecision,
} from './conflictBridge';
import type { UploadConflictReason } from './conflictBridge';
import {
  getRemoteBaseline,
  recordRemoteBaseline,
  wasRemoteRemoved,
  RemoteBaseline,
} from './remoteBaseline';

export type { UploadConflictReason } from './conflictBridge';

export class UploadConflictAbortError extends Error {
  constructor() {
    super('Upload cancelled because the remote file may have changed.');
    this.name = 'UploadConflictAbortError';
  }
}

export function sameMetadata(
  a: Pick<FileStats, 'mtime' | 'size'>,
  b: Pick<FileStats, 'mtime' | 'size'>
): boolean {
  return Math.floor(a.mtime / 1000) === Math.floor(b.mtime / 1000) && a.size === b.size;
}

export function detectUploadConflict(
  local: Pick<FileStats, 'mtime' | 'size'>,
  remote: Pick<FileStats, 'mtime' | 'size'>,
  baseline?: RemoteBaseline
): UploadConflictReason | undefined {
  if (remote.mtime <= 0) {
    return 'timestamp-unavailable';
  }
  if (sameMetadata(local, remote)) {
    return undefined;
  }
  if (!baseline) {
    return 'baseline-missing';
  }
  return sameMetadata(remote, baseline) ? undefined : 'remote-changed';
}

function isNotFoundError(error: any): boolean {
  return error?.code === 'ENOENT' || error?.code === 2 || error?.message === 'file not exist';
}

async function remoteStatOrUndefined(
  context: FileTransferContext
): Promise<FileStats | undefined> {
  try {
    return await context.targetFs.lstat(context.targetFsPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

export function createConflictLifecycle(
  handlerContext: FileHandlerContext, automatic = false
): TransferLifecycleOption {

  let overwriteAll = false;
  const batchId = randomUUID();

  return {
    serviceConfig: handlerContext.config,
    localBasePath: handlerContext.fileService?.baseDir,
    agentUpload: !!handlerContext.onUploadConflict,
    skipUpload: automatic ? remote => wasRemoteRemoved(handlerContext.config, remote) : undefined,
    async beforeFileTransfer(context) {
      if (
        !handlerContext.config.conflictCheck ||
        context.fileType !== FileType.File ||
        context.transferDirection !== TransferDirection.LOCAL_TO_REMOTE
      ) {
        return;
      }

      const remote = await remoteStatOrUndefined(context);
      if (remote && activeScope()?.uploadMode === 'create') {
        throw codeError('file_access_denied','A create-only grant cannot review or overwrite an existing file.');
      }
      if (!remote) {
        context.checkedRemote = null;
        return;
      }

      const local = {
        mtime: context.sourceMtime,
        size: context.sourceSize,
      };
      const baseline = await getRemoteBaseline(handlerContext.config, context.targetFsPath);
      const reason = baseline?.movedSha256 && baseline.sha256 && remote.type === FileType.File
        ? (await hashStream(await context.targetFs.get(context.targetFsPath)) === baseline.sha256 ? undefined : 'remote-changed')
        : detectUploadConflict(local, remote, baseline);
      if (!reason) {
        context.checkedRemote = {size:remote.size,mtime:remote.mtime};
        return;
      }

      const session = await captureConflict(
        handlerContext.fileService.workspace,
        batchId,
        context,
        reason,
        remote,
        baseline,
        handlerContext
      );
      await handlerContext.onUploadConflict?.(session.record.id, session.record.revision);

      if (overwriteAll) {
        const accepted = await acceptBatchOverwrite(session, context);
        if (!accepted) {
          overwriteAll = false;
        } else {
          context.conflictOverwrite = reason === 'remote-changed';
          context.expectedRemoteSha256 = session.record.remote?.sha256 || undefined;
          context.expectedLocalSha256 = session.record.local?.sha256 || undefined;
          context.conflictReport = await markConflictUploading(session);
          return;
        }
      }

      const decision = await waitForConflictDecision(session, context);
      if (decision === 'cancel') {
        logger.info(`Upload blocked by conflict check: ${context.targetFsPath}`);
        throw new UploadConflictAbortError();
      }
      if (decision === 'overwrite_all') {
        overwriteAll = true;
      }

      context.conflictOverwrite = reason === 'remote-changed';
      context.expectedRemoteSha256 = session.record.remote?.sha256 || undefined;
      context.expectedLocalSha256 = session.record.local?.sha256 || undefined;
      context.conflictReport = await markConflictUploading(session);
    },

    async afterFileTransfer(context) {
      if (context.fileType !== FileType.File) {
        return;
      }

      if (context.conflictReport) {
        await markConflictUploaded(context.conflictReport);
      }

      try {
        const upload = context.transferDirection === TransferDirection.LOCAL_TO_REMOTE;
        if (upload && handlerContext.config.conflictCheck) {
          const remote = await context.targetFs.lstat(context.targetFsPath);
          await recordRemoteBaseline(handlerContext.config, context.targetFsPath, { ...remote, sha256: context.sha256 });
        } else {
          await recordRemoteBaseline(handlerContext.config, upload ? context.targetFsPath : context.srcFsPath, {
            mtime: context.sourceMtime,
            size: context.sourceSize,
            sha256: context.sha256,
          });
        }
      } catch (error) {
        logger.warn(`Could not record remote baseline for ${context.targetFsPath}: ${error.message}`);
      }
    },

    async afterFileTransferError(context, error) {
      if (context.conflictReport) {
        await markConflictFailed(context.conflictReport, error);
      }
    },
  };
}
