import * as fs from 'fs';
import type { FileHandle } from 'fs/promises';
import * as path from 'path';
import { randomUUID } from 'crypto';
import { z } from 'zod';
import { codeError, digest, privateDirectory } from '../access/storage';
import { protectedPath, validRelative } from '../access/guards';
import type { Project } from '../access/project';
import { decodeText, Encoding } from './text';

export const editorLimit = 8 * 1024 * 1024;
const cleanBytes = 128 * 1024 * 1024;
const cleanFiles = 1024;
const maxHeader = 32 * 1024;
const prefixSize = 40; // signature, metadata length and SHA-256 of metadata
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const size = z.number().int().min(0).max(editorLimit);
const metaSchema = z.strictObject({
  bucket: hash, connectionId: z.string().uuid(), targetId: hash,
  profile: z.string().max(512).nullable(), path: z.string().max(4096),
  encoding: z.enum(['utf-8', 'windows-1251']), bom: z.boolean(),
  localHash: hash, baseHash: hash, localSize: size, baseSize: size,
  editorSize: z.number().int().min(3).max(3 * editorLimit + 3),
  status: z.enum(['clean', 'modified', 'conflict', 'verify']),
  mtime: z.number().int().positive(),
});

export type Metadata = Readonly<z.infer<typeof metaSchema>>;
export type Binding = Pick<Metadata, 'bucket' | 'connectionId' | 'targetId' | 'profile' | 'path'>;
export interface Copy { meta: Metadata; local: Buffer; base: Buffer }
export interface Contents { local: Buffer; base: Buffer; encoding: Encoding; status?: 'conflict' | 'verify' }

export function binding(p: Project, file: string): Binding {
  return { bucket: p.folder.bucket, connectionId: p.connectionId, targetId: p.targetId, profile: p.profile, path: file };
}
export function cacheId(b: Binding): string {
  return digest(JSON.stringify([b.bucket, b.connectionId, b.targetId, b.profile, b.path]));
}
export function diskBytes(meta: Metadata) {
  return prefixSize + Buffer.byteLength(JSON.stringify(meta)) + meta.localSize +
    (meta.localHash === meta.baseHash ? 0 : meta.baseSize);
}
function invalid(): never {
  throw codeError('cache_invalid', 'The working copy could not be verified. Preserve the cache and check private storage.');
}
function checkBinding(b: Binding) {
  if (!z.string().uuid().safeParse(b.connectionId).success || !validRelative(b.path) || protectedPath(b.path)) invalid();
}
function stale(): never {
  throw codeError('local_changed', 'The working copy changed. Review it before continuing.');
}
async function readBytes(handle: FileHandle, start: number, size: number) {
  const bytes = Buffer.allocUnsafe(size);
  let offset = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(bytes, offset, size - offset, start + offset);
    if (!bytesRead) invalid();
    offset += bytesRead;
  }
  return bytes;
}

/**
 * One atomic record per open-on-demand document. Its bounded header is enough
 * to rebuild the unpublished list. No full cache reads or SFTP I/O at startup.
 * The original body is present only while it differs from the working body.
 */
export class WorkingCopies {
  private entries = new Map<string, Metadata>();
  private blocked = new Set<string>();
  private pending = new Map<string, Promise<unknown>>();
  private readonly directory: string;
  constructor(root: string) { this.directory = path.join(root, 'remote-cache'); }

