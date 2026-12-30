import upath from './upath';
import * as path from 'path';
import { PassThrough, Readable } from 'stream';
import { createHash, randomUUID } from 'crypto';
import { FileSystem, FileType, FileEntry, FTPFileSystem, SFTPFileSystem } from './fs';
import type { BackupConfig, ServiceConfig } from './fileService';
import localFs from './localFs';
import { assertChild, inspectPath, missingFile } from './fs/guardedPath';
import { withFileDispatch } from './fs/dispatch';
import { codeError, privateDirectory } from '../access/storage';
import { reservePaths } from '../access/locks';
import { currentTrace, Entry, Trace } from '../access/trace';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { localPathContains } from '../helper/localPaths';
import {
  activeHistory, backupEntries, backupHistories, backupPrivateRoot, BackupEntry, BackupHistory,
  privateSpool, setBackupEntries, withBackupCatalog,
} from './backupCatalog';
export { initBackupCatalog, backupHistories, recordBackupChange, recordBackupCreation } from './backupCatalog';
import * as fileOperations from './fileBaseOperations';
import logger from '../logger';
import { redactedErrorMessage } from '../security/redaction';
import { TypedFailure } from '../errors/actionable';

export interface BackupPathInfo {
  originalPath: string;
  timestamp: Date;
  priority: BackupPriority;
}

export type BackupPriority = 'normal' | 'conflict';

export interface CreateBackupOptions {
  priority?: BackupPriority;
  /** Mandatory single-file delete backup. Preserve binary data and verify the saved bytes. */
  expectedSha256?: string;
  destination?: string;
  check?: () => void;
  binary?: boolean;
}

export async function hashStream(input: Readable): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of input) hash.update(chunk);
  return hash.digest('hex');
}

export interface BackupStorage {
  fs: FileSystem;
  root: string;
  pathResolver: typeof path | typeof upath;
}

export type BackupSkipReason =
  | 'disabled'
  | 'target-missing'
  | 'not-a-file'
  | 'binary-or-unsupported';

export type BackupResult =
  | { status: 'created'; path: string; warnings: readonly string[]; sha256: string; size: number }
  | { status: 'skipped'; reason: BackupSkipReason }
  | { status: 'failed'; reason: string; versionChanged?: boolean };

export class DeleteBackupPreflightError extends TypedFailure {
  readonly created: number;
  readonly total: number;

  constructor(created: number, total: number, cause?: unknown) {
    super(
      'backup.delete-preflight-failed',
      `Delete backup preflight created ${created} of ${total} copies; nothing deleted.`,
      {
        backupProgress: {
          created,
          total,
          nothingDeleted: true,
        },
      },
      cause
    );
    this.name = 'DeleteBackupPreflightError';
    this.created = created;
    this.total = total;
  }
}

type BackupFileKind = 'text' | 'binary' | 'unknown';

const TEXT_EXTENSIONS = new Set([
  '.php', '.php3', '.php4', '.php5', '.phtml', '.inc', '.module', '.theme', '.install',
  '.css', '.scss', '.sass', '.less', '.styl', '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx',
  '.json', '.json5', '.jsonc', '.html', '.htm', '.xhtml', '.xml', '.xsl', '.xslt', '.svg',
  '.md', '.markdown', '.txt', '.csv', '.tsv', '.yaml', '.yml', '.toml', '.ini', '.cfg',
  '.conf', '.config', '.properties', '.env', '.sh', '.bash', '.zsh', '.fish', '.ps1', '.bat',
  '.cmd', '.sql', '.graphql', '.gql', '.vue', '.svelte', '.twig', '.tpl', '.mustache', '.hbs',
  '.ejs', '.njk', '.liquid', '.log', '.map', '.lock', '.manifest', '.webmanifest', '.po', '.pot',
  '.pem', '.crt', '.key', '.cer', '.http', '.rest', '.gradle', '.groovy', '.java', '.kt', '.kts',
  '.c', '.cc', '.cpp', '.h', '.hpp', '.cs', '.go', '.rs', '.py', '.rb', '.pl', '.lua', '.r',
]);

const BINARY_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.tif', '.tiff', '.ico', '.avif', '.heic',
  '.heif', '.psd', '.ai', '.raw', '.svgz', '.mp4', '.m4v', '.mov', '.avi', '.mkv', '.webm',
  '.wmv', '.flv', '.mpeg', '.mpg', '.3gp', '.mp3', '.wav', '.ogg', '.oga', '.m4a', '.aac',
  '.flac', '.opus', '.wma', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.pdf', '.zip', '.rar',
  '.7z', '.tar', '.gz', '.tgz', '.bz2', '.xz', '.zst', '.cab', '.exe', '.dll', '.so', '.dylib',
  '.bin', '.dat', '.db', '.sqlite', '.sqlite3', '.class', '.jar', '.war', '.wasm', '.pyc', '.doc',
  '.docx', '.xls', '.xlsx', '.ppt', '.pptx', '.odt', '.ods', '.odp', '.swf', '.mo',
]);

const TEXT_FILENAMES = new Set([
  '.editorconfig', '.gitattributes', '.gitignore', '.htaccess', '.npmrc', '.nvmrc', '.prettierrc',
  '.stylelintrc', 'dockerfile', 'makefile', 'procfile', 'license', 'readme', 'changelog',
]);

