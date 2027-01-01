import * as vscode from 'vscode';
import { posix } from 'path';
import { COMMAND_REMOTE_BACKUPS_RESTORE } from '../constants';
import { BackupVersion, backupContext, checkedBackupSource, remoteBackupsProvider, resolveBackup } from '../modules/remoteBackups';
import { checkCommand } from './abstract/createCommand';
import localFs from '../core/localFs';
import { hashStream, prepareBackup, protectRestoreSource, snapshotBackup } from '../core/backup';
import { FileType } from '../core/fs';
import { changeRemote, inspectPath } from '../core/fs/guardedPath';
import TransferTask, { TransferDirection } from '../core/transferTask';
import { localPathKey } from '../helper/localPaths';
import { getOpenTextDocuments, showInformationMessage } from '../host';
import { reservePaths } from '../access/locks';
import { isConflictPathActive } from '../fileHandlers/transfer/conflictBridge';
import { recordRemoteBaseline } from '../fileHandlers/transfer/remoteBaseline';
import logger from '../logger';
import type { Project } from '../access/project';
import { remoteFiles, WriteOptions } from '../remote/files';

interface BackupDocuments {
  assertClean(project: Project, path: string): void;
  changed(project: Project, path: string): Promise<void>;
}
let documents: BackupDocuments | undefined;
export function bindRemoteBackupDocuments(value: BackupDocuments): void { documents = value; }

async function restoreRemote(item: BackupVersion) {
  const { service, config, check } = resolveBackup(item);
  const project = service.access as Project;
  if (!project?.isRemote || !documents || !item.id) throw new Error('Choose a verified copy for the current Remote project.');
  const name = posix.relative(config.remotePath, item.originalPath);
  const guard = () => { check(); documents!.assertClean(project, name); };
  guard();
  const ctx = await backupContext(service, config, true);
  const { fs, sha256 } = await checkedBackupSource(ctx, item);
  const files = remoteFiles(project, { check: guard, owner: 'user', signal: project.signal, restoreId: item.id });
  const before = await files.stat(name, true);
  if (before && item.deleted) throw new Error('A new file now occupies this name. It will not be overwritten.');
  if (before?.sha256 === sha256) {
    showInformationMessage('The server already contains these bytes.');
    return;
  }
  const options: WriteOptions = before ? { mode: 'replace', expectedRevision: before.revision } :
    { mode: 'create', createParents: true };
  const plan = await files.plan(name, options);
  const confirm = await vscode.window.showWarningMessage('Restore this backup?', {
    modal: true, detail: [project.label, name, item.timestamp.toLocaleString(), 'Backup SHA-256 ' + sha256,
      before ? 'Replace SHA-256 ' + before.sha256 : 'Create the missing file.',
      'Write method · ' + plan.replacement,
      before && (plan.backupRequired ? 'Keep a verified copy of the current file first.' : 'No rollback copy will be created.'),
    ].filter(Boolean).join('\n'),
  }, 'Restore');
  if (confirm !== 'Restore') return;
  guard();
  const source = await snapshotBackup(fs, item.backupPath, sha256, guard);
  try {
    await files.write(name, { localPath: source.temp, sha256 }, { ...options, expectedReplacement: plan.replacement });
  } finally { await source.release().catch(() => logger.warn('Review the private temporary storage.')); }
  try {
    await documents.changed(project, name);
    remoteBackupsProvider.refresh();
  } catch { logger.warn('Restore confirmed. Refresh the document and backup history.'); }
  showInformationMessage('Restored and verified ' + name);
}

