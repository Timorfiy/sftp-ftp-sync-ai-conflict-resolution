import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs/promises';
import { Stats } from 'fs';
import * as path from 'path';
import { Readable } from 'stream';
import { codeError, digest } from '../access/storage';
import { FileStats, FileType } from '../core/fs/fileSystem';
import { SFTPFileDescriptor } from '../core/fs/sftpFileSystem';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { commitDownload } from '../modules/watcherSuppression';
import type { RemoteSession } from './session';
import type { WriteSource } from './files';

export const MAX_BUFFER = 32 * 1024 * 1024;
const BLOCK = 64 * 1024;
let readingBytes = 0;

export function sameAttributes(a: FileStats, b: FileStats) {
  return a.type === b.type && a.mode === b.mode && a.uid === b.uid && a.gid === b.gid && a.specialMode === b.specialMode;
}
function sameVersion(a: FileStats, b: FileStats) {
  return sameAttributes(a, b) && a.size === b.size && a.mtime === b.mtime;
}

function changed(): never {
  throw codeError('stale_revision', 'The file changed while being read. Start again with the current version.');
}

/** Read one checked descriptor. Hashing, a bounded snapshot and a streamed
 * download share the same loop. A range never yields a public revision. */
export async function receive(
  session: RemoteSession, absolute: string, stat: FileStats,
  options: { offset?: number; length?: number; sink?: fs.FileHandle } = {}
): Promise<{ sha256: string; bytes?: Buffer }> {
  if (stat.type !== FileType.File || !Number.isSafeInteger(stat.size) || stat.size < 0) return changed();
  const length = options.length ?? stat.size;
  const retained = options.length ?? 0;
  if (readingBytes + retained > MAX_BUFFER) {
    throw codeError('snapshot_limit', 'Wait for another read or use a shorter range.');
  }
  const done = session.reserveHandle();
  readingBytes += retained;
  const { fs: remote } = session;
  let fd: SFTPFileDescriptor | undefined;
  try {
    const bytes = options.length === undefined ? undefined : Buffer.allocUnsafe(length);
    const scratch = bytes || Buffer.allocUnsafe(BLOCK);
    const hash = createHash('sha256');
    fd = await remote.open(absolute, 'r');
    session.check();
    if (!sameVersion(stat, await remote.fstat(fd))) return changed();
    for (let position = 0; position < length;) {
      session.check();
      const start = bytes ? position : 0;
      const buffer = scratch.subarray(start, start + Math.min(BLOCK, length - position));
      const count = await remote.readBlock(fd, buffer, (options.offset || 0) + position);
      if (!count || count > buffer.length) return changed();
      session.check();
      hash.update(buffer.subarray(0, count));
      if (options.sink) {
        for (let sent = 0; sent < count;) {
          const step = await options.sink.write(buffer, sent, count - sent, position + sent);
          if (!step.bytesWritten) throw codeError('storage_full', 'The download stopped. Check local free space.');
          sent += step.bytesWritten;
        }
        session.options.progress?.(count);
      }
      position += count;
    }
    if (!sameVersion(stat, await remote.fstat(fd))) return changed();
    session.check();
    return { sha256: hash.digest('hex'), bytes };
  } finally {
    try { if (fd) await remote.close(fd); }
    finally { readingBytes -= retained; done(); }
  }
}

function sameLocal(a: Stats, b: Stats) {
  return a.isFile() && b.isFile() && a.dev === b.dev && a.ino === b.ino &&
    a.size === b.size && a.ctimeMs === b.ctimeMs && a.mtimeMs === b.mtimeMs;
}

async function hashLocal(handle: fs.FileHandle, size: number, check: () => void) {
  const block = Buffer.allocUnsafe(BLOCK);
  const hash = createHash('sha256');
  for (let n = 0; n < size;) {
    check();
    const result = await handle.read(block, 0, Math.min(block.length, size - n), n);
    if (!result.bytesRead) return changed();
    hash.update(block.subarray(0, result.bytesRead));
    n += result.bytesRead;
  }
  return hash.digest('hex');
}

export interface Source {
  sha256: string;
  size: number;
  check(): Promise<void>;
  read(offset: number): Promise<Buffer>;
  close(): Promise<void>;
}

/** Open and hash the exact local descriptor before a remote truncate. The
 * selected local path is not a request argument and is never journaled. */