const SAMPLE_SIZE = 8192;
const RECENT_BACKUPS_TO_KEEP = 50;
const CONFLICT_BACKUPS_TO_KEEP = 5;

export function getBackupFolder(
  root: string,
  backupFolder: string,
  pathResolver: typeof path | typeof upath = upath
): string {
  return pathResolver.join(root, backupFolder);
}

export function getBackupDirForTarget(
  targetPath: string,
  backupFolder: string,
  remotePath: string,
  storageRoot?: string,
  pathResolver: typeof path | typeof upath = upath
): string {
  const backupRoot = storageRoot ?? getBackupFolder(remotePath, backupFolder, pathResolver);
  const relativeDir = upath.dirname(upath.relative(remotePath, targetPath));
  if (relativeDir === '.' || relativeDir === '/') {
    return backupRoot;
  }
  // Preserve remote directory layout, but use the backup filesystem's separators.
  const normalizedRelativeDir =
    pathResolver === upath ? relativeDir : pathResolver.normalize(relativeDir);
  return pathResolver.join(backupRoot, normalizedRelativeDir);
}

export function getBackupPath(
  targetPath: string,
  backupFolder: string,
  remotePath: string,
  timestamp: Date = new Date(),
  storageRoot?: string,
  pathResolver: typeof path | typeof upath = upath,
  priority: BackupPriority = 'normal'
): string {
  const backupDir = getBackupDirForTarget(targetPath, backupFolder, remotePath, storageRoot, pathResolver);
  const filename = upath.basename(targetPath);
  const timestampStr = formatTimestamp(timestamp);
  const prioritySuffix = priority === 'conflict' ? '.conflict' : '';
  return pathResolver.join(backupDir, `${filename}.${timestampStr}${prioritySuffix}.bak`);
}

export function parseBackupPath(
  backupPath: string,
  backupFolder: string,
  remotePath: string,
  storageRoot?: string,
  pathResolver: typeof path | typeof upath = upath
): BackupPathInfo | null {
  const backupRoot = storageRoot ?? getBackupFolder(remotePath, backupFolder, pathResolver);

  const normalizedBackupPath = pathResolver.normalize(backupPath);
  const normalizedBackupRoot = pathResolver.normalize(backupRoot);
  if (!normalizedBackupPath.startsWith(normalizedBackupRoot + pathResolver.sep)) {
    return null;
  }

  const relativeBackupPath = pathResolver.relative(normalizedBackupRoot, normalizedBackupPath);
  const basename = pathResolver.basename(relativeBackupPath);
  const dir = pathResolver.dirname(relativeBackupPath);

  const match = basename.match(/^(.+)\.(\d{14,17})(\.conflict)?\.bak$/);
  if (!match) {
    return null;
  }

  const originalFilename = match[1];
  const parsedTimestamp = parseTimestamp(match[2]);
  if (!parsedTimestamp) {
    return null;
  }

  let originalRelativeDir = dir;
  if (originalRelativeDir === '.') {
    originalRelativeDir = '';
  }

  // Remote original paths are always posix; local separators need translation.
  const originalRelativeDirPosix =
    pathResolver === upath ? originalRelativeDir : originalRelativeDir.replace(/\\/g, '/');

  const originalPath = originalRelativeDirPosix
    ? upath.join(remotePath, originalRelativeDirPosix, originalFilename)
    : upath.join(remotePath, originalFilename);

  return {
    originalPath,
    timestamp: parsedTimestamp,
    priority: match[3] ? 'conflict' : 'normal',
  };
}

export function classifyBackupPath(targetPath: string): BackupFileKind {
  const basename = upath.basename(targetPath).toLowerCase();
  if (TEXT_FILENAMES.has(basename) || basename === '.env' || basename.startsWith('.env.')) {
    return 'text';
  }

  const extension = upath.extname(basename);
  if (TEXT_EXTENSIONS.has(extension)) {
    return 'text';
  }
  if (BINARY_EXTENSIONS.has(extension)) {
    return 'binary';
  }
  return 'unknown';
}

export function isBinaryContentSample(sample: Buffer): boolean {
  if (sample.length === 0) {
    return false;
  }

  // UTF BOMs identify text even though UTF-16 contains zero bytes.
  if (
    (sample[0] === 0xef && sample[1] === 0xbb && sample[2] === 0xbf) ||
    (sample[0] === 0xff && sample[1] === 0xfe) ||
    (sample[0] === 0xfe && sample[1] === 0xff)
  ) {
    return false;
  }

  let suspiciousBytes = 0;
  for (const byte of sample) {
    if (byte === 0) {
      return true;
    }
    const isAllowedWhitespace = byte === 9 || byte === 10 || byte === 12 || byte === 13;
    if ((byte < 32 && !isAllowedWhitespace) || byte === 127) {
      suspiciousBytes += 1;
    }
  }

  return suspiciousBytes / sample.length > 0.1;
}

interface SampledStream {
  source: Readable;
  captured: Buffer[];
  sample: Buffer;
  ended: boolean;
}

