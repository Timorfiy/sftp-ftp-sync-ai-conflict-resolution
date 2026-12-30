import * as vscode from 'vscode';
import { refreshRemoteExplorer } from '../shared';
import createFileHandler, { FileHandlerContext, reserveRemotePaths } from '../createFileHandler';
import { transfer, sync, TransferOption, SyncOption, TransferDirection, TransferLifecycleOption } from './transfer';
import { runHook } from '../../modules/hooks';
import { remoteBackupsProvider } from '../../modules/remoteBackups';
import { withRetry } from '../../helper';
import { createConflictLifecycle, UploadConflictAbortError } from './conflictCheck';
import { createTransferRetryOptions } from './retryOptions';
import { confirmBulkSync } from './bulkSyncConfirmation';
import {
  TransferOperation,
  TransferOperationResult,
} from '../../core/transferOperation';
import { reportError } from '../../helper';
import { TypedFailure } from '../../errors/actionable';
import { activityPrepared, activityStore, currentActivity, settleActivityChildren } from '../../modules/activity';
import { currentTrace } from '../../access/trace';
import logger from '../../logger';

export { createTransferRetryOptions } from './retryOptions';

function followUpWarning(message: string) {
  const trace = currentTrace();
  if (trace) trace.entry.warning = 'follow_up_failed';
  const group = currentActivity()?.group;
  const item = group && [...group.items.values()].find(row => row.status === 'completed' && row.kind !== 'mkdir');
  if (item) activityStore.update(item, { warnings: [...item.warnings, message] });
  logger.warn(message);
}

async function postHook(...args: Parameters<typeof runHook>) {
  try { await runHook(...args); }
  catch { followUpWarning('Transfer confirmed. Check the post-transfer hook before running it separately.'); }
}

function refreshBackups() {
  try { remoteBackupsProvider.refresh(); }
  catch { followUpWarning('Transfer confirmed. Refresh Backups.'); }
}

async function refreshTree(...args: Parameters<typeof refreshRemoteExplorer>) {
  try { await refreshRemoteExplorer(...args); }
  catch { followUpWarning('Transfer confirmed. Refresh Remote Explorer.'); }
}

async function collectAndRun(ctx:FileHandlerContext, lifecycle:TransferLifecycleOption,
  scheduler, collect: (options:Pick<TransferLifecycleOption,'reserveParent'|'batch'>) => Promise<unknown>): Promise<TransferOperationResult> {
  const claim = () => reserveRemotePaths(ctx,[ctx.target.remoteFsPath],false);
  let release: ReturnType<typeof claim> | undefined;
  const reviews = lifecycle.reviews || [];
  const trace = currentTrace();
  // MCP owns a separate plan, including paths for other services.
  const batch: TransferLifecycleOption['batch'] = trace?.entry.source==='User' ? {paths:[],deletions:[]} : undefined;
  try {
    release = claim();
    try {
      await collect({reserveParent:parent=>release!.include(parent),batch});
    } finally {
      // Keep the part we discovered even if another child failed. Single
      // file commands already have an intent or a shared selection receipt.
      if (batch?.paths.length && trace) {
        const single = batch.paths.length===1 && batch.paths[0].path===ctx.target.remoteFsPath;
        const selection = trace.entry.batchId && /^(upload|download)$/.test(trace.entry.action);
        if (!single || selection) await trace.plan(batch.paths);
        batch.paths=[];
      }
    }
    if (batch) for (const remove of batch.deletions) await remove();
    if (reviews.length) {
      // Collection can create directories and sync can remove extra files.
      // Finish those steps first. During review the scheduler is paused, so
      // other callers can use this directory without overlapping a mutation.
      release();
      release = undefined;
      await settleActivityChildren(reviews.map(review=>review.prepare()));
      ctx.config.assertCurrent?.(ctx.target.localFsPath);
      release = claim();
      reviews.length = 0;
    }
    activityPrepared();
    return await scheduler.run();
  } catch (error) {
    scheduler.stop?.();
    await Promise.allSettled(reviews.splice(0).map(review=>review.fail(error)));
    throw error;
  } finally {
    if (batch) batch.deletions.length=0;
    release?.();
  }
}

function reportTransferWarnings(
  result: TransferOperationResult,
  operation: string,
  protocol: string
): void {
  if (result.warnings <= 0) {
    return;
  }
  void reportError(
    new TypedFailure(
      'backup.overwrite-failed',
      'One or more configured overwrite backups failed.',
      { partialResult: result }
    ),
    {
      operation,
      protocol: protocol === 'ftp' ? 'ftp' : 'sftp',
      retrySafety: 'unsafe',
    }
  );
}

