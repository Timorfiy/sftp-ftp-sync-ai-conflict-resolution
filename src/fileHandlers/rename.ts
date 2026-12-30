import { backup, FileType, fileOperations, upath } from '../core';
import { FTPFileSystem } from '../core/fs';
import { assertChild, changeRemote, inspectPath } from '../core/fs/guardedPath';
import { codeError } from '../access/storage';
import { withDirectoryStep } from '../access/locks';
import { currentTrace } from '../access/trace';
import { toLocalPath } from '../helper/paths';
import { recordRemoteChange } from './transfer/remoteBaseline';
import logger from '../logger';
import { toRemotePath } from '../helper';
import createFileHandler, { FileHandlerContext } from './createFileHandler';
import { refreshRemoteParent, purgeRemoteExplorerCache } from './shared';

interface RenameOption {
  // Destination given as a local fsPath. Translated to a remote path using the
  // service config, so callers driven by local events (git, file watcher) can
  // hand over the path they already have.
  newLocalPath?: string;

  // Destination given as an already-resolved remote path. Used as-is.
  newRemotePath?: string;
}

export function refreshAfterRename(ctx: FileHandlerContext, dest: string) {
  const src = ctx.target.remoteFsPath;
  purgeRemoteExplorerCache(ctx.fileService, ctx.config, src);
  refreshRemoteParent(ctx.fileService, ctx.config, src);
  if (upath.dirname(dest) !== upath.dirname(src)) {
    refreshRemoteParent(ctx.fileService, ctx.config, dest);
  }
}

export const renameRemote = createFileHandler<RenameOption>({
  name: 'rename',
  async handle({ newLocalPath, newRemotePath }) {
    let dest: string;
    if (newRemotePath) {
      dest = newRemotePath;
    } else if (newLocalPath) {
      dest = toRemotePath(newLocalPath, this.fileService.baseDir, this.config.remotePath);
    } else {
      throw new Error('Rename needs a destination (newLocalPath or newRemotePath).');
    }

    const src = this.target.remoteFsPath;
    if (src === dest) {
      return;
    }

    const config = this.config;
    assertChild(config.remotePath, src);
    assertChild(config.remotePath, dest);
    if (dest.startsWith(src + '/')) throw new Error('A folder cannot be moved into itself.');
    const localDest = toLocalPath(dest, config.remotePath, this.fileService.baseDir);
    const check = () => {
      config.assertCurrent?.(this.target.localFsPath);
      config.assertCurrent?.(localDest);
      if (config.ignore?.(this.target.localFsPath) || config.ignore?.(localDest)) {
        throw new Error('The source or destination is excluded from transfers.');
      }
    };
    check();
    const remoteFs = await this.fileService.getRemoteFileSystem(config);

    const srcParent = upath.dirname(src);
    const destParent = upath.dirname(dest);

    const caseOnly = srcParent === destParent && src.toLowerCase() === dest.toLowerCase();
    const inspect = async (name: string) => {
      // FTPFileSystem.lstat checks a missing exact spelling with SIZE. A
      // case peer in LIST must not bypass that independent check.
      if (caseOnly && !(remoteFs instanceof FTPFileSystem)) {
        await inspectPath(remoteFs, srcParent, FileType.Directory, check);
        const entries = await remoteFs.list(srcParent);
        if (!entries.some(entry => entry.name === upath.basename(name))) return;
      }
      return inspectPath(remoteFs, name, undefined, check);
    };
    const source = await inspect(src);
    if (await inspect(dest)) throw codeError('target_exists', 'The destination already exists.');
    if (!source) {
      throw codeError('SOURCE_NOT_FOUND_TARGET_FREE', 'The source is absent and the destination is free.');
    }
    await currentTrace()?.plan([{path:src, destination:dest}]);
    if (destParent !== srcParent && !await inspectPath(remoteFs, destParent, FileType.Directory, check, this.reserveParent)) {
      await withDirectoryStep(async shared => {
        if (shared && await inspectPath(remoteFs, destParent, FileType.Directory, check)) return;
        await changeRemote(destParent, check, () => remoteFs.ensureDir(destParent));
      });
    }
    const hash = source.type === FileType.File ? await backup.hashStream(await remoteFs.get(src)) : undefined;
    await changeRemote(src, check, () => fileOperations.rename(src, dest, remoteFs), {
      sha256: hash,
      preflight: async () => {
        const finalSource = await inspect(src);
        if (!finalSource || finalSource.type !== source.type ||
            (hash && await backup.hashStream(await remoteFs.get(src)) !== hash) || await inspect(dest)) {
          throw new Error('The source or destination changed. Refresh Remote Explorer.');
        }
      },
      verify: async () => {
        const stat = await inspect(dest);
        if (!stat || stat.type !== source.type || await inspect(src) ||
            (hash && await backup.hashStream(await remoteFs.get(dest)) !== hash)) throw new Error('Cannot verify the move.');
      },
    });
    try {
      await backup.recordBackupChange(config, src, dest);
      if (hash) await recordRemoteChange(config, src, { path: dest, metadata: { ...source, sha256: hash } });
      refreshAfterRename(this, dest);
    } catch { logger.warn('The move completed. Refresh Remote Explorer and review backup history.'); }
  },
});
