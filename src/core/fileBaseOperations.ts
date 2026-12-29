import { FileSystem } from './fs';
import { Readable } from 'stream';
import { statOrMissing } from './fs/guardedPath';

interface FileOption {
  mode?: number;
}

export async function transferFile(
  src: string,
  des: string,
  srcFs: FileSystem,
  desFs: FileSystem,
  option?: FileOption
): Promise<void> {
  const inputStream = await srcFs.get(src, option);
  await desFs.put(inputStream, des, option);
}

export function transferSymlink(
  src: string,
  des: string,
  srcFs: FileSystem,
  desFs: FileSystem,
  _option: FileOption
): Promise<void> {
  return srcFs.readlink(src).then(targetPath => {
    return desFs.symlink(targetPath, des).catch(err => {
      // ignore file already exist
      if (err.code === 4 || err.code === 'EEXIST') {
        return;
      }
      throw err;
    });
  });
}

export function removeFile(path: string, fs: FileSystem, _option): Promise<void> {
  return fs.unlink(path);
}

export function removeDir(path: string, fs: FileSystem, _option): Promise<void> {
  return fs.rmdir(path, true);
}

export function rename(srcPath: string, destPath: string, fs: FileSystem): Promise<void> {
  return fs.rename(srcPath, destPath);
}

export function createDir(path: string, fs: FileSystem, _option): Promise<void> {
  return fs.mkdir(path);
}

export async function createFile(path: string, fs: FileSystem, _option): Promise<void> {
  if (await statOrMissing(fs, path)) throw new Error('The destination already exists.');
  const fd = await fs.open(path, 'wx');
  try { await fs.put(Readable.from([]), path, { fd, autoClose: false }); }
  finally { await fs.close(fd); }
}