function createTransferHandle(direction: TransferDirection) {
  return async function handle(this: FileHandlerContext, option) {
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const hooks = this.config.hooks;
    const hookCtx = {
      localPath: localFsPath,
      remotePath: remoteFsPath,
      host: this.config.host,
      protocol: this.config.protocol,
    };
    const workspacePath = this.fileService.workspace;

    const isUpload = direction === TransferDirection.LOCAL_TO_REMOTE;
    const preHook = isUpload ? 'preUpload' : 'preDownload';
    const postHookType = isUpload ? 'postUpload' : 'postDownload';
    const lifecycle:TransferLifecycleOption = {...createConflictLifecycle(this, currentActivity()?.origin === 'watcher'),reviews:[]};
    const operation = new TransferOperation();

    this.config.assertCurrent?.(localFsPath);
    await runHook(preHook, hooks, hookCtx, workspacePath);
    this.config.assertCurrent?.(localFsPath);

    let result: TransferOperationResult;
    try {
      result = await withRetry(
        async () => {
          const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
          const scheduler = this.fileService.createTransferScheduler(
            this.config.concurrency,
            operation
          );
          let transferConfig;
          if (direction === TransferDirection.REMOTE_TO_LOCAL) {
            transferConfig = {
              srcFsPath: remoteFsPath,
              srcFs: remoteFs,
              targetFsPath: localFsPath,
              targetFs: localFs,
              transferOption: {
                ...option,
                ...lifecycle,
              },
              transferDirection: TransferDirection.REMOTE_TO_LOCAL,
            };
          } else {
            transferConfig = {
              srcFsPath: localFsPath,
              srcFs: localFs,
              targetFsPath: remoteFsPath,
              targetFs: remoteFs,
              transferOption: {
                ...option,
                ...lifecycle,
              },
              filePerm: this.config.filePerm,
              dirPerm: this.config.dirPerm,
              transferDirection: TransferDirection.LOCAL_TO_REMOTE,
            };
          }
          const transferResult = await collectAndRun(this,lifecycle,scheduler, internal => {
            Object.assign(transferConfig.transferOption,internal);
            return transfer(transferConfig, task => scheduler.add(task), this.downloadTarget);
          });

          if (isUpload) {
            refreshBackups();
          }
          return transferResult;
        },
        createTransferRetryOptions(this, direction)
      );
    } catch (error) {
      if (error instanceof UploadConflictAbortError) {
        return;
      }
      throw error;
    }

    await postHook(postHookType, hooks, hookCtx, workspacePath);
    reportTransferWarnings(result, isUpload ? 'upload' : 'download', this.config.protocol);
  };
}

const uploadHandle = createTransferHandle(TransferDirection.LOCAL_TO_REMOTE);
const downloadHandle = createTransferHandle(TransferDirection.REMOTE_TO_LOCAL);

export const sync2Remote = createFileHandler<SyncOption>({
  name: 'sync Local → Remote',
  async beforeHandle(option) {
    if (this.config.conflictCheck && option.delete && !option.bothDiretions) {
      await vscode.window.showWarningMessage(
        'SFTP Sync AI blocked Sync Local → Remote.',
        {
          modal: true,
          detail:
            'conflictCheck cannot safely be combined with syncOption.delete. Disable delete or use Upload File/Folder.',
        }
      );
      return false;
    }

    const direction = option.bothDiretions
      ? 'bothDirections'
      : 'localToRemote';
    return confirmBulkSync({
      direction,
      connectionLabel: this.connectionLabel,
      localPath: this.target.localFsPath,
      remotePath: this.target.remoteFsPath,
      deleteDestination: direction === 'localToRemote' && !!option.delete,
      backup: this.config.backup,
    });
  },
  async handle(option) {
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const hooks = this.config.hooks;
    const hookCtx = {
      localPath: localFsPath,
      remotePath: remoteFsPath,
      host: this.config.host,
      protocol: this.config.protocol,
    };
    const workspacePath = this.fileService.workspace;

    await runHook('preSync', hooks, hookCtx, workspacePath);

    option.filePerm = this.config.filePerm;
    option.dirPerm = this.config.dirPerm;
    const lifecycle:TransferLifecycleOption = {...createConflictLifecycle(this, true),reviews:[]};
    const operation = new TransferOperation();

    let result: TransferOperationResult;
    try {
      result = await withRetry(
        async () => {
          const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
          const scheduler = this.fileService.createTransferScheduler(
            this.config.concurrency,
            operation
          );
          const transferResult = await collectAndRun(this,lifecycle,scheduler, internal => sync(
            {
              srcFsPath: localFsPath,
              srcFs: localFs,
              targetFsPath: remoteFsPath,
              targetFs: remoteFs,
              transferOption: {
                ...option,
                ...lifecycle,
                ...internal,
              },
              transferDirection: TransferDirection.LOCAL_TO_REMOTE,
            },
            task => scheduler.add(task)
          ));

          refreshBackups();
          return transferResult;
        },
        createTransferRetryOptions(this, TransferDirection.LOCAL_TO_REMOTE)
      );
    } catch (error) {
      if (error instanceof UploadConflictAbortError) {
        return;
      }
      throw error;
    }

    await postHook('postSync', hooks, hookCtx, workspacePath);
    reportTransferWarnings(result, 'sync local to remote', this.config.protocol);
  },
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      ignore: config.ignore,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
      backup: config.backup,
      remotePath: config.remotePath,
      localBasePath: this.fileService.baseDir,
    };
  },
  afterHandle() {
    void refreshTree(this.target, true);
  },
});

