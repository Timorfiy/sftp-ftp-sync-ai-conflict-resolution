import * as vscode from 'vscode';
import { COMMAND_REMOTE_BACKUPS_DELETE } from '../constants';
import { BackupVersion, backupContext, checkedBackupSource, remoteBackupsProvider, resolveBackup } from '../modules/remoteBackups';
import { checkCommand } from './abstract/createCommand';
import { deleteManagedBackup } from '../core/backup';
import { reservePaths } from '../access/locks';
import { withFileDispatch } from '../core/fs/dispatch';

export default checkCommand({
  id: COMMAND_REMOTE_BACKUPS_DELETE,
  async handleCommand(item: BackupVersion) {
    if (!item) return;
    const { service, config, check } = resolveBackup(item);
    const remove = async () => {
      const ctx = await backupContext(service, config);
      const { sha256 } = await checkedBackupSource(ctx, item);
      if (item.protected) throw new Error('Review the unfinished operation before deleting its backup.');
      const confirmed = await vscode.window.showWarningMessage('Delete this backup? Cancel if the site and profile are ambiguous.', {
        modal: true,
        detail: [service.getConnectionLabel(), item.originalPath, item.timestamp.toLocaleString(),
          item.id ? 'This cannot be undone.' : 'Legacy copy. Its original destination is unknown. This cannot be undone.'].join('\n'),
      }, 'Delete');
      if (confirmed !== 'Delete') return;
      check();
      const release = reservePaths(config, [item.originalPath]);
      try {
        if (item.id) await deleteManagedBackup(ctx, item.originalPath, item.id);
        else {
          const selected = await checkedBackupSource(ctx, item);
          if (selected.sha256 !== sha256) throw new Error('The selected copy changed. Refresh Backups.');
          check();
          await withFileDispatch(check, () => selected.fs.unlink(item.backupPath));
        }
      } finally { release(); }
      remoteBackupsProvider.refresh();
    };
    return service.access ? service.access.run(config, 'delete backup', item.originalPath, remove) : remove();
  },
});
