import * as fs from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { Project } from '../access/project';
import { digest, readPrivate, writePrivate } from '../access/storage';
import { backupPrivateRoot } from '../core/backupCatalog';
import { FileType } from '../core/fs';
import { changeRemote, inspectPath } from '../core/fs/guardedPath';
import { receive } from './io';
import { RemoteSession } from './session';

interface Receipt {
  target: string;
  directory: string;
  id: string;
  sha256: string;
  size: number;
}
const ownId = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const active = new Set<string>();

function folder(target: string) {
  return path.join(backupPrivateRoot(), 'staging', digest(target));
}
function staged(dir: string, id: string) {
  return path.posix.join(dir, '.sftp-sync-' + id + '.tmp');
}

/** Persist only an ownership receipt. An unexpected or partial file is left
 * untouched. The location is tied to the currently confirmed private folder. */
export function stageReceipt(session: RemoteSession, sha256: string, size: number) {
  const dir = session.config.privateStageDirectory!;
  const id = randomUUID();
  const local = path.join(folder(session.target), id + '.state');
  const data: Receipt = { id, target: session.target, directory: digest(dir), sha256, size };
  return {
    path: staged(dir, id),
    remember: () => {
      active.add(id);
      return writePrivate(local, data);
    },
    release: () => active.delete(id),
    forget: () => fs.unlink(local).catch(() => undefined),
  };
}

async function receipts(project: Project) {
  const dir = folder(project.targetId);
  let entries: string[];
  try { entries = await fs.readdir(dir); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(name => name.endsWith('.state') && ownId.test(name.slice(0, -6)) && !active.has(name.slice(0, -6)));
}

export async function pendingRemoteCleanup(project: Project): Promise<number> {
  if (!project.isRemote) return 0;
  return (await receipts(project)).length;
}

export async function cleanupRemoteStages(project: Project) {
  const session = new RemoteSession(project);
  const names = await receipts(project);
  let removed = 0;
  const dir = session.config.privateStageDirectory;
  if (!names.length || !dir || !path.posix.isAbsolute(dir) ||
      path.posix.relative(session.config.remotePath, dir).split('/')[0] !== '..') return { removed, retained: names.length };
  let retained = 0;
  await session.run([], async () => {
    const stat = await inspectPath(session.fs, dir, FileType.Directory, session.check);
    if (!stat || (stat.mode & 0o077)) { retained = names.length; return; }
    for (const name of names) {
      session.check();
      const receipt = path.join(folder(session.target), name);
      try {
        const item = await readPrivate(receipt) as Receipt;
        if (!item || item.target !== session.target || item.directory !== digest(dir) ||
            item.id !== name.slice(0, -6)) {
          retained++;
          continue;
        }
        const file = staged(dir, item.id);
        const remote = await inspectPath(session.fs, file, FileType.File, session.check);
        if (remote) {
          if (remote.size !== item.size || (await receive(session, file, remote)).sha256 !== item.sha256) {
            retained++;
            continue;
          }
          await changeRemote(file, session.check, () => session.fs.unlink(file));
          removed++;
        }
        await fs.unlink(receipt);
      } catch {
        session.check();
        retained++;
      }
    }
  });
  return { removed, retained };
}
