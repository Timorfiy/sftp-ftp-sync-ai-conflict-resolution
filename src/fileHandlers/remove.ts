import * as path from 'path';
import { lstatSync } from 'fs';
import { currentActivity } from '../modules/activity';
import { codeError } from '../access/storage';
import { currentTrace } from '../access/trace';
import { refreshRemoteExplorer } from './shared';
import { backup, FileEntry, FileType, FileSystem } from '../core';
import { assertChild, changeRemote, inspectPath } from '../core/fs/guardedPath';
import { toLocalPath } from '../helper/paths';
import localFs from '../core/localFs';
import createFileHandler, { FileHandlerContext } from './createFileHandler';
import { FileHandleOption } from './option';
import { remoteBackupsProvider } from '../modules/remoteBackups';
import logger from '../logger';
import { isConflictStatePathOrAncestor } from './transfer/conflictStateIsolation';
import { recordRemoteChange } from './transfer/remoteBaseline';

export async function prepareDeletion(
  ctx: FileHandlerContext, file: string, remoteFs: FileSystem, expectedSha256: string
): Promise<backup.PreparedBackup | undefined> {
  const { config, fileService } = ctx;
  const settings = config.backup;
  if (!settings?.enabled || !settings.onDelete || settings.versions <= 0) return;
  if (config.targetId) {
    return backup.prepareBackup({ config, remoteFs, localBasePath: fileService.baseDir }, file,
      { deleting: true, expectedSha256 });
  }
  if (settings.location !== 'local') throw new backup.DeleteBackupPreflightError(0, 1);
  const storage = { fs: localFs, root: path.join(fileService.baseDir, settings.folder), pathResolver: path };
  const n = await backup.backupBeforeDelete(file, remoteFs, settings, config.remotePath, storage, expectedSha256);
  if (n !== 1) throw new backup.DeleteBackupPreflightError(0, 1);
  return { id: '', sha256: expectedSha256, finish: async () => {} };
}

interface Removal {
  name: string;
  type: FileType;
  sha256?: string;
  metadata?: Pick<FileEntry, 'size' | 'mtime'>;
}

async function inventory(ctx: FileHandlerContext, fs: FileSystem, root: string, required: boolean) {
  const rows: Removal[] = [];
  const { config, fileService } = ctx;
  const visit = async (name: string) => {
    const file = toLocalPath(name, config.remotePath, fileService.baseDir);
    const check = () => config.assertCurrent?.(file);
    check();
    if (config.ignore?.(file) || isConflictStatePathOrAncestor(file)) throw new Error('The folder contains a protected or excluded entry.');
    const stat = await inspectPath(fs, name, undefined, check);
    if (!stat) throw new Error('The deletion target changed. Refresh Remote Explorer.');
    if (stat.type === FileType.Directory) {
      const entries = await fs.list(name);
      for (const entry of entries.sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1)) {
        if (!entry.name || /[\\/\p{Cc}]/u.test(entry.name) || entry.name === '.' || entry.name === '..') {
          throw new Error('The folder contains an ambiguous filename.');
        }
        await visit(path.posix.join(name, entry.name));
      }
    }
    const row: Removal = { name, type: stat.type };
    if (stat.type === FileType.File) {
      if (required) row.sha256 = await backup.hashStream(await fs.get(name));
      else row.metadata = { size: stat.size, mtime: stat.mtime };
    }
    rows.push(row);
  };
  await visit(root);
  return rows;
}