  private directoryFor(connectionId: string) {
    if (!z.string().uuid().safeParse(connectionId).success) invalid();
    return path.join(this.directory, connectionId);
  }
  private filename(b: Binding) { return path.join(this.directoryFor(b.connectionId), cacheId(b) + '.work'); }
  private async directories(connectionId: string, create = false) {
    for (const dir of [this.directory, this.directoryFor(connectionId)]) {
      if (create) await privateDirectory(dir);
      else {
        const stat = await fs.promises.lstat(dir);
        if (!stat.isDirectory() || stat.isSymbolicLink() ||
          (process.platform !== 'win32' && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) invalid();
      }
    }
  }

  private async load(file: string, body: boolean) {
    const stat = await fs.promises.lstat(file);
    if (!stat.isFile() || stat.nlink !== 1 || stat.isSymbolicLink() ||
      (process.platform !== 'win32' && (stat.uid !== process.getuid!() || (stat.mode & 0o077)))) invalid();
    const handle = await fs.promises.open(file, 'r');
    try {
      const current = await handle.stat();
      if (!current.isFile() || current.ino !== stat.ino || current.dev !== stat.dev) invalid();
      const prefix = await readBytes(handle, 0, prefixSize);
      const n = prefix.readUInt32BE(4);
      if (prefix.toString('ascii', 0, 4) !== 'RMC1' || n > maxHeader) invalid();
      const header = await readBytes(handle, prefixSize, n);
      if (digest(header) !== prefix.toString('hex', 8)) invalid();
      const parsed = metaSchema.safeParse(JSON.parse(header.toString('utf8')));
      if (!parsed.success) invalid();
      const meta = parsed.data;
      checkBinding(meta);
      const equal = meta.localHash === meta.baseHash;
      if (this.filename(meta) !== file || current.size !== diskBytes(meta) ||
        (equal && meta.localSize !== meta.baseSize) || (meta.status === 'clean' && !equal)) invalid();
      if (!body) return { meta };
      const local = await readBytes(handle, prefixSize + n, meta.localSize);
      const base = equal ? local : await readBytes(handle, prefixSize + n + meta.localSize, meta.baseSize);
      if (digest(local) !== meta.localHash || (!equal && digest(base) !== meta.baseHash)) invalid();
      return { meta, local, base };
    } finally { await handle.close(); }
  }

  async scan(p: Project): Promise<number> {
    let bad = 0;
    try { await this.directories(p.connectionId); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
    const dir = this.directoryFor(p.connectionId);
    for await (const file of await fs.promises.opendir(dir)) {
      if (!/^[a-f0-9]{64}\.work$/.test(file.name)) continue;
      const id = file.name.slice(0, -5);
      if (this.entries.has(id) || this.pending.has(id)) continue;
      try {
        const { meta } = await this.load(path.join(dir, file.name), false);
        if (p.folder.bucket !== meta.bucket || p.connectionId !== meta.connectionId) invalid();
        if (!this.pending.has(id)) this.entries.set(id, meta);
        this.blocked.delete(id);
      } catch {
        this.blocked.add(id);
        bad++;
      }
    }
    return bad;
  }

  get(id: string) {
    if (this.blocked.has(id)) invalid();
    return this.entries.get(id);
  }
  all(p: Project): Metadata[] {
    return [...this.entries.values()].filter(m => m.connectionId === p.connectionId && m.bucket === p.folder.bucket);
  }
  busy(id: string) { return this.pending.has(id); }
  async flush() { await Promise.allSettled([...this.pending.values()]); }

  async read(meta: Metadata): Promise<Copy> {
    const id = cacheId(meta);
    if (this.get(id) !== meta) stale();
    await this.directories(meta.connectionId);
    const copy = await this.load(this.filename(meta), true);
    if (this.get(id) !== meta) stale();
    if (JSON.stringify(copy.meta) !== JSON.stringify(meta) || !copy.local || !copy.base) invalid();
    return { meta, local: copy.local, base: copy.base };
  }

  private async serial<T>(id: string, work: () => Promise<T>): Promise<T> {
    const task = (this.pending.get(id) ?? Promise.resolve()).then(work, work);
    this.pending.set(id, task);
    try { return await task; }
    finally { if (this.pending.get(id) === task) this.pending.delete(id); }
  }

  update(b: Binding, change: (previous?: Copy) => Contents, check: () => void): Promise<Metadata> {
    const id = cacheId(b);
    return this.serial(id, async () => {
      checkBinding(b);
      check();
      const previous = this.get(id);
      const { local, base, encoding, status } = change(previous && await this.read(previous));
      if (local.length > editorLimit || base.length > editorLimit) {
        throw codeError('file_too_large', 'Use file transfer for documents over 8 MiB.');
      }
      const { text, bom } = decodeText(local, encoding);
      const localHash = digest(local), baseHash = local === base ? localHash : digest(base);
      const sameText = previous && previous.encoding === encoding && previous.localHash === localHash;
      const meta = metaSchema.parse({
        bucket: b.bucket, connectionId: b.connectionId, targetId: b.targetId, profile: b.profile, path: b.path,
        encoding, bom, localHash, baseHash, localSize: local.length, baseSize: base.length,
        editorSize: Buffer.byteLength(text) + 3,
        status: status ?? (baseHash === localHash ? 'clean' : 'modified'),
        mtime: sameText ? previous.mtime : Math.max(Date.now(), (previous?.mtime ?? 0) + 1),
      });
      check();
      if (sameText && previous.baseHash === baseHash && previous.status === meta.status) return previous;
      const header = Buffer.from(JSON.stringify(meta));
      if (header.length > maxHeader) invalid();
      const prefix = Buffer.alloc(prefixSize);
      prefix.write('RMC1');
      prefix.writeUInt32BE(header.length, 4);
      prefix.write(digest(header), 8, 'hex');
      await this.directories(b.connectionId, true);
      const file = this.filename(b);
      const temp = file + '.' + randomUUID() + '.tmp';
      const handle = await fs.promises.open(temp, 'wx', 0o600);
      try {
        try {
          await handle.writeFile(prefix);
          await handle.writeFile(header);
          await handle.writeFile(local);
          if (localHash !== baseHash) await handle.writeFile(base);
          await handle.sync();
        } finally { await handle.close(); }
        if (!previous) {
          const existing = await fs.promises.lstat(file).catch(error => {
            if (error.code !== 'ENOENT') throw error;
          });
          if (existing) invalid();
        }
        check();
        await fs.promises.rename(temp, file);
        this.entries.set(id, meta);
        return meta;
      } finally { await fs.promises.unlink(temp).catch(() => undefined); }
    });
  }

  remove(meta: Metadata, check: () => void): Promise<void> {
    const id = cacheId(meta);
    return this.serial(id, async () => {
      check();
      await this.read(meta);
      check();
      if (this.get(id) !== meta) stale();
      await fs.promises.unlink(this.filename(meta));
      this.entries.delete(id);
    });
  }

  async trim(p: Project, protectedCopy: (meta: Metadata) => boolean) {
    const candidates = this.all(p).filter(meta => meta.status === 'clean' && !protectedCopy(meta))
      .sort((a, b) => a.mtime - b.mtime);
    let bytes = candidates.reduce((n, m) => n + diskBytes(m), 0);
    for (const [index, meta] of candidates.entries()) {
      if (bytes <= cleanBytes && candidates.length - index <= cleanFiles) return;
      await this.remove(meta, () => { if (!p.active || protectedCopy(meta)) stale(); });
      bytes -= diskBytes(meta);
    }
  }
}