async function sampleStream(source: Readable): Promise<SampledStream> {
  return new Promise((resolve, reject) => {
    const captured: Buffer[] = [];
    let capturedLength = 0;

    const cleanup = () => {
      source.removeListener('data', onData);
      source.removeListener('end', onEnd);
      source.removeListener('error', onError);
    };
    const finish = (ended: boolean) => {
      cleanup();
      const allCaptured = Buffer.concat(captured);
      resolve({
        source,
        captured,
        sample: allCaptured.subarray(0, SAMPLE_SIZE),
        ended,
      });
    };
    const onData = (chunk: Buffer | string) => {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      captured.push(buffer);
      capturedLength += buffer.length;
      if (capturedLength >= SAMPLE_SIZE) {
        source.pause();
        finish(false);
      }
    };
    const onEnd = () => finish(true);
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    source.on('data', onData);
    source.once('end', onEnd);
    source.once('error', onError);
  });
}

function replaySampledStream(sampled: SampledStream): Readable {
  const replay = new PassThrough();
  sampled.captured.forEach(chunk => replay.write(chunk));
  if (sampled.ended) {
    replay.end();
  } else {
    sampled.source.once('error', error => replay.destroy(error));
    sampled.source.pipe(replay);
  }
  return replay;
}

async function discardSampledStream(sampled: SampledStream): Promise<void> {
  if (sampled.ended) {
    return;
  }
  await new Promise<void>(resolve => {
    sampled.source.once('end', resolve);
    sampled.source.once('error', resolve);
    sampled.source.resume();
  });
}

async function getBackupInput(targetPath: string, targetFs: FileSystem): Promise<Readable | null> {
  const kind = classifyBackupPath(targetPath);
  if (kind === 'binary') {
    logger.info(`backup skipped (binary): ${targetPath}`);
    return null;
  }

  const source = await targetFs.get(targetPath);
  if (kind === 'text') {
    return source;
  }

  const sampled = await sampleStream(source);
  if (isBinaryContentSample(sampled.sample)) {
    await discardSampledStream(sampled);
    logger.info(`backup skipped (binary): ${targetPath}`);
    return null;
  }
  return replaySampledStream(sampled);
}

/** The source and independently re-read copy must agree, including binary bytes. */
async function copyVerified(
  input: Readable, fs: FileSystem, destination: string, expected?: string, check: () => void = () => {}
) {
  const digest = createHash('sha256');
  let size = 0;
  let owned = false;
  let fd: unknown;
  const close = async () => {
    if (fd === undefined) return;
    const opened = fd;
    fd = undefined;
    if (fs instanceof SFTPFileSystem && fs.getClient().isClosed()) return;
    await fs.close(opened);
  };
  try {
    check();
    if (fs instanceof SFTPFileSystem) {
      fd = await fs.open(destination, 'wx', 0o600);
      owned = true;
    }
    input.pause().on('data', chunk => {
      digest.update(chunk);
      size += Buffer.byteLength(chunk);
    });
    check();
    await withFileDispatch(check, () => fs.put(input, destination, fd !== undefined
      ? { fd, autoClose: false }
      : { flags: 'wx', mode: 0o600, onOpened: () => { owned = true; } }));
    await close();
    const sha256 = digest.digest('hex');
    check();
    const stat = await fs.lstat(destination);
    if (expected && expected !== sha256) {
      throw codeError('stale_revision', 'The source changed while the backup was being created.');
    }
    if (stat.type !== FileType.File || stat.size !== size ||
        await hashStream(await fs.get(destination)) !== sha256) {
      throw codeError('backup_verification_failed', 'The backup did not match the previous bytes.');
    }
    return { sha256, size };
  } catch (error) {
    input.destroy();
    await close().catch(() => undefined);
    // FTP has no exclusive open. A failed transfer does not prove ownership.
    if (owned && !(fs instanceof FTPFileSystem)) {
      try { check(); await fs.unlink(destination); } catch { /* leave uncertain data untouched */ }
    }
    throw error;
  }
}

/** A single FTP control socket cannot RETR and STOR simultaneously. A limited
 * SFTP session can likewise have only one free descriptor. Spool privately,
 * in streams, instead of acquiring another connection or buffering the file. */
async function saveCopy(
  input: Readable, source: FileSystem, fs: FileSystem, destination: string, options: CreateBackupOptions
) {
  if (source !== fs || !(fs instanceof FTPFileSystem || fs instanceof SFTPFileSystem)) {
    return copyVerified(input, fs, destination, options.expectedSha256, options.check);
  }
  const temp = await privateSpool();
  const copy = await copyVerified(input, localFs, temp, options.expectedSha256, options.check);
  try {
    return await copyVerified(await localFs.get(temp), fs, destination, copy.sha256, options.check);
  } finally { await localFs.unlink(temp); }
}

