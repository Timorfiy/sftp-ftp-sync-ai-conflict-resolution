import * as fs from 'fs';
import * as path from 'path';
import { backup, fileOperations, FileSystem, FileType, FTPFileSystem } from '../core';
import { activeScope } from '../access/scope';
import { activityConnection, reserveRemotePaths } from '../fileHandlers/createFileHandler';
import { prepareDeletion } from '../fileHandlers/remove';
import { changeRemote, inspectPath, serverRefused } from '../core/fs/guardedPath';
import { withFileDispatch } from '../core/fs/dispatch';
import { beforeChange, changeConfirmed, changeRejected, currentTrace } from '../access/trace';
import { refreshAfterRename } from '../fileHandlers/rename';
import { refreshRemoteParent } from '../fileHandlers/shared';
import { sameMetadata } from '../fileHandlers/transfer/conflictCheck';
import { getRemoteBaseline, recordRemoteChange, wasRemoteRemoved } from '../fileHandlers/transfer/remoteBaseline';
import { isConnectionError } from '../helper/error';
import { requireSafeLocalPath, SafeLocalPathError } from '../helper/safeLocalPath';
import { localPathContains } from '../helper/localPaths';
import { withRetry } from '../helper/retry';
import logger from '../logger';
import { activityStore, ActivityConnection } from '../modules/activity';
import { remoteBackupsProvider } from '../modules/remoteBackups';
import { suppressWatcherFor } from '../modules/watcherSuppression';
import { checkLocal, FileCheckError, FilePlan, inspectRemote, planFiles } from './filePaths';
import type { RemoteFileRunner } from './uploadBridge';
import type { FileJob, FileOutcome } from './uploadContract';

const posix = path.posix;
const unknown: FileOutcome = {
  status: 'unknown', message: 'Cannot verify the outcome. Inspect both remote paths before taking further action.',
};

async function checkBackup(plan: FilePlan, remoteFs: FileSystem): Promise<boolean> {
  const { config, fileService } = plan.ctx;
  const settings = config.backup;
  if (!settings?.enabled || !settings.onDelete || settings.versions <= 0) return false;
  if (config.targetId) {
    try { await backup.checkBackupLocation({ config, remoteFs, localBasePath: fileService.baseDir }); }
    catch { throw new FileCheckError('Required backup location is not available or confirmed. Nothing deleted.'); }
    return true;
  }
  // Remote backup folders are rooted under remotePath. We cannot prove that
  // a web server won't serve them. Never silently change the storage location.
  if (settings.location !== 'local' || !settings.folder || path.isAbsolute(settings.folder) ||
    settings.folder.split(/[\\/]/).includes('..')) {
    throw new FileCheckError('Required backup has no verifiable private local location. Nothing deleted.');
  }
  const root = path.join(fileService.baseDir, settings.folder);
  const dir = backup.getBackupDirForTarget(plan.from, settings.folder, config.remotePath, root, path);
  if (!localPathContains(root, dir) || root === fileService.baseDir) {
    throw new FileCheckError('Invalid delete backup path.');
  }
  await requireSafeLocalPath(fileService.workspace, dir, { type: 'directory', allowMissingLeaf: true });
  return true;
}

async function sourceConflict(plan: FilePlan, stat: { mtime: number; size: number }, sha256: string) {
  const { ctx, from, localTo } = plan;
  const baseline = await getRemoteBaseline(ctx.config, from);
  if (baseline) {
    if (baseline.sha256) return baseline.sha256 !== sha256 ? 'remote-changed' : undefined;
    if (stat.mtime <= 0 || !Number.isFinite(stat.mtime)) return 'timestamp-unavailable';
    return sameMetadata(stat, baseline) ? undefined : 'remote-changed';
  }
  if (await wasRemoteRemoved(ctx.config, from)) return 'remote-recreated';
  if (!ctx.config.conflictCheck) return;
  // A pre-existing project may have no transfer history. Identical saved
  // bytes at either local name are proof even after a local rename.
  for (const file of [ctx.target.localFsPath, localTo]) {
    if (!file) continue;
    const local = await requireSafeLocalPath(ctx.fileService.workspace, file, { type: 'file', allowMissingLeaf: true });
    if (local?.size === stat.size && await backup.hashStream(fs.createReadStream(file)) === sha256) return;
  }
  return 'baseline-missing';
}

