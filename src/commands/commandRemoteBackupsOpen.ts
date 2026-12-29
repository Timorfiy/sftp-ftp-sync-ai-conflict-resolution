import * as vscode from 'vscode';
import { COMMAND_REMOTE_BACKUPS_OPEN } from '../constants';
import { BackupVersion, createBackupUri, resolveBackup } from '../modules/remoteBackups';
import { checkCommand } from './abstract/createCommand';

export default checkCommand({
  id: COMMAND_REMOTE_BACKUPS_OPEN,

  async handleCommand(item: BackupVersion) {
    if (!item || !item.backupPath) {
      return;
    }

    const { check, service } = resolveBackup(item);
    if (!item.id && await vscode.window.showWarningMessage('Open a legacy backup?', {
      modal: true, detail: service.getConnectionLabel() + '\nThe original connection of this copy is unknown.',
    }, 'Open') !== 'Open') return;
    check();
    const uri = createBackupUri(item);
    const doc = await vscode.workspace.openTextDocument(uri);
    check();
    await vscode.window.showTextDocument(doc, { preview: true });
  },
});