export async function createBackup(
  targetPath: string,
  targetFs: FileSystem,
  backupConfig: BackupConfig,
  remotePath: string,
  storage?: BackupStorage,
  options: CreateBackupOptions = {}
): Promise<BackupResult> {
  if (!backupConfig.enabled || backupConfig.versions <= 0) return { status: 'skipped', reason: 'disabled' };
  try {
    const stat = await targetFs.lstat(targetPath);
    if (stat.type !== FileType.File) return { status: 'skipped', reason: 'not-a-file' };
  } catch (error) {
    if (missingFile(error)) return { status: 'skipped', reason: 'target-missing' };
    return { status: 'failed', reason: redactedErrorMessage(error) };
  }

  const resolver = storage?.pathResolver ?? upath;
  const backupFs = storage?.fs ?? targetFs;
  const root = storage?.root ?? getBackupFolder(remotePath, backupConfig.folder, resolver);
  const priority = options.priority ?? 'normal';
  let timestamp = new Date();
  const name = () => getBackupPath(targetPath, backupConfig.folder, remotePath, timestamp, root, resolver, priority);
  let backupPath = options.destination ?? name();
  const warnings: string[] = [];
  let input: Readable | null | undefined;
  try {
    if (!options.destination) {
      while (await fileExists(backupFs, backupPath)) {
        timestamp = new Date(timestamp.getTime() + 1);
        backupPath = name();
      }
    }
    options.check?.();
    input = options.expectedSha256 || options.binary
      ? await targetFs.get(targetPath) : await getBackupInput(targetPath, targetFs);
    if (!input) return { status: 'skipped', reason: 'binary-or-unsupported' };
    if (!options.destination) await backupFs.ensureDir(resolver.dirname(backupPath));
    const saved = await saveCopy(input, targetFs, backupFs, backupPath, options);
    if (!options.destination) {
      try {
        await pruneBackups(targetPath, targetFs, backupConfig, remotePath, storage,
          options.expectedSha256 || options.binary || backupConfig.versions === 1 ? backupPath : undefined);
      } catch {
        warnings.push('The backup was created but older copies could not be cleaned up.');
      }
    }
    return { status: 'created', path: backupPath, warnings, ...saved };
  } catch (error) {
    input?.destroy();
    return { status: 'failed', reason: redactedErrorMessage(error), versionChanged: error.code === 'stale_revision' };
  }
}

export interface BackupContext {
  config: ServiceConfig;
  remoteFs: FileSystem;
  localBasePath: string;
  remoteMode?: boolean;
}

export type CopyOutcome = 'confirmed' | 'unchanged' | 'unknown';
export interface PreparedBackup {
  id: string;
  sha256: string;
  finish(outcome: CopyOutcome): Promise<void>;
}
export type ManagedVersion = BackupEntry & { history: BackupHistory; backupPath: string };

function backupUnavailable() {
  return codeError('backup_unavailable', 'Check the backup location, privacy confirmation, permissions and free space.');
}

function backupRoot(ctx: BackupContext): BackupStorage {
  const { config, remoteFs, localBasePath } = ctx;
  const { folder, location } = config.backup;
  if (!config.targetId || !/^[a-f\d]{64}$/i.test(config.targetId) || !folder || /[\p{Cc}]/u.test(folder)) throw backupUnavailable();
  if (location === 'local') {
    const remote = ctx.remoteMode || config.remoteMode;
    const base = remote ? path.join(backupPrivateRoot(), 'copies') : localBasePath;
    const dir = remote ? base : path.resolve(base, folder);
    if (!remote && (path.isAbsolute(folder) || folder.split(/[\\/]/).includes('..') ||
      dir === base || !localPathContains(base, dir))) throw backupUnavailable();
    return { fs: localFs, root: path.join(dir, config.targetId), pathResolver: path };
  }
  if (!config.privateBackupConfirmed || folder.includes('\\')) throw backupUnavailable();
  const dir = path.posix.isAbsolute(folder) ? path.posix.normalize(folder) : path.posix.join(config.remotePath, folder);
  if (dir === '/' || dir === '.' || dir === config.remotePath || dir.split('/').includes('..')) throw backupUnavailable();
  if ((ctx.remoteMode || config.remoteMode) &&
    (!path.posix.isAbsolute(dir) || path.posix.relative(config.remotePath, dir).split('/')[0] !== '..')) {
    throw backupUnavailable();
  }
  return { fs: remoteFs, root: path.posix.join(dir, config.targetId), pathResolver: upath };
}

export async function checkBackupLocation(ctx: BackupContext, create = false): Promise<BackupStorage> {
  const storage = backupRoot(ctx);
  const { config } = ctx;
  const check = () => config.assertCurrent?.();
  check();
  if (storage.fs === localFs) {
    const remote = ctx.remoteMode || config.remoteMode;
    const base = remote ? backupPrivateRoot() : ctx.localBasePath;
    if (remote && create) await privateDirectory(base);
    if (remote && !create) {
      try { await localFs.lstat(base); }
      catch (error) { if (missingFile(error)) return storage; throw error; }
    }
    const validate = () => requireSafeLocalPath(base, storage.root, { type: 'directory', allowMissingLeaf: true });
    await validate();
    if (create) {
      await privateDirectory(storage.root);
      await validate();
    }
  } else {
    const parent = path.posix.dirname(storage.root);
    const parentStat = await inspectPath(storage.fs, parent, FileType.Directory, check);
    if (!parentStat || (config.remoteMode && (parentStat.mode & 0o077))) throw backupUnavailable();
    const inspect = () => inspectPath(storage.fs, storage.root, FileType.Directory, check);
    // Two files may be the first users of this private directory. Keep the
    // existence check, exclusive creation and permission change together.
    const stat = !create ? await inspect() : await withBackupCatalog(config,async()=>{
      const current = await inspect();
      if (current) return current;
      check();
      const fs = storage.fs;
      await withFileDispatch(check, () => fs instanceof FTPFileSystem ? fs.mkdirSingle(storage.root) : fs.mkdir(storage.root));
      check();
      await withFileDispatch(check, () => fs.chmod(storage.root, 0o700));
      return inspect();
    });
    if ((create && !stat) || (stat && (stat.mode & 0o077))) throw backupUnavailable();
  }
  return storage;
}

