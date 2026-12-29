import { Readable, Writable } from 'stream';
import { utils } from 'ssh2';
import FileSystem, {
  FileEntry,
  FileType,
  FileStats,
  FileOption,
} from './fileSystem';
import RemoteFileSystem from './remoteFileSystem';
import { SSHClient } from '../remote-client';
import { codeError } from '../../access/storage';

type FileHandle = Buffer;

export interface SFTPFileDescriptor {
  handle: FileHandle;
  path: string;
}

interface SFTPWriteStream extends Writable {
  handle: Buffer;
  path: string;
  flags: string;
  mode: number;
  destroy(error?: Error): this;
  close(): void;
}

function toSimpleFileMode(mode: number) {
  return mode & parseInt('777', 8); // tslint:disable-line:no-bitwise
}

export default class SFTPFileSystem extends RemoteFileSystem {
  // SFTP handle bytes are meaningful only on the channel that issued them.
  // A new subsystem can reuse the same bytes after a server-side close.
  private readonly owners = new WeakMap<SFTPFileDescriptor, any>();

  private descriptor(path: string, handle: Buffer, channel: any): SFTPFileDescriptor {
    const fd = { path, handle };
    this.owners.set(fd, channel);
    return fd;
  }

  private bound(fd: SFTPFileDescriptor) {
    const owner = this.owners.get(fd);
    if (!owner || owner !== this.sftp) {
      throw codeError('sftp_channel_closed', 'The original SFTP channel is no longer available.');
    }
    return owner;
  }

  get sftp() {
    return this.getClient().getFsClient();
  }

  toFileStat(stat): FileStats {
    return {
      type: FileSystem.getFileTypecharacter(stat),
      mode: toSimpleFileMode(stat.mode), // tslint:disable-line:no-bitwise
      uid: stat.uid,
      gid: stat.gid,
      specialMode: stat.mode & 0o7000,
      size: stat.size,
      mtime: this.toLocalTime(stat.mtime * 1000),
      atime: this.toLocalTime(stat.atime * 1000),
    };
  }

  toFileEntry(fullPath, item): FileEntry {
    return {
      fspath: fullPath,
      name: item.filename,
      ...this.toFileStat(item.attrs),
    };
  }

  _createClient(option) {
    return new SSHClient(option);
  }

