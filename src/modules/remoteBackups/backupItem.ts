import * as path from 'path';
import type FileService from '../../core/fileService';
import type { ServiceConfig } from '../../core/fileService';
import { BackupContext, hashStream, requireManagedBackup } from '../../core/backup';
import { FileType } from '../../core/fs';
import { assertChild, inspectPath } from '../../core/fs/guardedPath';
import localFs from '../../core/localFs';
import { toLocalPath } from '../../helper/paths';
import { requireSafeLocalPath } from '../../helper/safeLocalPath';
import { protectedPath } from '../../access/guards';
import { getAllFileService } from '../serviceManager';

export const CONTEXT_BACKUP_VERSION = 'backupVersion';

export interface BackupVersion {
  serviceId: number;
  targetId?: string;
  generation?: number;
  id?: string;
  backupPath: string;
  originalPath: string;
  timestamp: Date;
  size: number;
  sha256?: string;
  location: 'local' | 'remote';
  deleted?: boolean;
  protected?: boolean;
}
export type BackupItem = BackupVersion;
const issued = new WeakSet<BackupVersion>();

export function issueBackup(item: BackupVersion): BackupVersion {
  issued.add(item);
  return Object.freeze(item);
}

export function resolveBackup(item: BackupVersion) {
  if (!issued.has(item)) throw new Error('Select a version in Backups.');
  const service = getAllFileService().find(candidate => candidate.id === item.serviceId);
  if (!service || service.access?.generation !== item.generation) throw new Error('Select a version for the current connection.');
  const config = service.getConfig();
  const file = toLocalPath(item.originalPath, config.remotePath, service.baseDir);
  const check = () => {
    config.assertCurrent?.(file);
    if (item.targetId !== service.getConfig().targetId || service.access?.generation !== item.generation ||
        (config.backup.location || 'remote') !== item.location) {
      throw new Error('The active profile or backup location changed. Select the version again.');
    }
    assertChild(config.remotePath, item.originalPath);
    if (protectedPath(path.posix.relative(config.remotePath, item.originalPath)) ||
        config.ignore?.(config.remoteMode ? item.originalPath : file)) {
      throw new Error('Backups of protected or excluded paths are not available.');
    }
  };
  check();
  return { service, config, file, check };
}

export async function backupContext(service: FileService, config: ServiceConfig, remoteRequired = false): Promise<BackupContext> {
  const local = !remoteRequired && config.backup.location === 'local';
  const remoteFs = local ? localFs : await service.getRemoteFileSystem(config);
  config.assertCurrent?.();
  return { config, remoteFs, localBasePath: service.baseDir, remoteMode: config.remoteMode };
}

export async function checkedBackupSource(ctx: BackupContext, item: BackupVersion) {
  const { check } = resolveBackup(item);
  if (item.id) {
    const { copy, storage } = await requireManagedBackup(ctx, item.originalPath, item.id);
    check();
    if (copy.history.deleted !== item.deleted || copy.sha256 !== item.sha256 || copy.backupPath !== item.backupPath) {
      throw new Error('The selected version changed. Refresh Backups.');
    }
    return { fs: storage.fs, sha256: copy.sha256 };
  }
  // Old copies have no verified target. Their paths come only from the
  // selected directory, never from a URI query or arbitrary command argument.
  const source = item.location === 'local' ? localFs : ctx.remoteFs;
  if (source === localFs) await requireSafeLocalPath(ctx.localBasePath, item.backupPath, { type: 'file' });
  else if (!await inspectPath(source, item.backupPath, FileType.File, check)) throw new Error('The selected backup no longer exists.');
  const sha256 = await hashStream(await source.get(item.backupPath));
  check();
  return { fs: source, sha256 };
}