function copyPath(storage: BackupStorage, entry: BackupEntry): string {
  return storage.pathResolver.join(storage.root, entry.id + '.bak');
}

export async function listManagedBackups(ctx: BackupContext, file?: string): Promise<ManagedVersion[]> {
  const histories = await backupHistories(ctx.config, file);
  if (!histories.length) return [];
  const storage = backupRoot(ctx);
  const entries: ManagedVersion[] = [];
  for (const history of histories) {
    for (const entry of await backupEntries(ctx.config, history)) {
      entries.push({ ...entry, history, backupPath: copyPath(storage, entry) });
    }
  }
  return entries.sort((a, b) => b.time - a.time);
}

export async function requireManagedBackup(ctx: BackupContext, file: string, id: string) {
  const storage = await checkBackupLocation(ctx);
  const copy = (await listManagedBackups(ctx, file)).find(entry => entry.id === id);
  if (!copy) throw backupUnavailable();
  const stat = await storage.fs.lstat(copy.backupPath);
  if (stat.type !== FileType.File || stat.size !== copy.size || stat.target) throw backupUnavailable();
  ctx.config.assertCurrent?.();
  if (await hashStream(await storage.fs.get(copy.backupPath)) !== copy.sha256) throw backupUnavailable();
  return { storage, copy };
}

export async function deleteManagedBackup(ctx: BackupContext, file: string, id: string): Promise<void> {
  const { storage, copy } = await requireManagedBackup(ctx, file, id);
  const entries = await backupEntries(ctx.config, copy.history);
  if (entries.some(item => item.protected)) throw codeError('backup_protected', 'Review the unfinished operation before removing its backups.');
  ctx.config.assertCurrent?.();
  await withFileDispatch(() => ctx.config.assertCurrent?.(), () => storage.fs.unlink(copy.backupPath));
  await setBackupEntries(ctx.config, copy.history, entries.filter(row => row.id !== id));
}

async function removeVerifiedCopy(ctx: BackupContext, storage: BackupStorage, entry: BackupEntry) {
  const name = copyPath(storage, entry);
  const stat = await storage.fs.lstat(name);
  if (stat.type !== FileType.File || stat.target || stat.size !== entry.size ||
      await hashStream(await storage.fs.get(name)) !== entry.sha256) throw backupUnavailable();
  ctx.config.assertCurrent?.();
  await withFileDispatch(() => ctx.config.assertCurrent?.(), () => storage.fs.unlink(name));
}

async function finishCopy(
  ctx: BackupContext, history: BackupHistory, id: string, outcome: CopyOutcome | 'reviewed',
  restoreSource?: string, trace?: Trace
) {
  if (outcome === 'unknown') return;
  const entries = await backupEntries(ctx.config, history);
  const completed = entries.find(entry => entry.id === id);
  if (!completed) throw backupUnavailable();
  if (trace && completed.holdOwner && completed.holdOwner !== trace.entry.operationId) throw backupUnavailable();
  if (outcome === 'reviewed') ctx.config.assertCurrent?.();
  completed.protected = false;
  delete completed.sourceHold;
  delete completed.holdOwner;
  const latest = entries[entries.length - 1];
  if (outcome === 'unchanged' && restoreSource) latest.preferredId = restoreSource;
  await setBackupEntries(ctx.config, history, entries);
  // The recovery link must outlive the durable pin, even after the
  // destination server has already acknowledged the operation.
  trace?.backupFinished(history.originalPath, id);
  // One pending operation protects both its source and rollback, including
  // after restart. Never prune by scanning arbitrary files in a shared folder.
  const limit = ctx.config.backup.versions;
  if (entries.some(entry => entry.protected) || entries.length <= limit || limit <= 0) return;
  // Reviews may arrive out of order. Always give priority to the newest
  // operation, not to the receipt that happened to be reviewed last.
  // If the restore was refused C is still live. At limit one keep B.
  // A confirmed replacement instead needs C for rollback. At two keep both.
  const keep = new Set<string>();
  for (const candidate of [latest.preferredId, latest.id, latest.restoreId]) {
    if (candidate && keep.size < limit && entries.some(entry => entry.id === candidate)) keep.add(candidate);
  }
  const candidates = entries.map(entry => ({
    entry: { fspath: entry.id }, timestamp: new Date(entry.time), priority: entry.priority,
  }));
  for (const retained of selectBackupsToKeep(candidates, limit)) {
    if (keep.size < limit) keep.add(retained);
  }
  const storage = await checkBackupLocation(ctx);
  const remaining = [...entries];
  for (const entry of entries) {
    if (keep.has(entry.id)) continue;
    await removeVerifiedCopy(ctx, storage, entry);
    remaining.splice(remaining.indexOf(entry), 1);
    await setBackupEntries(ctx.config, history, remaining);
  }
}

