import * as vscode from 'vscode';
import * as path from 'path';
import { FileType } from '../../core/fs';
import { assertChild, inspectPath, missingFile } from '../../core/fs/guardedPath';
import { backupHistories, checkBackupLocation, getBackupDirForTarget, listManagedBackups, parseBackupPath } from '../../core/backup';
import { backupEntries } from '../../core/backupCatalog';
import { requireSafeLocalPath } from '../../helper/safeLocalPath';
import { getAllFileService } from '../serviceManager';
import { backupContext, BackupVersion, BackupItem, issueBackup } from './backupItem';
import { COMMAND_REMOTE_BACKUPS_OPEN } from '../../constants';
import { protectedPath } from '../../access/guards';

function formatBytes(bytes: number): string {
  if (bytes === 0) return '0 B';
  const i = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return parseFloat((bytes / Math.pow(1024, i)).toFixed(1)) + ' ' + ['B', 'KiB', 'MiB', 'GiB', 'TiB'][i];
}

interface SelectedFile {
  serviceId: number;
  originalPath: string;
  targetId?: string;
  generation?: number;
}

export class RemoteBackupsProvider implements vscode.TreeDataProvider<BackupItem> {
  private tree?: vscode.TreeView<BackupItem>;
  private selected?: SelectedFile;
  private changes = new vscode.EventEmitter<BackupItem | undefined>();
  readonly onDidChangeTreeData = this.changes.event;

  setTreeView(view: vscode.TreeView<BackupItem>): void { this.tree = view; }
  refresh(): void { this.changes.fire(undefined); }

  getTreeItem(item: BackupItem): vscode.TreeItem {
    const origin = item.id ? item.deleted ? 'Deleted file' : 'Current file' : 'Legacy · Origin unverified';
    return {
      label: item.timestamp.toLocaleString() + ' (' + formatBytes(item.size) + ')',
      description: origin + (item.protected ? ' · Protected' : ''),
      tooltip: origin + '\n' + item.originalPath + '\n' + item.timestamp.toISOString(),
      iconPath: new vscode.ThemeIcon(item.protected ? 'lock' : 'history'),
      contextValue: 'backupVersion',
      collapsibleState: vscode.TreeItemCollapsibleState.None,
      command: { command: COMMAND_REMOTE_BACKUPS_OPEN, arguments: [item], title: 'Open Backup' },
    };
  }

  async showDeleted(): Promise<void> {
    const choices: (vscode.QuickPickItem & SelectedFile)[] = [];
    for (const service of getAllFileService()) {
      try {
        const config = service.getConfig();
        config.assertCurrent?.();
        const histories = await backupHistories(config);
        for (const history of histories) {
          const { originalPath } = history;
          if (protectedPath(path.posix.relative(config.remotePath, originalPath))) continue;
          if (choices.some(item => item.serviceId === service.id && item.originalPath === originalPath)) continue;
          if (!(await backupEntries(config, history)).length) continue;
          choices.push({
            label: originalPath, description: service.getConnectionLabel(),
            serviceId: service.id, originalPath, targetId: config.targetId, generation: service.access?.generation,
          });
        }
      } catch { /* An unavailable service cannot hide the other connections. */ }
    }
    if (!choices.length) {
      await vscode.window.showInformationMessage('No deleted files with indexed backups on the current profiles.');
      return;
    }
    const selected = await vscode.window.showQuickPick(choices, { title: 'Deleted Files in Backups · All sites. Cancel if the profile and path do not identify one site.' });
    if (!selected) return;
    this.selected = selected;
    this.refresh();
    await vscode.commands.executeCommand('remoteBackups.focus');
  }

  setSelectedFile(serviceId: number, originalPath: string): void {
    const service = getAllFileService().find(candidate => candidate.id === serviceId);
    if (!service) return this.clearSelectedFile();
    const config = service.getConfig();
    this.selected = { serviceId, originalPath, targetId: config.targetId, generation: service.access?.generation };
    this.refresh();
  }

  clearSelectedFile(): void {
    this.selected = undefined;
    if (this.tree) {
      this.tree.title = 'Backups';
      this.tree.description = undefined;
      this.tree.message = undefined;
    }
    this.refresh();
  }

  async getChildren(element?: BackupItem): Promise<BackupItem[]> {
    const selected = this.selected;
    if (element || !selected) return [];
    const service = getAllFileService().find(candidate => candidate.id === selected.serviceId);
    if (!service || service.access?.generation !== selected.generation) return [];
    const config = service.getConfig();
    if (!config.backup || config.targetId !== selected.targetId) return [];
    const location = config.backup.location || 'remote';
    if (this.tree) {
      this.tree.title = location === 'local' ? 'Local Backups' : 'Remote Backups';
      this.tree.description = path.posix.basename(selected.originalPath);
      this.tree.message = undefined;
    }
    const load = async () => {
      const { originalPath } = selected;
      assertChild(config.remotePath, originalPath);
      config.assertCurrent?.();
      if (protectedPath(path.posix.relative(config.remotePath, originalPath))) return [];
      const ctx = await backupContext(service, config);
      const versions: BackupVersion[] = (await listManagedBackups(ctx, originalPath)).map(copy => issueBackup({
        ...selected, location, id: copy.id, backupPath: copy.backupPath, timestamp: new Date(copy.time),
        size: copy.size, sha256: copy.sha256, deleted: copy.history.deleted, protected: copy.protected,
      }));
      // A lookup for a known path reads only its old containing directory.
      // Unindexed copies are never pruned or silently assigned to this target.
      if (!config.remoteMode && config.targetId) {
        try {
          const storage = await checkBackupLocation(ctx);
          const root = storage.pathResolver.dirname(storage.root);
          const dir = getBackupDirForTarget(originalPath, config.backup.folder, config.remotePath, root, storage.pathResolver);
          if (location === 'local') await requireSafeLocalPath(service.baseDir, dir, { type: 'directory', allowMissingLeaf: true });
          else await inspectPath(storage.fs, dir, FileType.Directory, config.assertCurrent);
          for (const entry of await storage.fs.list(dir)) {
            if (entry.type !== FileType.File || entry.target) continue;
            const parsed = parseBackupPath(entry.fspath, config.backup.folder, config.remotePath, root, storage.pathResolver);
            if (parsed?.originalPath !== originalPath) continue;
            versions.push(issueBackup({ ...selected, location, backupPath: entry.fspath,
              timestamp: parsed.timestamp, size: entry.size }));
          }
        } catch (error) {
          if (!missingFile(error) && this.tree) this.tree.message = 'Legacy copies could not be inspected. Check the backup location.';
        }
      }
      config.assertCurrent?.();
      return this.selected === selected ? versions : [];
    };
    try {
      return await (service.access ? service.access.run(config, 'list backups', selected.originalPath, load) : load());
    } catch {
      if (this.tree && this.selected === selected) this.tree.message = 'Connect this project and check the backup location.';
      return [];
    }
  }
}

export const remoteBackupsProvider = new RemoteBackupsProvider();