async function inspect(plan: FilePlan, remote: FileSystem) {
  const { ctx, from, to, caseOnly } = plan;
  const root = ctx.config.remotePath;
  const source = await inspectRemote(remote, root, from, caseOnly ? to : undefined);
  const target = to ? await inspectRemote(remote, root, to, caseOnly ? from : undefined) : undefined;
  return { source, target };
}

async function preflight(plan: FilePlan, remote: FileSystem): Promise<FileOutcome & { sha256?: string }> {
  const { ctx, from, to } = plan;
  const { source, target } = await inspect(plan, remote);
  const allow = activeScope()?.canCreateParent;
  if (allow && target?.missing.some(dir=>!allow(dir))) {
    throw new FileCheckError('Creating the destination folders is outside the current file permission.');
  }
  if (to && target?.stat) {
    if (!source.stat) {
      const known = await getRemoteBaseline(ctx.config, to);
      if (known?.previousPaths?.[0] === from && await wasRemoteRemoved(ctx.config, from) &&
        known.sha256 && known.sha256 === known.movedSha256 &&
        known.sha256 === await backup.hashStream(await remote.get(to))) return { status: 'alreadyMoved' };
    }
    return { status: 'targetExists', message: 'The destination exists. No file was overwritten.' };
  }
  if (!source.stat) return { status: 'notFound', message: 'Source file not found on the server.' };
  const sha256 = await backup.hashStream(await remote.get(from));
  const reason = await sourceConflict(plan, source.stat, sha256);
  if (reason) return { status: 'conflict', reason,
    message: 'Review the remote file and reconcile the source using the extension before retrying. Never force overwrite.' };
  const details = to ? {
    directoriesNeeded: target!.missing.map(dir => posix.relative(ctx.config.remotePath, dir)),
  } : { backupRequired: await checkBackup(plan, remote) };
  return { status: 'ready', sha256, ...details };
}

function connectionLost(error: unknown): boolean {
  return isConnectionError(error) || /timeout|timed out|socket hang up|no response|channel closed/i.test(String(error));
}