/** Called under the same per-path reservation as the eventual mutation. */
export async function prepareBackup(
  ctx: BackupContext, file: string,
  options: { expectedSha256?: string; deleting?: boolean; restoreId?: string; priority?: BackupPriority } = {}
): Promise<PreparedBackup | undefined> {
  const { config, remoteFs } = ctx;
  const settings = config.backup;
  if (!settings?.enabled || settings.versions <= 0 || (options.deleting && !settings.onDelete)) return;
  assertChild(config.remotePath, file);
  const check = () => config.assertCurrent?.();
  const stat = await inspectPath(remoteFs, file, FileType.File, check);
  if (!stat) {
    if (options.deleting || options.expectedSha256) throw backupUnavailable();
    return;
  }
  const storage = await checkBackupLocation(ctx, true);
  const history = await activeHistory(config, file);
  const entries = await backupEntries(config, history);
  const restoreId = options.restoreId === 'legacy' ? undefined : options.restoreId;
  if (restoreId && !entries.some(entry => entry.id === restoreId)) throw backupUnavailable();
  const id = randomUUID();
  const destination = storage.pathResolver.join(storage.root, id + '.bak');
  const required = !!(options.deleting || options.restoreId || ctx.remoteMode || config.remoteMode);
  const trace = currentTrace();
  // Record the owner before allocating the .bak, so a failed Activity
  // write cannot strand a new copy outside the catalog.
  let registered = false;
  try {
    await trace?.holdBackup(file, id);
    check();
    const result = await createBackup(file, remoteFs, settings, config.remotePath, storage, {
      destination, check, expectedSha256: options.expectedSha256, binary: required,
    });
    if (result.status !== 'created') {
      if (result.status === 'failed' && result.versionChanged) {
        throw codeError('stale_revision', 'The file changed while preparing a backup.');
      }
      if (!required && result.status === 'skipped' && result.reason === 'binary-or-unsupported') return;
      throw backupUnavailable();
    }
    const entry: BackupEntry = {
      id, time: Date.now(), size: result.size, sha256: result.sha256,
      priority: options.priority || 'normal', protected: true, restoreId, holdOwner: trace?.entry.operationId,
    };
    try { await setBackupEntries(config, history, [...entries, entry]); }
    catch (error) {
      await checkBackupLocation(ctx).then(checked => removeVerifiedCopy(ctx, checked, entry))
        .catch(() => logger.warn('Check the unregistered backup in private storage.'));
      throw error;
    }
    registered = true;
    return {
      id, sha256: entry.sha256,
      finish: outcome => finishCopy(ctx, history, id, outcome, restoreId, trace),
    };
  } finally { if (!registered) trace?.backupFinished(file, id, true); }
}

/** An absent target has no rollback to protect the history. Pin the verified
 * source itself and put its existing ID in the journal before opening a file. */
export async function protectRestoreSource(
  ctx: BackupContext, file: string, id: string, sha256: string
): Promise<PreparedBackup> {
  for (const history of await backupHistories(ctx.config, file)) {
    const entries = await backupEntries(ctx.config, history);
    const selected = entries.find(entry => entry.id === id);
    if (!selected) continue;
    if (selected.sha256 !== sha256) throw backupUnavailable();
    if (selected.protected) throw codeError('backup_protected', 'Review the unfinished operation before restoring this backup.');
    const trace = currentTrace();
    try {
      await trace?.holdBackup(file, id);
      ctx.config.assertCurrent?.();
      selected.protected = true;
      selected.sourceHold = true;
      selected.holdOwner = trace?.entry.operationId;
      await setBackupEntries(ctx.config, history, entries);
    } catch (error) {
      trace?.backupFinished(file, id, true);
      throw error;
    }
    return { id, sha256, finish: outcome => finishCopy(ctx, history, id, outcome, id, trace) };
  }
  throw backupUnavailable();
}

/** Return a private streamable source. No FTP RETR/STOR interleaving and no
 * second read of an untrusted source after the user approves the revision. */
export async function snapshotBackup(fs: FileSystem, name: string, sha256: string, check: () => void) {
  check();
  const temp = await privateSpool();
  await copyVerified(await fs.get(name), localFs, temp, sha256, check);
  return { temp, release: () => localFs.unlink(temp) };
}