export async function prepareSource(session: RemoteSession, value: WriteSource): Promise<Source> {
  if (Buffer.isBuffer(value)) {
    if (value.length > MAX_BUFFER) throw codeError('file_too_large', 'Use a streamed file upload.');
    const bytes = Buffer.from(value);
    return {
      size: bytes.length, sha256: digest(bytes), check: async () => session.check(),
      read: async offset => bytes.subarray(offset, offset + BLOCK), close: async () => {},
    };
  }
  if (session.agent || !path.isAbsolute(value.localPath) || !/^[a-f\d]{64}$/.test(value.sha256)) {
    throw codeError('invalid_source', 'Select a saved local file in the editor.');
  }
  const { localPath, sha256 } = value;
  const validate = () => requireSafeLocalPath(path.parse(localPath).root, localPath, { type: 'file' });
  const stat = await validate();
  if (!stat || !Number.isSafeInteger(stat.size)) return changed();
  const handle = await fs.open(localPath, 'r');
  const check = async () => {
    session.check();
    session.options.checkLocal?.();
    const live = await validate();
    if (!live || !sameLocal(stat, live) || !sameLocal(stat, await handle.stat())) return changed();
    session.check();
  };
  try {
    await check();
    if (await hashLocal(handle, stat.size, session.check) !== sha256) return changed();
    await check();
  } catch (error) {
    await handle.close();
    throw error;
  }
  return {
    sha256, size: stat.size, check,
    read: async offset => {
      const buffer = Buffer.allocUnsafe(Math.min(BLOCK, stat.size - offset));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) return changed();
      return buffer.subarray(0, bytesRead);
    },
    close: () => handle.close(),
  };
}

export async function send(session: RemoteSession, fd: SFTPFileDescriptor, source: Source) {
  const hash = createHash('sha256');
  async function* blocks() {
    for (let n = 0; n < source.size;) {
      session.check();
      const bytes = await source.read(n);
      session.check();
      hash.update(bytes);
      n += bytes.length;
      yield bytes;
      session.options.progress?.(bytes.length);
    }
  }
  const input = Readable.from(blocks(), { objectMode: false, highWaterMark: BLOCK });
  const cancel = () => input.destroy(codeError('cancelled', 'The transfer was cancelled.'));
  session.signal.addEventListener('abort', cancel, { once: true });
  try {
    session.check();
    await session.fs.put(input, fd.path, { fd, autoClose: false });
    if (hash.digest('hex') !== source.sha256) return changed();
    await source.check();
  } finally {
    session.signal.removeEventListener('abort', cancel);
    input.destroy();
  }
}

export async function downloadFile(session: RemoteSession, file: string, dest: string, expected?: string, createOnly = false) {
  session.require(file, 'read');
  if (session.agent || !path.isAbsolute(dest)) throw codeError('invalid_destination', 'Use Download As and select a local file.');
  const local = () => requireSafeLocalPath(path.parse(dest).root, dest, { allowMissingLeaf: true, type: 'file' });
  const before = await local();
  if (before && createOnly) throw codeError('target_exists', 'The local destination is already occupied.');
  const stat = await session.file(file);
  const temporary = path.join(path.dirname(dest), '.sftp-sync-' + randomUUID() + '.tmp');
  session.check();
  const sink = await fs.open(temporary, 'wx+', 0o600);
  let moved = false;
  try {
    let identity: Stats;
    try {
      const { sha256 } = await receive(session, session.absolute(file), stat, { sink });
      if ((expected && expected !== sha256) || await hashLocal(sink, stat.size, session.check) !== sha256) {
        throw codeError('verification_failed', 'The downloaded bytes did not match. The existing destination is unchanged.');
      }
      if (before) await sink.chmod(before.mode & 0o777);
      await sink.sync();
      identity = await sink.stat();
    } finally { await sink.close(); }
    await commitDownload(dest, temporary, async () => {
      const live = await local();
      if (!sameLocal(identity, await fs.lstat(temporary)) ||
          (before ? !live || !sameLocal(before, live) : !!live)) {
        throw codeError('target_changed', 'The local file changed. Select the destination again.');
      }
      session.check();
      session.options.checkLocal?.();
      if (!before) {
        // Creating a hard link in the same folder fails if a file appeared
        // after verification. Never turn a create into a replacement.
        try { await fs.link(temporary, dest); }
        catch (error) {
          if (error.code === 'EEXIST') throw codeError('target_exists', 'The local destination appeared during download.');
          throw error;
        }
      } else {
        await fs.rename(temporary, dest);
        moved = true;
      }
    });
    session.observe('read');
  } finally {
    if (!moved) await fs.unlink(temporary).catch(() => undefined);
  }
}
