import { Duplex, Readable } from 'stream';
import { Client, FileInfo as BasicFileInfo, FileType as BasicFileType } from 'basic-ftp';
import logger from '../../logger';
import { FileEntry, FileType, FileStats, FileOption } from './fileSystem';
import RemoteFileSystem from './remoteFileSystem';
import { FTPClient } from '../remote-client';

interface FtpFileHandle {
  path: string;
  flags: string;
  mode?: number;
}

function basicTypeToFileType(type: BasicFileType): FileType {
  switch (type) {
    case BasicFileType.File:
      return FileType.File;
    case BasicFileType.Directory:
      return FileType.Directory;
    case BasicFileType.SymbolicLink:
      return FileType.SymbolicLink;
    default:
      return FileType.Unknown;
  }
}

function permissionsToMode(permissions?: { user: number; group: number; world: number }): number {
  if (!permissions) {
    return 0o666;
  }
  return (permissions.user << 6) | (permissions.group << 3) | permissions.world;
}

export default class FTPFileSystem extends RemoteFileSystem {
  private _supportMFMT: boolean = true;
  private _supportMDTM: boolean = true;

  get ftp(): Client {
    return this.getClient().getFsClient();
  }

  toFileStat(info: BasicFileInfo): FileStats {
    const mtime = info.modifiedAt
      ? this.toLocalTime(info.modifiedAt.getTime())
      : 0;
    return {
      type: basicTypeToFileType(info.type),
      mode: permissionsToMode(info.permissions),
      size: info.size,
      mtime,
      atime: mtime,
      target: info.link,
    };
  }

  toFileEntry(fullPath: string, info: BasicFileInfo): FileEntry {
    return {
      fspath: fullPath,
      name: info.name,
      ...this.toFileStat(info),
    };
  }

  _createClient(option) {
    return new FTPClient(option);
  }

  async lstat(path: string): Promise<FileStats> {
    if (path === '/' || path === '.' || path === './') {
      return {
        type: FileType.Directory,
        mode: 0o666,
        size: 0,
        mtime: 0,
        atime: 0,
      };
    }

    const parentPath = this.pathResolver.dirname(path);
    const nameIdentity = this.pathResolver.basename(path);
    const stats = await this.list(parentPath);

    const fileStat = stats.find(ns => ns.name === nameIdentity);

    if (!fileStat) {
      if (!await this.confirmsMissing(path)) {
        throw new Error('FTP listing and SIZE disagree. Cannot safely identify the file.');
      }
      const error = new Error('file not exist') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    }

    return this.ensureAccurateMtime(fileStat);
  }

  async ensureAccurateMtime(entry: FileEntry): Promise<FileEntry> {
    if (entry.type !== FileType.File || entry.mtime > 0 || !this._supportMDTM) {
      return entry;
    }

    try {
      const modifiedAt = await this.ftp.lastMod(entry.fspath);
      const mtime = this.toLocalTime(modifiedAt.getTime());
      return {
        ...entry,
        mtime,
        atime: mtime,
      };
    } catch (error) {
      const code = Number((error as any)?.code);
      if ([500, 501, 502, 504].includes(code)) {
        this._supportMDTM = false;
        logger.warn('FTP server does not support MDTM; exact remote modification times are unavailable.');
        return entry;
      }
      throw error;
    }
  }

  open(path: string, flags: string, mode?: number): Promise<FtpFileHandle> {
    return Promise.resolve({
      path,
      flags,
      mode,
    });
  }

  close(_fd: FtpFileHandle): Promise<void> {
    return Promise.resolve();
  }

  fstat(fd: FtpFileHandle): Promise<FileStats> {
    return this.lstat(fd.path);
  }

  async futimes(fd: FtpFileHandle, _atime: number, mtime: number): Promise<void> {
    if (!this._supportMFMT) {
      return;
    }

    try {
      await this._sendMFMT(fd.path, new Date(mtime * 1000));
    } catch {
      logger.info('Don\'t Support MFMT');
      this._supportMFMT = false;
    }
  }