export async function releaseReviewedBackup(
  config: ServiceConfig, remotePath: string, backupId: string, context?: BackupContext,
  state?: Entry['items'][number]['state'], operationId?: string,
  releaseDecision?: {started?:boolean; begin():Promise<void>}
): Promise<void> {
  config.assertCurrent?.();
  assertChild(config.remotePath, remotePath);
  if (!context && !(config.remoteMode && config.backup.location === 'local')) throw backupUnavailable();
  if (context && (context.config.targetId !== config.targetId || context.config.remotePath !== config.remotePath ||
      context.config.backup.location !== config.backup.location || context.config.backup.folder !== config.backup.folder)) {
    throw backupUnavailable();
  }
  const ctx = context ? { ...context, config } : { config, localBasePath: backupPrivateRoot(), remoteFs: localFs };
  const unchanged = state === 'not_sent' || state === 'refused';
  const known = unchanged || state === 'confirmed' || state === 'unchanged' || state === 'skipped' || state === 'conflict';
  for (const history of await backupHistories(config, remotePath, backupId)) {
    const entries = await backupEntries(config, history);
    if (!entries.some(entry => entry.id === backupId)) continue;
    const release = reservePaths(config, [history.originalPath]);
    try {
      // The path could have moved while its index was being read. Never
      // prune a different incarnation at the old name or under a stale lock.
      const { copy } = await requireManagedBackup(ctx, history.originalPath, backupId);
      if (copy.history.id !== history.id) throw backupUnavailable();
      config.assertCurrent?.();
      // The receipt can outlive its hold. A repeated review must never
      // apply today's retention limit or release a later operation's pin.
      if (!copy.protected || (operationId && copy.holdOwner && operationId !== copy.holdOwner)) {
        if (known || releaseDecision?.started) return;
        throw backupUnavailable();
      }
      if (!releaseDecision?.started) await releaseDecision?.begin();
      config.assertCurrent?.();
      await finishCopy(ctx, history, backupId, unchanged ? 'unchanged' : 'reviewed',
        copy.sourceHold ? backupId : copy.restoreId);
      return;
    } finally { release(); }
  }
  // The intent may predate a pin or survive normal pruning of the ID.
  if (!known && !releaseDecision?.started) throw backupUnavailable();
}

/**
 * Back up everything that a delete is about to destroy.
 *
 * Unlike the overwrite backup this refuses to fail quietly: a delete is
 * irreversible, so if a copy can't be made the caller must not proceed. Any
 * failure throws.
 *
 * Returns the number of files backed up.
 */
export async function backupBeforeDelete(
  targetPath: string,
  targetFs: FileSystem,
  backupConfig: BackupConfig,
  remotePath: string,
  storage?: BackupStorage,
  expectedSha256?: string
): Promise<number> {
  if (!backupConfig.enabled || !backupConfig.onDelete || backupConfig.versions <= 0) {
    return 0;
  }

  const stat = await targetFs.lstat(targetPath);
  if (expectedSha256 && stat.type !== FileType.File) throw new DeleteBackupPreflightError(0, 1);

  let files: string[];
  if (stat.type === FileType.Directory) {
    // Backups kept on the server live under remotePath, so a delete high enough
    // up the tree would otherwise try to back up the backups.
    const excludeRoot = storage
      ? null
      : getBackupFolder(remotePath, backupConfig.folder, upath);

    files = [];
    await collectFilesToBackup(targetFs, targetPath, excludeRoot, files);
  } else if (stat.type === FileType.File) {
    files = [targetPath];
  } else {
    // A symlink's content isn't meaningfully restorable as a symlink, and
    // reading it would copy whatever it points at.
    logger.info(`skipping delete backup for ${targetPath}: not a regular file`);
    return 0;
  }

  if (files.length === 0) {
    return 0;
  }

  logger.info(`backing up ${files.length} file(s) before deleting ${targetPath}`);

  let backedUp = 0;
  for (const file of files) {
    const result = await createBackup(file, targetFs, backupConfig, remotePath, storage, { expectedSha256, binary: true });
    if (result.status !== 'created') {
      throw new DeleteBackupPreflightError(backedUp, files.length, result);
    }
    backedUp += 1;
  }

  return backedUp;
}

async function collectFilesToBackup(
  fs: FileSystem,
  dir: string,
  excludeRoot: string | null,
  acc: string[]
): Promise<void> {
  if (excludeRoot && isPathEqualOrInside(dir, excludeRoot)) {
    return;
  }

  const entries = await fs.list(dir);
  for (const entry of entries) {
    if (entry.type === FileType.Directory) {
      await collectFilesToBackup(fs, entry.fspath, excludeRoot, acc);
    } else if (entry.type === FileType.File) {
      if (excludeRoot && isPathEqualOrInside(entry.fspath, excludeRoot)) {
        continue;
      }
      acc.push(entry.fspath);
    }
  }
}

