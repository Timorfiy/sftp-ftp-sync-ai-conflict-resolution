import { refreshRemoteExplorer } from './shared';
import { backup, fileOperations, FileType, FTPFileSystem } from '../core';
import { assertChild, changeRemote, inspectPath } from '../core/fs/guardedPath';
import createFileHandler from './createFileHandler';
import { FileHandleOption } from './option';
import logger from '../logger';

function createEntry(folder: boolean) {
  return createFileHandler<FileHandleOption & { skipDir?: boolean }>({
    name: folder ? 'createRemoteFolder' : 'createRemoteFile',
    async handle() {
      const { remoteFsPath: name, localFsPath } = this.target;
      const check = () => this.config.assertCurrent?.(localFsPath);
      assertChild(this.config.remotePath, name);
      check();
      const fs = await this.fileService.getRemoteFileSystem(this.config);
      if (await inspectPath(fs, name, undefined, check)) throw new Error('The destination already exists.');
      await changeRemote(name, check, () => {
        if (!folder) return fileOperations.createFile(name, fs, {});
        return fs instanceof FTPFileSystem ? fs.mkdirSingle(name) : fs.mkdir(name);
      }, {
        verify: async () => {
          const stat = await inspectPath(fs, name, folder ? FileType.Directory : FileType.File, check);
          if (!stat || (!folder && stat.size !== 0)) throw new Error('Cannot verify the new item.');
        },
      });
      await backup.recordBackupCreation(this.config, name).catch(() => logger.warn('Refresh the backup history after creation.'));
    },
    transformOption() { return { ignore: this.config.ignore }; },
    async afterHandle() {
      try { await refreshRemoteExplorer(this.target, false); }
      catch { logger.warn('The item was created. Refresh Remote Explorer.'); }
    },
  });
}

export const createRemoteFile = createEntry(false);
export const createRemoteFolder = createEntry(true);