async function executeFile(plan: FilePlan, job: FileJob, cancelled: () => boolean,
  reserveParent: (path:string) => void): Promise<FileOutcome> {
  const { ctx, from, to } = plan;
  const { fileService, config } = ctx;
  const check = () => {
    if (cancelled()) throw new FileCheckError('Operation cancelled before dispatch.', 'cancelled');
    config.assertCurrent?.(ctx.target.localFsPath);
    if (plan.localTo) config.assertCurrent?.(plan.localTo);
  };
  const connect = () => {
    check();
    return fileService.getRemoteFileSystem(config, true);
  };
  const reconnect = () => fileService.clearRemoteFileSystem(config);
  const maxAttempts = config.requireManualConnection ? 1 : 2;
  const { remote, result } = await withRetry(async () => {
    check();
    await checkLocal(plan);
    const remote = await connect();
    check();
    return { remote, result: await preflight(plan, remote) };
  }, { maxAttempts, shouldRetry: connectionLost, onRetry: reconnect });
  const { sha256, ...outcome } = result;
  check();
  if (job.dryRun) return outcome;
  if (!to && outcome.status === 'notFound') await recordRemoteChange(config, from);
  if (!sha256 || outcome.status !== 'ready') return outcome;

  const details: Partial<FileOutcome> & { createdDirectories?: string[] } = {};
  let copy: backup.PreparedBackup | undefined;
  let copyOutcome: backup.CopyOutcome = 'unchanged';
  let sent = false;
  try {
    if (to) {
      details.directoriesCreated = false;
      details.createdDirectories = [];
      if (outcome.directoriesNeeded?.length) reserveParent(posix.join(config.remotePath, outcome.directoriesNeeded[0]));
      for (const dir of outcome.directoriesNeeded || []) {
        check();
        const parent = posix.join(config.remotePath, dir);
        if (await inspectPath(remote, parent, FileType.Directory, check)) continue;
        await changeRemote(parent, check,
          () => remote instanceof FTPFileSystem ? remote.mkdirSingle(parent) : fileOperations.createDir(parent, remote, {}),
          { verify: async () => {
            if (!await inspectPath(remote, parent, FileType.Directory, check)) throw new FileCheckError('Unsafe destination directory.');
          } });
        details.directoriesCreated = true;
        details.createdDirectories.push(dir);
      }
    } else {
      details.backupCreated = false;
      if (outcome.backupRequired) {
        try {
          copy = await prepareDeletion(ctx, from, remote, sha256);
          if (!copy) throw new Error('Backup missing.');
          details.backupCreated = true;
        } catch {
          return { status: 'failed', backupCreated: false, message: 'Required delete backup failed. Nothing deleted.' };
        }
      }
    }

    // Do the last network check after recording intent. No other local
    // persistence should separate that observation from the actual mutation.
    check();
    let verify: FileSystem | undefined = remote;
    await beforeChange(from, sha256, copy?.id);
    try {
      check();
      await checkLocal(plan);
      const sourceCheck = await inspectRemote(remote, config.remotePath, from, plan.caseOnly ? to : undefined);
      if (!sourceCheck.stat || await backup.hashStream(await remote.get(from)) !== sha256) {
        await changeRejected(from);
        return { status: 'conflict', reason: 'remote-changed', message: 'Source changed during preflight.', ...details };
      }
      const before = await inspect(plan, remote);
      if (before.target?.stat) {
        await changeRejected(from);
        return { status: 'targetExists', ...details };
      }
      if (before.target?.missing.length) throw new FileCheckError('Destination directory disappeared.');
      if (!before.source.stat || !sameMetadata(before.source.stat, sourceCheck.stat)) {
        await changeRejected(from);
        return { status: 'conflict', reason: 'remote-changed', message: 'Source changed during verification.', ...details };
      }
      check();
      sent = true;
      copyOutcome = 'unknown';
      await withFileDispatch(check, () => to ? fileOperations.rename(from, to, remote) : fileOperations.removeFile(from, remote, {}));
    } catch (error) {
      if (!sent || serverRefused(error)) {
        await changeRejected(from);
        copyOutcome = 'unchanged';
        if (!sent) throw error;
        return { status: 'failed', ...details, message: 'Server rejected the operation. Check permissions and server support.' };
      }
      if (config.requireManualConnection) return { ...unknown, ...details };
      // Only a safe observation is repeated, never the mutation.
      reconnect();
      verify = undefined;
    }
    const { source, target, digest } = await withRetry(async () => {
      check();
      if (!verify) verify = await connect();
      const state = await inspect(plan, verify);
      const digest = to && state.target?.stat && !state.source.stat
        ? await backup.hashStream(await verify.get(to)) : undefined;
      return { ...state, digest };
    }, {
      maxAttempts, shouldRetry: connectionLost,
      onRetry: () => { reconnect(); verify = undefined; },
    });
    if (source.stat || source.missing.length || (to && digest !== sha256)) return { ...unknown, ...details };
    copyOutcome = 'confirmed';
    try {
      await changeConfirmed(from, sha256);
      await backup.recordBackupChange(config, from, to);
      await recordRemoteChange(config, from, to && target?.stat
        ? { path: to, metadata: { ...target.stat, sha256 } } : undefined);
      suppressWatcherFor(ctx.target.localFsPath);
      if (plan.localTo) suppressWatcherFor(plan.localTo);
      if (to) refreshAfterRename(ctx, to);
      else refreshRemoteParent(fileService, config, from);
      remoteBackupsProvider.refresh();
    } catch {
      details.message = 'Remote change confirmed. Refresh the file and backup history.';
    }
    return { status: to ? job.kind === 'rename_files' ? 'renamed' : 'moved' : 'deleted', ...details };
  } catch (error) {
    return { ...(sent || error.code === 'outcome_unknown' ? unknown : failure(error)), ...details };
  } finally {
    await copy?.finish(copyOutcome).catch(() => logger.warn('Review the retained backups before cleaning up.'));
  }
}