export const removeRemote = createFileHandler<FileHandleOption & { skipDir?: boolean }>({
  name: 'removeRemote',
  async handle(option) {
    const { config, target, fileService } = this;
    const root = target.remoteFsPath;
    assertChild(config.remotePath, root);
    const beforeDispatch = currentActivity()?.origin === 'watcher' ? () => {
      // A replacement may have appeared while the server was listing files,
      // creating backups or waiting for the control connection. Fail closed
      // on every result except a definite ENOENT, including a broken link.
      if (lstatSync(target.localFsPath, {throwIfNoEntry:false})) {
        throw codeError('local_changed','The local path was recreated. Review the remote file before deleting it.');
      }
    } : undefined;
    beforeDispatch?.();
    if (isConflictStatePathOrAncestor(target.localFsPath)) throw new Error('Private conflict state is protected.');
    const fs = await fileService.getRemoteFileSystem(config);
    if (option.skipDir && (await inspectPath(fs, root))?.type === FileType.Directory) return;
    const required = !!(config.backup?.enabled && config.backup.onDelete && config.backup.versions > 0);
    const prepared = new Map<string, backup.PreparedBackup>();
    const finish = async (name: string, outcome: backup.CopyOutcome) => {
      const copy = prepared.get(name);
      prepared.delete(name);
      await copy?.finish(outcome).catch(() => logger.warn('Review the retained backups before cleaning up.'));
    };
    try {
      let rows = await inventory(this, fs, root, required);
      if (required) {
        for (let attempt = 0; ; ++attempt) {
          const files = rows.filter(row => row.type === FileType.File);
          for (const row of files) {
            if (prepared.get(row.name)?.sha256 === row.sha256) continue;
            await finish(row.name, 'unchanged');
            try {
              const copy = await prepareDeletion(this, row.name, fs, row.sha256!);
              if (!copy) throw new Error('Backup missing.');
              prepared.set(row.name, copy);
            } catch (error) {
              throw new backup.DeleteBackupPreflightError(prepared.size, files.length, error);
            }
          }
          const current = await inventory(this, fs, root, true);
          if (JSON.stringify(current) === JSON.stringify(rows)) break;
          if (attempt === 2) throw new Error('The folder keeps changing. No files were deleted. Review it and try again.');
          rows = current;
        }
      }
      // A backup may have registered individual files already. Complete the
      // stable plan, including directories, before the first deletion.
      if (rows.length > 1) await currentTrace()?.plan(rows.map(row => ({ path: row.name })));
      // Never recursively delete a newly discovered child after preflight.
      // An unexpected addition makes the final non-recursive rmdir fail.
      for (const { name, type, sha256, metadata } of rows) {
        const check = () => config.assertCurrent?.(toLocalPath(name, config.remotePath, fileService.baseDir));
        try {
          await changeRemote(name, check, () => type === FileType.Directory ? fs.rmdir(name, false) : fs.unlink(name), {
            sha256, backupId: prepared.get(name)?.id, beforeDispatch,
            preflight: async () => {
              const stat = await inspectPath(fs, name, type, check);
              if (!stat || (metadata && (stat.size !== metadata.size || stat.mtime !== metadata.mtime)) ||
                  (sha256 && await backup.hashStream(await fs.get(name)) !== sha256)) {
                throw new Error('The target changed during deletion. Review the remaining entries.');
              }
            },
            verify: async () => {
              if (await inspectPath(fs, name, undefined, check)) throw new Error('Cannot verify removal.');
            },
          });
        } catch (error) {
          if (error.code === 'outcome_unknown') await finish(name, 'unknown');
          throw error;
        }
        await finish(name, 'confirmed');
        try {
          await backup.recordBackupChange(config, name);
          await recordRemoteChange(config, name);
        } catch { logger.warn('Deletion confirmed. Review the saved file history.'); }
      }
      try { remoteBackupsProvider.refresh(); }
      catch { logger.warn('Deletion confirmed. Refresh Backups.'); }
    } finally {
      for (const name of prepared.keys()) await finish(name, 'unchanged');
    }
  },
  transformOption() { return { ignore: this.config.ignore }; },
  async afterHandle() {
    try { await refreshRemoteExplorer(this.target, false); }
    catch { logger.warn('Deletion confirmed. Refresh Remote Explorer.'); }
  },
});