  async get(path: string, _option?: FileOption): Promise<Readable> {
    // basic-ftp ends the destination stream when the data socket closes, then
    // waits for the control-channel completion response. A plain PassThrough
    // would therefore look successful to the local writer before a late 4xx,
    // timeout, or control disconnect can reject downloadTo(). Keep the readable
    // side open until the complete FTP command succeeds.
    let started = false;
    let resumeWrite: (() => void) | undefined;
    const ftp = this.ftp;
    const stream = new Duplex({
      read() {
        const resume = resumeWrite;
        resumeWrite = undefined;
        resume?.();
        if (started) {
          return;
        }
        started = true;
        ftp.downloadTo(stream, path).then(
          () => stream.push(null),
          err => {
            if (!stream.destroyed) {
              stream.destroy(err);
            }
          }
        );
      },
      write(chunk, _encoding, callback) {
        if (this.push(chunk)) callback();
        else resumeWrite = callback;
      },
      final(callback) {
        callback();
      },
    });
    // The caller normally installs its error handler immediately after get()
    // resolves. Keep a no-op listener as a final guard for a synchronous
    // closed-client rejection during teardown or retry hand-off.
    stream.on('error', () => {});

    return stream;
  }

  async chmod(path: string, mode: number): Promise<void> {
    await this.ftp.send(`SITE CHMOD ${mode.toString(8)} ${path}`);
  }

  async fchmod(fd: FtpFileHandle, mode: number): Promise<void> {
    await this.ftp.send(`SITE CHMOD ${mode.toString(8)} ${fd.path}`);
  }

  async put(input: Readable, path: string, _option?: FileOption): Promise<void> {
    let inputError: Error | undefined;
    input.once('error', err => {
      inputError = err;
      try {
        this.ftp.close();
      } catch {
        // ignore
      }
    });

    try {
      await this.ftp.uploadFrom(input, path);
    } catch (error) {
      throw inputError || error;
    }
  }

  readlink(path: string): Promise<string> {
    return this.lstat(path).then(stat => stat.target || path);
  }

  symlink(_targetPath: string, _path: string): Promise<void> {
    // Not supported by basic-ftp
    return Promise.resolve();
  }

  async mkdir(dir: string): Promise<void> {
    await this.ftp.ensureDir(dir);
  }

  /** Create exactly one checked child without changing CWD or touching ancestors. */
  async mkdirSingle(dir: string): Promise<void> {
    if (/[\r\n]/.test(dir)) throw new Error('Invalid FTP directory.');
    await this.ftp.send(`MKD ${dir}`);
  }

  /** Cross-check a negative directory listing, especially on servers that hide dotfiles. */
  async confirmsMissing(name: string): Promise<boolean> {
    try { await this.ftp.size(name); }
    catch (error) {
      // 550 also means access denied or an incompatible file type. A bare
      // code or a hidden entry in LIST must never turn into "safe to create".
      const message = String(error?.message || '').replace(name, '');
      if (error?.code === 550 && !/denied|permission|forbidden|not allowed/i.test(message) &&
          /\b(?:no such file(?: or directory)?|file not found|file does not exist|cannot find the file)\b/i.test(message)) return true;
      throw error;
    }
    return false;
  }

  async ensureDir(dir: string): Promise<void> {
    await this.ftp.ensureDir(dir);
  }

  async list(dir: string): Promise<FileEntry[]> {
    const infos = await this.ftp.list(dir);

    return infos
      .filter(info => info.name !== '.' && info.name !== '..')
      .map(info => this.toFileEntry(this.pathResolver.join(dir, info.name), info));
  }

  async unlink(path: string): Promise<void> {
    await this.ftp.remove(path);
  }

  async rmdir(path: string, recursive: boolean): Promise<void> {
    if (recursive) {
      await this.ftp.removeDir(path);
    } else {
      await this.ftp.send(`RMD ${path}`);
    }
  }

  async rename(srcPath: string, destPath: string): Promise<void> {
    await this.ftp.rename(srcPath, destPath);
  }

  async renameAtomic(srcPath: string, destPath: string): Promise<void> {
    // A single RNFR/RNTO pair, never DELE + RNTO. FTP servers can refuse an
    // occupied target and do not guarantee POSIX atomicity.
    await this.ftp.rename(srcPath, destPath);
  }

  private async _sendMFMT(path: string, date: Date): Promise<void> {
    const dateStr =
      date.getUTCFullYear() +
      ('00' + (date.getUTCMonth() + 1)).slice(-2) +
      ('00' + date.getUTCDate()).slice(-2) +
      ('00' + date.getUTCHours()).slice(-2) +
      ('00' + date.getUTCMinutes()).slice(-2) +
      ('00' + date.getUTCSeconds()).slice(-2);

    await this.ftp.send(`MFMT ${dateStr} ${path}`);
  }
}