function failure(error: unknown): FileOutcome {
  if (error instanceof FileCheckError) return { status: error.status, message: error.message };
  if ((error as {code?:string})?.code === 'path_busy') return { status:'blocked', message:'Another operation is using this path.' };
  if (error instanceof SafeLocalPathError) return { status: 'blocked', message: 'Unsafe local component: ' + error.reason };
  if (connectionLost(error)) return { status: 'failed', message: 'Connection lost before dispatch. Check connectivity.' };
  return { status: 'failed', message: 'Cannot verify or prepare this file. Check permissions, credentials, trusted host key and server support.' };
}

export const runMcpFiles: RemoteFileRunner = async (workspace, job, save, signal, ready) => {
  const plans = planFiles(workspace, job);
  const connections = plans.map(plan => plan && activityConnection(plan.ctx));
  const fallback: ActivityConnection = { key: workspace, label: path.basename(workspace),
    workspace, basePath: workspace, remotePath: '', protocol: '' };
  const label = 'MCP ' + job.kind + (job.dryRun ? ' (dry run)' : '');
  const group = activityStore.begin(label, 'ai', connections.find(Boolean) || fallback, true);
  const record = currentTrace()?.entry;
  if (record) group.receipt = {connectionId:record.connectionId,operationId:record.operationId};
  group.entered = true;
  const cancel = () => activityStore.cancel(group.id);
  signal.addEventListener('abort', cancel, { once: true });
  const items = job.files.map((file, i) => {
    const plan = plans[i];
    const local = plan?.ctx.target.localFsPath || path.join(workspace, 'Request ' + (i + 1));
    const item = activityStore.discover(group, connections[i] || fallback, 'path' in file ? 'delete' : 'rename',
      local, plan ? [plan.from, plan.to].filter(Boolean).join(' → ') : '', i);
    let stopped = false;
    item.cancel = () => { stopped = true; };
    return { item, cancelled: () => stopped || group.cancelRequested || signal.aborted };
  });
  try {
    await ready;
    for (const [i, file] of job.files.entries()) {
      const { item, cancelled } = items[i];
      const plan = plans[i];
      if (cancelled()) file.status = 'cancelled';
      if (plan && file.status === 'pending') {
        activityStore.update(item, { status: 'running', attempts: 1 });
        let release: ReturnType<typeof reserveRemotePaths> | undefined;
        try {
          release = reserveRemotePaths(plan.ctx, plan.to ? [plan.from, plan.to] : [plan.from], true);
          Object.assign(file, await executeFile(plan, job, cancelled, release.include));
        } catch (error) {
          Object.assign(file, release ? failure(error) : { status: 'blocked', message: 'Another operation is using this path.' });
        } finally { release?.(); }
      }
      const completed = ['deleted', 'moved', 'renamed', 'alreadyMoved', 'ready'].includes(file.status) ||
        (job.kind === 'delete_files' && file.status === 'notFound');
      activityStore.update(item, {
        status: completed ? 'completed' : file.status === 'cancelled' ? 'cancelled' : 'failed',
        outcome: file.status, warnings: completed || !file.message ? [] : [file.message],
      });
      logger.info(`${label} ${job.operationId} [${i + 1}/${job.files.length}] ${file.status}`);
      await save();
    }
  } finally {
    signal.removeEventListener('abort', cancel);
    group.owners--;
    activityStore.finish(group);
  }
};