export default checkCommand({
  id: COMMAND_REMOTE_BACKUPS_RESTORE,

  async handleCommand(item: BackupVersion) {
    if (!item) return;
    const { service, config, file, check } = resolveBackup(item);
    const name = item.originalPath;
    const guard = () => {
      check();
      if (isConflictPathActive(file) || getOpenTextDocuments().some(document =>
        document.isDirty && localPathKey(document.uri.fsPath) === localPathKey(file))) {
        throw new Error('Review the open changes before restoring a backup.');
      }
    };
    const restore = async () => {
      if (config.remoteMode) return restoreRemote(item);
      guard();
      const ctx = await backupContext(service, config, true);
      const { remoteFs } = ctx;
      const { sha256 } = await checkedBackupSource(ctx, item);
      const targetHash = async (reserveMissing?: (path: string) => void) => {
        guard();
        const stat = await inspectPath(remoteFs, name, FileType.File, guard, reserveMissing);
        if (!stat) return;
        if (item.deleted) throw new Error('A new file now occupies this name. It will not be overwritten.');
        return hashStream(await remoteFs.get(name));
      };
      const before = await targetHash();
      if (before === sha256) {
        showInformationMessage('The server already contains these bytes.');
        return;
      }
      const copyRequired = !!before && config.backup.enabled && config.backup.versions > 0;
      const confirm = await vscode.window.showWarningMessage('Restore this backup? Cancel if the site and profile are ambiguous.', {
        modal: true, detail: [service.getConnectionLabel(), name, item.timestamp.toLocaleString(),
          item.id ? 'Backup SHA-256 ' + sha256 : 'Legacy copy. Its original connection is unknown. Confirm the selected destination.',
          before ? 'Replace SHA-256 ' + before : 'Create the missing file.',
          before && (copyRequired ? 'Keep a verified copy of the current file first.' : 'No rollback copy will be created.'),
        ].filter(Boolean).join('\n'),
      }, 'Restore');
      if (confirm !== 'Restore') return;
      guard();
      const release = reservePaths(config, [name]);
      try {
        const selected = await checkedBackupSource(ctx, item);
        if (selected.sha256 !== sha256 || await targetHash(release.include) !== before) {
          throw new Error('The backup or destination changed. Review both versions again.');
        }
        const snapshot = await snapshotBackup(selected.fs, item.backupPath, sha256, guard);
        try {
          const parent = posix.dirname(name);
          if (!before && !await inspectPath(remoteFs, parent, FileType.Directory, guard, release.include)) {
            await changeRemote(parent, guard, () => remoteFs.ensureDir(parent));
          }
          const protection = copyRequired ? await prepareBackup(ctx, name, {
            expectedSha256: before, restoreId: item.id || 'legacy',
          }) : item.id ? await protectRestoreSource(ctx, name, item.id, sha256) : undefined;
          if (copyRequired && !protection) throw new Error('Cannot verify a rollback copy. Nothing was restored.');
          try {
            const task = new TransferTask(
              { fsPath: snapshot.temp, fileSystem: localFs }, { fsPath: name, fileSystem: remoteFs },
              { fileType: FileType.File, transferDirection: TransferDirection.LOCAL_TO_REMOTE, transferOption: {
                serviceConfig: { ...config, assertCurrent: guard }, localBasePath: service.baseDir,
                useTempFile: config.useTempFile, openSsh: config.openSsh, perserveTargetMode: true,
                atime: 0, mtime: 0, expectedRemoteSha256: before, createOnly: !before,
                restore: { localPath: file, backupId: protection?.id, sha256 },
              } }
            );
            await task.run();
          } catch (error) {
            await protection?.finish(error.code === 'outcome_unknown' ? 'unknown' : 'unchanged')
              .catch(() => logger.warn('Review the protected backup.'));
            throw error;
          }
          await protection?.finish('confirmed').catch(() => logger.warn('Restore confirmed. Review the retained copies.'));
          try {
            const stat = await remoteFs.lstat(name);
            await recordRemoteBaseline(config, name, { ...stat, sha256 });
            remoteBackupsProvider.refresh();
          } catch { logger.warn('Restore confirmed. Refresh the file and backup history.'); }
          showInformationMessage('Restored and verified ' + name);
        } finally { await snapshot.release().catch(() => logger.warn('Review the private temporary storage.')); }
      } finally { release(); }
    };
    return service.access ? service.access.run(config, 'restore', name, restore) : restore();
  },
});
