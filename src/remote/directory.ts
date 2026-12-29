import { randomUUID } from 'crypto';
import type { Project } from '../access/project';
import { codeError } from '../access/storage';
import { FileType, SFTPFileSystem } from '../core/fs';
import type { SFTPFileDescriptor } from '../core/fs/sftpFileSystem';
import type { FileStats } from '../core/fs/fileSystem';
import type { RemoteEntry, RemotePage } from './files';
import type { RemoteSession } from './session';

let count = 0;
const directoryCursors = new Map<string, DirectoryCursor>();

/** One shared ceiling for directory, search and database continuations. */
export function reserveCursor(): () => void {
  if (count >= 128) throw codeError('cursor_limit', 'Close a pending listing or wait for an older cursor to expire.');
  ++count;
  let released = false;
  return () => { if (!released) { released = true; --count; } };
}

interface DirectoryCursor {
  project: Project;
  fs: SFTPFileSystem;
  fd: SFTPFileDescriptor;
  generation: number;
  target: string;
  owner: string;
  name: string;
  snapshot: string;
  buffered: RemoteEntry[];
  token?: string;
  timer?: NodeJS.Timeout;
  closed: boolean;
  close(): Promise<void>;
}

export async function closeDirectoryCursor(project: Project, owner: string, token: string): Promise<void> {
  const page = directoryCursors.get(token);
  if (page && page.project === project && page.owner === owner) await page.close();
}

export function invalidateDirectory(project: Project, name: string): void {
  for (const cursor of directoryCursors.values()) {
    if (cursor.project === project && cursor.name === name) void cursor.close();
  }
}

function expired(): never {
  throw codeError('cursor_expired', 'Restart the directory listing for the current connection and folder.');
}

function snapshot(stat: FileStats) {
  return [stat.size, stat.mtime, stat.mode, stat.uid, stat.gid].join('/');
}

async function start(session: RemoteSession, name: string, stat: FileStats) {
  const release = reserveCursor();
  let releaseHandle: (() => void) | undefined;
  let fd: SFTPFileDescriptor;
  const fs = session.fs;
  try {
    releaseHandle = session.reserveHandle();
    fd = await fs.openDirectory(session.absolute(name));
  } catch (error) {
    releaseHandle?.();
    release();
    throw error;
  }
  const done = releaseHandle;
  const cancelled = () => { void cursor.close(); };
  const signal = session.lifetime;
  const cursor: DirectoryCursor = {
    project: session.project, fs, fd, generation: session.generation, target: session.target,
    owner: session.owner, name, snapshot: snapshot(stat), buffered: [], closed: false,
    async close() {
      if (cursor.closed) return;
      cursor.closed = true;
      if (cursor.token) directoryCursors.delete(cursor.token);
      clearTimeout(cursor.timer);
      signal.removeEventListener('abort', cancelled);
      cursor.buffered.length = 0;
      release();
      // Never ask Project to reconnect in order to close an old handle.
      try { await fs.close(fd); } catch { /* a disconnected channel owns no usable handles */ }
      finally { done(); }
    },
  };
  if (signal.aborted) {
    await cursor.close();
    session.check();
    return expired();
  }
  signal.addEventListener('abort', cancelled, { once: true });
  return cursor;
}

/** One ssh2 READDIR packet at a time with at most one buffered remainder.
 * Cursors are single-use. A failed foreign lookup cannot consume the owner's token. */
export async function listPage(session: RemoteSession, name: string, limit: number, token?: string): Promise<RemotePage> {
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw codeError('invalid_limit', 'Choose between 1 and 100 entries.');
  const saved = token ? directoryCursors.get(token) : undefined;
  if (token) {
    if (!saved || saved.owner !== session.owner || saved.project !== session.project ||
        saved.name !== name || saved.generation !== session.generation || saved.target !== session.target ||
        saved.fs !== session.fs || saved.closed) return expired();
    directoryCursors.delete(token);
    clearTimeout(saved.timer);
  }
  let cursor = saved;
  try {
    const initial = await session.directory(name);
    if (!cursor) cursor = await start(session, name, initial);
    else if (snapshot(initial) !== cursor.snapshot) return expired();
    const entries: RemoteEntry[] = [];
    let packets = 0;
    while (entries.length < limit) {
      session.check();
      if (cursor.closed) return expired();
      if (!cursor.buffered.length) {
        // Bound each pass even when every entry is excluded.
        if (++packets > 16) break;
        const batch = await cursor.fs.directoryPacket(cursor.fd);
        session.check();
        if (!batch) {
          if (snapshot(await session.directory(name)) !== cursor.snapshot) return expired();
          await cursor.close();
          return { entries };
        }
        for (const item of batch) {
          if (item.type !== FileType.File && item.type !== FileType.Directory) continue;
          if (!item.name || item.name.includes('/') || item.target) continue;
          const relative = name === '.' ? item.name : name + '/' + item.name;
          if (!session.visible(relative)) continue;
          cursor.buffered.push({
            name: item.name, type: item.type === FileType.Directory ? 'directory' : 'file',
            size: item.size, mtime: item.mtime,
          });
        }
      }
      entries.push(...cursor.buffered.splice(0, limit - entries.length));
    }
    if (snapshot(await session.directory(name)) !== cursor.snapshot || cursor.closed) return expired();
    const next = randomUUID();
    cursor.token = next;
    cursor.timer = setTimeout(() => { void cursor!.close(); }, 600000);
    cursor.timer.unref();
    directoryCursors.set(next, cursor);
    return { entries, cursor: next };
  } catch (error) {
    await cursor?.close();
    throw error;
  }
}