  lstat(path: string): Promise<FileStats> {
    return new Promise((resolve, reject) => {
      this.sftp.lstat(path, (err, stat) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(this.toFileStat(stat));
      });
    });
  }

  open(
    path: string,
    flags: string | number,
    mode?: number
  ): Promise<SFTPFileDescriptor> {
    return new Promise((resolve, reject) => {
      const channel = this.sftp;
      channel.open(path, flags, mode, (err, handle) => {
        if (err) {
          return reject(err);
        }

        resolve(this.descriptor(path, handle, channel));
      });
    });
  }

  /** 'w' includes CREAT. An explicit replacement must never recreate a missing target. */
  openExisting(path: string): Promise<SFTPFileDescriptor> {
    const flags = utils.sftp.OPEN_MODE;
    return this.open(path, flags.WRITE | flags.TRUNC);
  }

  readBlock(fd: SFTPFileDescriptor, output: Buffer, offset: number): Promise<number> {
    return new Promise((resolve, reject) => {
      this.bound(fd).read(fd.handle, output, 0, output.length, offset,
        (error, count) => error ? reject(error) : resolve(count));
    });
  }

  openDirectory(path: string): Promise<SFTPFileDescriptor> {
    return new Promise((resolve, reject) => {
      const channel = this.sftp;
      channel.opendir(path, (error, handle) => error ? reject(error) : resolve(this.descriptor(path, handle, channel)));
    });
  }

  /** A string argument would make ssh2 collect the entire directory. */
  directoryPacket(fd: SFTPFileDescriptor): Promise<FileEntry[] | undefined> {
    return new Promise((resolve, reject) => {
      this.bound(fd).readdir(fd.handle, (error, names) => {
        if (error?.code === utils.sftp.STATUS_CODE.EOF) return resolve(undefined);
        if (error) return reject(error);
        try {
          resolve(names.map(item => this.toFileEntry(this.pathResolver.join(fd.path, item.filename), item)));
        } catch { reject(new Error('Invalid SFTP directory entries.')); }
      });
    });
  }

  supportsAtomicReplacement(): boolean | undefined {
    // ssh2 exposes no public preflight for extended requests. Fail closed if
    // the negotiated extension table is unavailable in a future version.
    const extensions = this.sftp._extensions;
    return extensions && extensions['posix-rename@openssh.com'] === '1';
  }

  async fileSystemId(path: string): Promise<number | bigint | undefined> {
    if (this.sftp._extensions?.['statvfs@openssh.com'] !== '2') return undefined;
    return new Promise((resolve, reject) => {
      this.sftp.ext_openssh_statvfs(path, (error, info) => {
        if (error) reject(error);
        else resolve(info.f_sid);
      });
    });
  }

  async preserveAttributes(fd: SFTPFileDescriptor, expected: FileStats): Promise<void> {
    if (expected.specialMode || expected.uid === undefined || expected.gid === undefined) {
      throw new Error('The server cannot prove preservation of the original file attributes.');
    }
    // A filename fallback could target a replacement entry. Mandatory
    // attributes must be checked on the actual staged descriptor.
    const read = () => new Promise<FileStats>((resolve, reject) => {
      this.bound(fd).fstat(fd.handle, (error, stat) => error ? reject(error) : resolve(this.toFileStat(stat)));
    });
    const actual = await read();
    if (actual.uid !== expected.uid || actual.gid !== expected.gid) {
      await new Promise<void>((resolve, reject) => {
        this.bound(fd).fchown(fd.handle, expected.uid, expected.gid, error => error ? reject(error) : resolve());
      });
    }
    await new Promise<void>((resolve, reject) => {
      this.bound(fd).fchmod(fd.handle, expected.mode, error => error ? reject(error) : resolve());
    });
    const after = await read();
    if (after.uid !== expected.uid || after.gid !== expected.gid || after.mode !== expected.mode) {
      throw new Error('The server could not preserve the owner, group or mode. The original was not replaced.');
    }
  }

  close(fd: SFTPFileDescriptor): Promise<void> {
    return new Promise((resolve, reject) => {
      const channel = this.owners.get(fd);
      if (!channel) return reject(codeError('sftp_channel_closed', 'The SFTP descriptor is no longer active.'));
      this.owners.delete(fd);
      channel.close(fd.handle, err => {
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  }

  fstat(fd: SFTPFileDescriptor): Promise<FileStats> {
    return new Promise((resolve, reject) => {
      const channel = this.bound(fd);
      channel.fstat(fd.handle, (err, stat) => {
        if (err) {
          // Try stat() for sftp servers that may not support fstat() for
          // whatever reason
          // see WriteStream.prototype.open in ssh2-streams.
          channel.stat(fd.path, (_err, _stat) => {
            if (_err) {
              reject(err);
              return;
            }

            resolve(this.toFileStat(_stat));
          });
          return;
        }

        resolve(this.toFileStat(stat));
      });
    });
  }

  futimes(fd: SFTPFileDescriptor, atime: number, mtime: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.bound(fd).futimes(
        fd.handle,
        this.toRemoteTimeInSecnonds(atime),
        this.toRemoteTimeInSecnonds(mtime),
        err => {
          if (err) {
            reject(err);
            return;
          }

          resolve();
        }
      );
    });
  }

  fchmod(fd: SFTPFileDescriptor, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const channel = this.bound(fd);
      channel.fchmod(fd.handle, mode, err => {
        if (err) {
          // Try chmod() for sftp servers that may not support fchmod() for
          // whatever reason
          // see WriteStream.prototype.open in ssh2-streams.
          channel.chmod(fd.path, mode, _err => {
            if (_err) {
              reject(err);
              return;
            }

            resolve();
          });
          return;
        }

        resolve();
      });
    });
  }

  async chmod(path: string, mode: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.chmod(path, mode, err => {
        if(err) {
          reject(err)
          return
        }
        resolve();
      });
    })
  }

  get(path, option?: FileOption): Promise<Readable> {
    let source: Readable | undefined;
    let started = false;
    let ended = false;
    const sftp = this.sftp;
    const output = new Readable({
      read() {
        if (source) {
          source.resume();
          return;
        }
        if (started) {
          return;
        }
        started = true;
        try {
          const remoteStream = sftp.createReadStream(path, option);
          source = remoteStream;
          remoteStream.on('data', chunk => {
            if (!output.push(chunk)) {
              remoteStream.pause();
            }
          });
          remoteStream.on('end', () => {
            ended = true;
            output.push(null);
          });
          remoteStream.on('error', error => {
            if (!output.destroyed) {
              output.destroy(error);
            }
          });
          remoteStream.on('close', () => {
            if (!ended && !output.destroyed) {
              output.destroy(new Error('SFTP read stream closed before completion.'));
            }
          });
        } catch (err) {
          output.destroy(err as Error);
        }
      },
      destroy(error, callback) {
        if (source && !source.destroyed) {
          source.destroy();
        }
        callback(error);
      },
    });
    // Transfer targets attach and remove their own one-shot error listener.
    // Keep a permanent listener so a second ssh2 cleanup error during the same
    // channel teardown cannot become an uncaught EventEmitter error.
    output.on('error', () => {});
    return Promise.resolve(output);
  }

  rename(srcPath: string, destPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.rename(srcPath, destPath, err => {
        if (err) {
          return reject(err);
        }

        resolve();
      });
    });
  }

  // See: https://github.com/mscdex/ssh2/issues/1054
  renameAtomic(srcPath: string, destPath: string): Promise<void> {
    return new Promise((resolve, reject) => {
      this.sftp.ext_openssh_rename(srcPath, destPath, err => {
        if (err) {
          return reject(err);
        }

        resolve();
      });
    });
  }

  async put(input: Readable, path, option?: FileOption): Promise<void> {
    // ssh2 1.17 may destroy an auto-closing writer in _final() before
    // 'finish'. Confirm the writes and the server's CLOSE separately.
    const supplied = option?.fd as SFTPFileDescriptor | undefined;
    let fd = supplied;
    let sourceError: Error | undefined;
    const capture = (error: Error) => { sourceError = error; };
    input.on('error', capture);
    try {
      if (!fd) fd = await this.open(path, option?.flags || 'w', option?.mode);
      if (option?.mode !== undefined) await this.fchmod(fd, option.mode);
      if (sourceError || input.errored) throw sourceError || input.errored;
      this.bound(fd);
      await this._put(input, path, { handle: fd.handle, autoClose: false, encoding: option?.encoding });
    } finally {
      input.removeListener('error', capture);
      if (fd && (!supplied || option?.autoClose !== false) && !this.getClient().isClosed()) {
        await this.close(fd);
      }
    }
  }

  readlink(path: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.sftp.readlink(path, (err, linkString) => {
        if (err) {
          reject(err);
          return;
        }

        resolve(linkString);
      });
    });
  }

  symlink(targetPath: string, path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.symlink(targetPath, path, err => {
        if (err) {
          reject(err);
        }
        resolve();
      });
    });
  }

  mkdir(dir: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.mkdir(dir, err => {
        if (err) {
          reject(err);
          return;
        }
        resolve();
      });
    });
  }

  async ensureDir(dir: string): Promise<void> {
    // test is root path
    // win: c:/, c://, c:\, c:\\
    // *nix: /
    if (dir === '/' || dir.match(/^[a-zA-Z]:(\/|\\)\1?$/)) {
      return;
    }

    let err;
    try {
      await this.mkdir(dir);
      return;
    } catch (error) {
      // avoid nested code block
      err = error;
    }

    switch (err.code) {
      case 2: {
        const parentPath = this.pathResolver.dirname(dir);
        if (parentPath === dir) throw err;
        await this.ensureDir(parentPath);
        await this.mkdir(dir);
        break;
      }

      // In the case of any other error, just see if there's a dir
      // there already.  If so, then hooray!  If not, then something
      // is borked.
      default:
        try {
          const stat = await this.lstat(dir);
          if (stat.type !== FileType.Directory) throw err;
        } catch {
          // if the stat fails, then that's super weird.
          // let the original error be the failure reason
          throw err;
        }
        break;
    }
  }

  list(dir: string): Promise<FileEntry[]> {
    return new Promise((resolve, reject) => {
      this.sftp.readdir(dir, (err, result) => {
        if (err) {
          reject(err);
          return;
        }

        const fileEntries = result.map(item =>
          this.toFileEntry(this.pathResolver.join(dir, item.filename), item)
        );
        resolve(fileEntries);
      });
    });
  }

  unlink(path: string): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      this.sftp.unlink(path, err => {
        if (err) {
          reject(err);
          return;
        }

        resolve();
      });
    });
  }

  rmdir(path: string, recursive: boolean): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!recursive) {
        this.sftp.rmdir(path, err => {
          if (err) {
            reject(err);
            return;
          }
          resolve();
        });
        return;
      }

      this.list(path).then(
        fileEntries => {
          if (!fileEntries.length) {
            this.rmdir(path, false).then(resolve, e => {
              reject(e);
            });
            return;
          }

          const rmPromises = fileEntries.map(file => {
            if (file.type === FileType.Directory) {
              return this.rmdir(file.fspath, true);
            }
            return this.unlink(file.fspath);
          });

          Promise.all(rmPromises)
            .then(() => this.rmdir(path, false))
            .then(resolve, e => {
              // BUG just reject will occur weird bug.
              reject(e);
            });
        },
        err => {
          reject(err);
        }
      );
    });
  }

  private _put(
    input: Readable,
    path,
    option?: {
      flags?: string;
      encoding?: string;
      mode?: number;
      autoClose?: boolean;
      handle?: FileHandle;
    }
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const writer = this.sftp.createWriteStream(path, option) as SFTPWriteStream;
      let settled = false;
      const done = () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      // Channel teardown may surface multiple write request failures. A
      // persistent listener prevents later errors from escaping after the
      // promise has already rejected.
      writer.on('error', reject).once('finish', done).once('close', () => {
        if (!settled) reject(new Error('SFTP write stream closed before completion.'));
      });

      input.once('error', err => {
        reject(err);
        writer.end();
      });
      input.pipe(writer);
    });
  }
}
