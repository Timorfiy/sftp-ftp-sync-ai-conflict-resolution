import * as path from 'path';
import { randomUUID } from 'crypto';
import { codeError, digest, privateDirectory, readPrivate, readPrivateBytes, SerialWrites, writePrivate } from '../access/storage';
import type { ServiceConfig } from './fileService';
import { assertChild } from './fs/guardedPath';

export interface BackupEntry {
  id: string;
  time: number;
  size: number;
  sha256: string;
  protected: boolean;
  priority: 'normal' | 'conflict';
  /** Source of a restore; this entry is the independently verified rollback. */
  restoreId?: string;
  /** This operation reserved existing bytes instead of creating a rollback. */
  sourceHold?: true;
  /** Existing sources can be reserved by a later restore under the same ID. */
  holdOwner?: string;
  /** A failed restore can outlive an earlier hold. Preserve its chosen source first. */
  preferredId?: string;
}

export interface BackupHistory {
  id: string;
  originalPath: string;
  deleted: boolean;
  /** A pending journal step keeps its original path when its file moves. */
  movedReviews?: string[];
}

interface Catalog {
  target: string;
  histories: BackupHistory[];
}
const uuid = /^[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}$/i;
const sha = /^[a-f\d]{64}$/i;
const indexLimit = 16 * 1024 * 1024;
let root = '';
let lastListing: {file:string; serverRoot:string; sha256:string; data:Catalog} | undefined;
const queues = new Map<string, { writes: SerialWrites; count: number }>();

export function initBackupCatalog(privateRoot: string): void {
  if (!path.isAbsolute(privateRoot)) throw new Error('Expected private backup storage.');
  root = privateRoot;
  lastListing = undefined;
}

export function backupPrivateRoot(): string {
  if (!root) throw codeError('backup_unavailable', 'Private backup storage is unavailable.');
  return root;
}

function checkTarget(config: ServiceConfig): string {
  if (!config.targetId || !sha.test(config.targetId)) {
    throw codeError('backup_unavailable', 'The backup destination has no verified identity.');
  }
  return config.targetId;
}

function storageId(config: ServiceConfig): string {
  const { location, folder } = config.backup;
  return digest(JSON.stringify([checkTarget(config), location || 'remote', folder]));
}

// The index maps current and deleted paths to stable histories. A rename updates
// one private file. No archive traversal or remote metadata search is needed.
function indexFile(config: ServiceConfig) {
  return path.join(backupPrivateRoot(), 'index', storageId(config) + '.state');
}

/** Serialize only changes shared by the same archive, never the file copies. */
export async function withBackupCatalog<T>(config: ServiceConfig, task: () => Promise<T>): Promise<T> {
  const id = storageId(config);
  const slot = queues.get(id) || { writes: new SerialWrites(), count: 0 };
  queues.set(id, slot);
  slot.count++;
  try { return await slot.writes.run(task); }
  finally { if (!--slot.count) queues.delete(id); }
}

async function readIndex(config: ServiceConfig, listing = false): Promise<Catalog> {
  const file = indexFile(config);
  const checked = await readPrivateBytes(file,indexLimit);
  if (!checked) return { target: checkTarget(config), histories: [] };
  // Only a listing can reuse the last parsed index. Always verify its full
  // content, even after a same-size, same-time replacement. Writers get a
  // separate object so an aborted write cannot change a later listing.
  if (listing && lastListing?.file === file && lastListing.serverRoot === config.remotePath &&
      lastListing.sha256 === checked.sha256) return lastListing.data;
  const data = JSON.parse(checked.data.toString('utf8')) as Catalog;
  if (data.target !== config.targetId || !Array.isArray(data.histories)) throw invalidCatalog();
  for (const row of data.histories) {
    if (!uuid.test(row.id) || typeof row.originalPath !== 'string' || typeof row.deleted !== 'boolean' ||
        (row.movedReviews !== undefined && (!Array.isArray(row.movedReviews) ||
          row.movedReviews.some(id => !uuid.test(id))))) throw invalidCatalog();
    assertChild(config.remotePath, row.originalPath);
  }
  if (listing) lastListing = {file,serverRoot:config.remotePath,sha256:checked.sha256,data};
  return data;
}