export const sync2Local = createFileHandler<SyncOption>({
  name: 'sync Remote → Local',
  async beforeHandle(option) {
    if (!option.delete) {
      return true;
    }
    return confirmBulkSync({
      direction: 'remoteToLocal',
      connectionLabel: this.connectionLabel,
      localPath: this.target.localFsPath,
      remotePath: this.target.remoteFsPath,
      deleteDestination: true,
      backup: this.config.backup,
    });
  },
  async handle(option) {
    const localFs = this.fileService.getLocalFileSystem();
    const { localFsPath, remoteFsPath } = this.target;
    const hooks = this.config.hooks;
    const hookCtx = {
      localPath: localFsPath,
      remotePath: remoteFsPath,
      host: this.config.host,
      protocol: this.config.protocol,
    };
    const workspacePath = this.fileService.workspace;
    const lifecycle:TransferLifecycleOption = {...createConflictLifecycle(this, true),reviews:[]};
    const operation = new TransferOperation();

    await runHook('preSync', hooks, hookCtx, workspacePath);

    await withRetry(
      async () => {
        const remoteFs = await this.fileService.getRemoteFileSystem(this.config);
        const scheduler = this.fileService.createTransferScheduler(
          this.config.concurrency,
          operation
        );
        await collectAndRun(this,lifecycle,scheduler, internal => sync(
          {
            srcFsPath: remoteFsPath,
            srcFs: remoteFs,
            targetFsPath: localFsPath,
            targetFs: localFs,
            transferOption: {
              ...option,
              ...lifecycle,
              ...internal,
            },
            transferDirection: TransferDirection.REMOTE_TO_LOCAL,
          },
          task => scheduler.add(task)
        ));
      },
      createTransferRetryOptions(this, TransferDirection.REMOTE_TO_LOCAL)
    );

    await postHook('postSync', hooks, hookCtx, workspacePath);
  },
  transformOption() {
    const config = this.config;
    const syncOption = config.syncOption || {};
    return {
      perserveTargetMode: false,
      ignore: config.ignore,
      delete: syncOption.delete,
      skipCreate: syncOption.skipCreate,
      ignoreExisting: syncOption.ignoreExisting,
      update: syncOption.update,
    };
  },
});

export const upload = createFileHandler<TransferOption>({
  name: 'upload',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      ignore: config.ignore,
      backup: config.backup,
      remotePath: config.remotePath,
      localBasePath: this.fileService.baseDir,
    };
  },
  afterHandle() {
    void refreshTree(this.target, this.fileService);
  },
});

export const uploadFile = createFileHandler<TransferOption>({
  name: 'upload file',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.filePerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      ignore: config.ignore,
      backup: config.backup,
      remotePath: config.remotePath,
      localBasePath: this.fileService.baseDir,
    };
  },
  afterHandle() {
    void refreshTree(this.target, false);
  },
});

export const uploadFolder = createFileHandler<TransferOption>({
  name: 'upload folder',
  handle: uploadHandle,
  transformOption() {
    const config = this.config;
    return {
      perserveTargetMode: config.protocol === 'sftp' && !config.dirPerm,
      useTempFile: config.useTempFile,
      openSsh: config.openSsh,
      ignore: config.ignore,
      backup: config.backup,
      remotePath: config.remotePath,
      localBasePath: this.fileService.baseDir,
    };
  },
  afterHandle() {
    void refreshTree(this.target, true);
  },
});

export const download = createFileHandler<TransferOption>({
  name: 'download',
  handle: downloadHandle,
  transformOption() {
    return {
      perserveTargetMode: false,
      ignore: this.config.ignore,
    };
  },
});

export const downloadFile = createFileHandler<TransferOption>({
  name: 'download file',
  handle: downloadHandle,
  transformOption() {
    return {
      perserveTargetMode: false,
      ignore: this.config.ignore,
    };
  },
});

export const downloadFolder = createFileHandler<TransferOption>({
  name: 'download folder',
  handle: downloadHandle,
  transformOption() {
    return {
      perserveTargetMode: false,
      ignore: this.config.ignore,
    };
  },
});
