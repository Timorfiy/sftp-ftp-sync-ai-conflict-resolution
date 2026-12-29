import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { backupContext, BackupVersion, checkedBackupSource, resolveBackup } from './backupItem';
import { digest } from '../../access/storage';
import { isBinaryContentSample } from '../../core/backup';
import type { Project } from '../../access/project';
import { decodeText, textEncoding } from '../../remote/text';

export const BACKUP_SCHEME = 'sftp-backup';
const previews = new Map<string, BackupVersion>();

export function createBackupUri(item: BackupVersion): vscode.Uri {
  resolveBackup(item);
  if (previews.size >= 100) previews.delete(previews.keys().next().value!);
  const ext = path.posix.extname(item.originalPath);
  const name = '/' + randomUUID() + (/^\.[a-z\d]{1,12}$/i.test(ext) ? ext : '');
  previews.set(name, item);
  return vscode.Uri.from({ scheme: BACKUP_SCHEME, path: name });
}

export class BackupContentProvider implements vscode.TextDocumentContentProvider {
  private _onDidChange = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this._onDidChange.event;

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const item = previews.get(uri.path);
    if (!item || uri.query || uri.authority) throw new Error('Open a version from Backups.');
    const { service, config, check } = resolveBackup(item);
    const read = async () => {
      const ctx = await backupContext(service, config);
      const { fs, sha256 } = await checkedBackupSource(ctx, item);
      if (item.size > 2 * 1024 * 1024) throw new Error('This backup is too large to preview. Restore it as a file.');
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of await fs.get(item.backupPath)) {
        check();
        size += chunk.length;
        if (size > item.size) throw new Error('The backup changed while it was being read.');
        chunks.push(chunk);
      }
      check();
      const content = Buffer.concat(chunks);
      if (digest(content) !== sha256) throw new Error('The backup changed while it was being read.');
      if (isBinaryContentSample(content.subarray(0, 8192))) throw new Error('Binary backup. Use Restore to keep the original bytes.');
      const project = service.access as Project | undefined;
      const encoding = project?.saved ? textEncoding(project, path.posix.relative(config.remotePath, item.originalPath)) : 'utf-8';
      return decodeText(content, encoding).text;
    };
    return service.access ? service.access.run(config, 'preview backup', item.originalPath, read) : read();
  }

  refresh(uri: vscode.Uri) { this._onDidChange.fire(uri); }
}

export const backupContentProvider = new BackupContentProvider();