function invalidCatalog(): Error {
  return codeError('backup_unavailable', 'The backup index is damaged. Keep the saved copies and restore the private index.');
}

export async function backupHistories(config: ServiceConfig, file?: string, reviewId?: string): Promise<BackupHistory[]> {
  if (!config.targetId || !config.backup) return [];
  const { histories } = await readIndex(config,true);
  return histories.filter(row => file
    ? row.originalPath === file || (reviewId && row.movedReviews?.includes(reviewId))
    : row.deleted).map(({ id, originalPath, deleted }) => ({ id, originalPath, deleted }));
}

export async function activeHistory(config: ServiceConfig, file: string): Promise<BackupHistory> {
  assertChild(config.remotePath, file);
  return withBackupCatalog(config, async () => {
    const index = await readIndex(config);
    let history = index.histories.find(row => !row.deleted && row.originalPath === file);
    if (!history) {
      history = { id: randomUUID(), originalPath: file, deleted: false };
      index.histories.push(history);
      await writePrivate(indexFile(config), index, indexLimit);
    }
    return history;
  });
}

/** Only confirmed moves carry history. A recreated pathname never revives a deleted identity. */
export async function recordBackupChange(config: ServiceConfig, from: string, to?: string): Promise<void> {
  if (!config.targetId || !config.backup || !root) return;
  assertChild(config.remotePath, from);
  if (to) assertChild(config.remotePath, to);
  await withBackupCatalog(config, async () => {
    const index = await readIndex(config);
    let changed = false;
    for (const history of index.histories) {
      if (history.deleted || (history.originalPath !== from && !history.originalPath.startsWith(from + '/'))) continue;
      if (to) {
        const next = to + history.originalPath.slice(from.length);
        const previous = index.histories.find(row => row.originalPath === next && !row.deleted);
        if (previous && previous !== history) previous.deleted = true;
        const held = (await backupEntries(config, history)).filter(entry => entry.protected);
        history.movedReviews = held.length ? held.map(entry => entry.id) : undefined;
        history.originalPath = next;
      } else {
        history.deleted = true;
      }
      changed = true;
    }
    if (changed) await writePrivate(indexFile(config), index, indexLimit);
  });
}

export async function recordBackupCreation(config: ServiceConfig, file: string): Promise<void> {
  // A stale active record implies an external deletion before this creation.
  // Leave the old copies accessible as a separate, retired history.
  await recordBackupChange(config, file);
}

function entriesFile(config: ServiceConfig, history: BackupHistory): string {
  if (!uuid.test(history.id)) throw invalidCatalog();
  return path.join(backupPrivateRoot(), 'versions', storageId(config), history.id + '.state');
}

export async function backupEntries(config: ServiceConfig, history: BackupHistory): Promise<BackupEntry[]> {
  const data = await readPrivate(entriesFile(config, history)) as { history: string; entries: BackupEntry[] } | undefined;
  if (data === undefined) return [];
  if (data.history !== history.id || !Array.isArray(data.entries) || data.entries.some(entry =>
    !uuid.test(entry.id) || !sha.test(entry.sha256) || !Number.isSafeInteger(entry.size) ||
    entry.size < 0 || !Number.isSafeInteger(entry.time) || typeof entry.protected !== 'boolean' ||
    (entry.restoreId !== undefined && (!uuid.test(entry.restoreId) || entry.restoreId === entry.id)) ||
    (entry.sourceHold !== undefined && entry.sourceHold !== true) ||
    (entry.holdOwner !== undefined && !uuid.test(entry.holdOwner)) ||
    (entry.preferredId !== undefined && !uuid.test(entry.preferredId)))) {
    throw invalidCatalog();
  }
  return data.entries;
}

/** Only the extension's checked catalog is writable. Never derive deletion paths from server names. */
export async function setBackupEntries(config: ServiceConfig, history: BackupHistory, entries: BackupEntry[]): Promise<void> {
  await writePrivate(entriesFile(config, history), { history: history.id, entries });
}

export async function privateSpool(): Promise<string> {
  const dir = path.join(backupPrivateRoot(), 'temporary');
  await privateDirectory(dir);
  return path.join(dir, randomUUID() + '.tmp');
}