function isPathEqualOrInside(candidate: string, root: string): boolean {
  const normalizedCandidate = upath.normalize(candidate.replace(/\\/g, '/'));
  const normalizedRoot = upath.normalize(root.replace(/\\/g, '/'));
  return (
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

export async function pruneBackups(
  targetPath: string,
  targetFs: FileSystem,
  backupConfig: BackupConfig,
  remotePath: string,
  storage?: BackupStorage,
  requiredCopy?: string
): Promise<void> {
  if (!backupConfig.enabled || backupConfig.versions <= 0) {
    logger.info(`prune skipped for ${targetPath}: enabled=${backupConfig.enabled}, versions=${backupConfig.versions}`);
    return;
  }

  const pathResolver = storage?.pathResolver ?? upath;
  const backupFs = storage?.fs ?? targetFs;
  const backupRoot = storage?.root ?? getBackupFolder(remotePath, backupConfig.folder, pathResolver);

  const backupDir = getBackupDirForTarget(targetPath, backupConfig.folder, remotePath, backupRoot, pathResolver);
  logger.info(`pruning backups for ${targetPath} in ${backupDir} (keep ${backupConfig.versions})`);

  let entries: FileEntry[];
  try {
    entries = await backupFs.list(backupDir);
    logger.info(`found ${entries.length} entries in backup dir`);
  } catch (error) {
    logger.warn(`failed to list backup dir ${backupDir}: ${error.message}`);
    return;
  }

  const backups = entries
    .filter(entry => entry.type === FileType.File)
    .map(entry => {
      const parsed = parseBackupPath(
        entry.fspath,
        backupConfig.folder,
        remotePath,
        backupRoot,
        pathResolver
      );
      return {
        entry,
        timestamp: parsed?.timestamp ?? null,
        priority: parsed?.priority ?? 'normal',
        originalPath: parsed?.originalPath,
      };
    })
    .filter(
      (item): item is typeof item & { timestamp: Date; originalPath: string } =>
        item.timestamp !== null && item.originalPath === targetPath
    )
    .sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());

  logger.info(`matched ${backups.length} backups for ${targetPath}`);

  const limit = Math.max(0, Math.floor(backupConfig.versions));
  const keep = selectBackupsToKeep(backups, limit);
  if (requiredCopy && !keep.has(requiredCopy)) {
    // At a limit of one, retaining only the historical anchor would immediately
    // discard the only copy of the bytes we are about to delete.
    if (keep.size >= limit) keep.delete([...keep].pop()!);
    keep.add(requiredCopy);
  }
  const toDelete = backups.filter(item => !keep.has(item.entry.fspath));
  logger.info(`will delete ${toDelete.length} old backups`);

  for (const item of toDelete) {
    try {
      await fileOperations.removeFile(item.entry.fspath, backupFs, undefined);
      logger.info(`pruned old backup: ${item.entry.fspath}`);
    } catch (error) {
      logger.warn(`failed to prune backup ${item.entry.fspath}: ${error.message}`);
    }
  }
}

interface BackupCandidate {
  entry: Pick<FileEntry, 'fspath'>;
  timestamp: Date;
  priority: BackupPriority;
}

function selectEvenly<T>(items: T[], count: number): T[] {
  if (count <= 0 || items.length === 0) {
    return [];
  }
  if (count >= items.length) {
    return items.slice();
  }
  if (count === 1) {
    return [items[Math.floor((items.length - 1) / 2)]];
  }

  const selected: T[] = [];
  const used = new Set<number>();
  for (let index = 0; index < count; index++) {
    const itemIndex = Math.round((index * (items.length - 1)) / (count - 1));
    if (!used.has(itemIndex)) {
      used.add(itemIndex);
      selected.push(items[itemIndex]);
    }
  }
  return selected;
}

function selectBackupsToKeep(backups: BackupCandidate[], limit: number): Set<string> {
  const keep = new Set<string>();
  if (limit <= 0 || backups.length === 0) {
    return keep;
  }

  const add = (candidate: BackupCandidate) => {
    if (keep.size < limit) {
      keep.add(candidate.entry.fspath);
    }
  };

  // Historical anchor.
  add(backups[0]);

  // Preserve the newest versions first. Iterating newest-to-oldest also makes
  // small user-defined limits keep the most useful recent snapshots.
  const recentStart = Math.max(0, backups.length - RECENT_BACKUPS_TO_KEEP);
  for (let index = backups.length - 1; index >= recentStart; index--) {
    add(backups[index]);
  }

  // Keep up to five newest confirmed conflict-overwrite backups, including
  // older ones that are outside the recent window.
  backups
    .filter(candidate => candidate.priority === 'conflict')
    .slice(-CONFLICT_BACKUPS_TO_KEEP)
    .reverse()
    .forEach(add);

  const remainingSlots = limit - keep.size;
  if (remainingSlots > 0) {
    const middleCandidates = backups.filter(candidate => !keep.has(candidate.entry.fspath));
    selectEvenly(middleCandidates, remainingSlots).forEach(add);
  }

  return keep;
}

async function fileExists(fs: FileSystem, path: string): Promise<boolean> {
  try {
    await fs.lstat(path);
    return true;
  } catch (error) {
    if (missingFile(error)) return false;
    throw error;
  }
}

function formatTimestamp(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, '0');
  const padMs = (n: number) => n.toString().padStart(3, '0');
  return (
    date.getUTCFullYear().toString() +
    pad(date.getUTCMonth() + 1) +
    pad(date.getUTCDate()) +
    pad(date.getUTCHours()) +
    pad(date.getUTCMinutes()) +
    pad(date.getUTCSeconds()) +
    padMs(date.getUTCMilliseconds())
  );
}

function parseTimestamp(str: string): Date | null {
  if (!/^\d{14,17}$/.test(str)) {
    return null;
  }
  const year = parseInt(str.slice(0, 4), 10);
  const month = parseInt(str.slice(4, 6), 10) - 1;
  const day = parseInt(str.slice(6, 8), 10);
  const hour = parseInt(str.slice(8, 10), 10);
  const minute = parseInt(str.slice(10, 12), 10);
  const second = parseInt(str.slice(12, 14), 10);
  const ms = str.length === 17 ? parseInt(str.slice(14, 17), 10) : 0;
  const date = new Date(Date.UTC(year, month, day, hour, minute, second, ms));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() !== month ||
    date.getUTCDate() !== day ||
    date.getUTCHours() !== hour ||
    date.getUTCMinutes() !== minute ||
    date.getUTCSeconds() !== second ||
    date.getUTCMilliseconds() !== ms
  ) {
    return null;
  }
  return date;
}
