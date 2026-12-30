import * as fs from 'fs';
import * as fse from 'fs-extra';
import FileSystem, { FileOption, FileStats } from '../../src/core/fs/fileSystem';
import localfs from '../../src/core/localFs';
import RemoteFileSystem from '../../src/core/fs/remoteFileSystem';

// @ts-ignore
export default class LocalRemoteFileSystem extends RemoteFileSystem {
  _createClient() {
    return {};
  }

  async put(input: fs.ReadStream, name: string, option?: FileOption): Promise<void> {
    if (!(fs as any).__mock__ || option?.autoClose !== false || typeof option.fd !== 'number') {
      return localfs.put(input, name, option);
    }
    // memfs WriteStream closes a supplied descriptor on finish, even when
    // autoClose is false. Retain the handle for the real futimes/close calls.
    for await (const chunk of input) {
      fs.writeSync(option.fd, chunk);
    }
  }

  toFileStat(stat: fs.Stats): FileStats {
    return {
      type: FileSystem.getFileTypecharacter(stat),
      size: stat.size,
      mode: stat.mode & parseInt('777', 8), // tslint:disable-line:no-bitwise
      mtime: this.toLocalTime(stat.mtime.getTime()),
      atime: this.toLocalTime(stat.atime.getTime()),
    };
  }

  futimes(fd: number, atime: number, mtime: number): Promise<void> {
    return fse.futimes(
      fd,
      this.toRemoteTimeInSecnonds(atime),
      this.toRemoteTimeInSecnonds(mtime)
    );
  }
}

[
  'toFileEntry',
  'readFile',
  'open',
  'fstat',
  'get',
  'close',
  'mkdir',
  'ensureDir',
  'list',
  'lstat',
  'readlink',
  'symlink',
  'unlink',
  'rmdir',
  'rename',
].forEach(method => {
  Object.defineProperty(LocalRemoteFileSystem.prototype, method, {
    enumerable: false,
    value(...args) {
      const fn = localfs[method];
      return fn.call(this, ...args);
    },
  });
});
