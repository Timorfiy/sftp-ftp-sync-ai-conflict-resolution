import * as path from 'path';
import * as vscode from 'vscode';
import { FileSystem, FileType, FTPFileSystem } from '../core/fs';
import type { FileStats } from '../core/fs/fileSystem';
import { FileHandlerContext, handleCtxFromUri } from '../fileHandlers/createFileHandler';
import { isConflictPathActive } from '../fileHandlers/transfer/conflictBridge';
import { isConflictStatePath } from '../fileHandlers/transfer/conflictStateIsolation';
import { localPathContains, localPathKey } from '../helper/localPaths';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { toRemotePath } from '../helper/paths';
import { protectedPath } from '../access/guards';
import type { FileJob, FileOutcome } from './uploadContract';

const posix = path.posix;
const fold = (s: string) => s.normalize('NFC').toLowerCase();
const protectedName = /^(?:\.vscode(?:-sftp)?|\.git(?:-credentials)?|\.ssh|\.cursor|\.kent-tmp|\.sftp(?:-sync-ai)?|\.s?ftpconfig|\.netrc|\.npmrc|authorized_keys|known_hosts|s?ftp\.jsonc?|\.env(?:\..*)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?|.*\.(?:pem|key|ppk|p12|pfx)|.*\.sftp-sync-.*\.tmp)$/i;
const invalidPart = /[?*[\]{}:<>|"\\]|[!+@]\(|[. ]$|^\s|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)|~\d+(?:\.|$)/i;

export class FileCheckError extends Error {
  constructor(message: string, readonly status: FileOutcome['status'] = 'blocked') { super(message); }
}

export interface FilePlan {
  ctx: FileHandlerContext;
  from: string;
  to?: string;
  localTo?: string;
  caseOnly: boolean;
}

function relativeFile(root: string, input: string): string {
  const name = input.replace(/\\/g, '/');
  if (!name || name.startsWith('//') || name.endsWith('/') || name.split('/').includes('..') ||
    /\p{Cc}/u.test(name) || (process.platform === 'win32' && /^(?:[a-z]:(?!\/)|\/)/i.test(name)) ||
    (process.platform !== 'win32' && /^[a-z]:/i.test(name))) {
    throw new FileCheckError('Use an unambiguous path inside the selected workspace. Traversal is forbidden.');
  }
  const absolute = path.resolve(root, name);
  const relative = path.relative(root, absolute).split(path.sep).join('/');
  if (!relative || !localPathContains(root, absolute) || relative.split('/').some(part => invalidPart.test(part)) ||
    name.endsWith('/.') || /[?*[\]{}]|[!+@]\(/.test(name)) {
    throw new FileCheckError('Expected a literal file inside the workspace. Roots, ambiguous names and patterns are forbidden.');
  }
  return relative;
}

function resolveFile(root: string, relative: string): FileHandlerContext {
  const file = path.join(root, relative);
  if (protectedPath(relative, true) || relative.split('/').some(part => protectedName.test(part)) || isConflictStatePath(file)) {
    throw new FileCheckError('Protected project, credential or extension path.');
  }
  const uri = vscode.Uri.file(file);
  const owner = vscode.workspace.getWorkspaceFolder(uri);
  if (!owner || localPathKey(owner.uri.fsPath) !== localPathKey(root)) {
    throw new FileCheckError('Path belongs to a different or closed workspace.');
  }
  const ctx = handleCtxFromUri(uri);
  const { config, fileService, target } = ctx;
  if (config.remoteMode || !['ftp', 'sftp'].includes(config.protocol) || localPathKey(fileService.workspace) !== localPathKey(root) ||
    !localPathContains(root, fileService.baseDir) || !localPathContains(fileService.baseDir, file) ||
    localPathKey(file) === localPathKey(fileService.baseDir)) {
    throw new FileCheckError('No matching FTP/SFTP project in this workspace.');
  }
  const base = posix.normalize(config.remotePath);
  const remote = target.remoteFsPath;
  const relativeRemote = posix.relative(base, remote);
  if (!relativeRemote || relativeRemote.startsWith('../') || relativeRemote === '..' ||
    base.split('/').some(part => part && part !== '.' && (protectedName.test(part) || invalidPart.test(part) || /\p{Cc}/u.test(part))) ||
    base.startsWith('-') || remote.startsWith('-') || remote !== toRemotePath(file, fileService.baseDir, base) ||
    relativeRemote !== path.relative(fileService.baseDir, file).split(path.sep).join('/')) {
    throw new FileCheckError('Path cannot be mapped safely below remotePath.');
  }
  if (fileService.isConnectionFile(file, config) ||
    (config.backup?.folder && localPathContains(path.join(fileService.baseDir, config.backup.folder), file))) {
    throw new FileCheckError('Protected key, connection configuration or backup path.');
  }
  if (config.ignore?.(file)) throw new FileCheckError('Excluded by project configuration.', 'excluded');
  return ctx;
}

/** Resolve every name and check the whole batch before the first remote command. */
export function planFiles(workspace: string, job: FileJob): (FilePlan | undefined)[] {
  const claims: { item: FileJob['files'][number]; name: string; localDestination?:string }[] = [];
  const plans = job.files.map(item => {
    try {
      if ('path' in item) item.path = relativeFile(workspace, item.path);
      else {
        item.from = relativeFile(workspace, item.from);
        item.to = relativeFile(workspace, item.to);
      }
      const paths = 'path' in item ? [item.path] : [item.from, item.to];
      const [ctx, dest] = paths.map(p => resolveFile(workspace, p));
      const from = ctx.target.remoteFsPath;
      const to = dest?.target.remoteFsPath;
      if (dest && (dest.fileService !== ctx.fileService || dest.profile !== ctx.profile || from === to)) {
        throw new FileCheckError('Source and destination must be distinct files in one project and profile.');
      }
      if (to && job.kind === 'rename_files' && posix.dirname(from) !== posix.dirname(to)) {
        throw new FileCheckError('Use move_files to change directories.');
      }
      const caseOnly = !!to && posix.dirname(from) === posix.dirname(to) && fold(from) === fold(to);
      if (to && (from.startsWith(to + '/') || to.startsWith(from + '/'))) {
        throw new FileCheckError('A file cannot be its own parent.');
      }
      const endpoint = JSON.stringify([ctx.config.protocol, ctx.config.host.toLowerCase(), ctx.config.port]);
      for (const file of [from, to]) {
        if (!file) continue;
        // The server can hold distinct case and Unicode spellings even on
        // a Windows client. Check the Local name only for a destination
        // shared by two selection items, using its own volume's policy.
        const name = endpoint + '/' + file + '/';
        const localDestination = dest && file===to ? localPathKey(dest.target.localFsPath) : undefined;
        for (const claim of claims) {
          if (claim.item !== item && (name.startsWith(claim.name) || claim.name.startsWith(name) ||
              (localDestination !== undefined && claim.localDestination === localDestination))) {
            const message = 'Duplicate or overlapping batch paths. Split dependent changes into separate confirmed calls.';
            Object.assign(claim.item, { status: 'blocked', message });
            Object.assign(item, { status: 'blocked', message });
          }
        }
        claims.push({ item, name, localDestination });
      }
      return { ctx, from, to, localTo: dest?.target.localFsPath, caseOnly };
    } catch (error) {
      item.status = error instanceof FileCheckError ? error.status : 'blocked';
      item.message = error instanceof FileCheckError ? error.message : 'Cannot resolve this path in the active project.';
      return undefined;
    }
  });
  return plans;
}

export async function checkLocal(plan: FilePlan) {
  const { ctx } = plan;
  for (const file of [ctx.target.localFsPath, plan.localTo]) {
    if (!file) continue;
    ctx.config.assertCurrent?.(file);
    if (isConflictPathActive(file)) throw new FileCheckError('Resolve the active upload conflict first.', 'conflict');
    const active = resolveFile(ctx.fileService.workspace, path.relative(ctx.fileService.workspace, file).split(path.sep).join('/'));
    if (active.fileService !== ctx.fileService || active.profile !== ctx.profile ||
      active.config.targetId !== ctx.config.targetId ||
      active.config.remotePath !== ctx.config.remotePath || active.connectionLabel !== ctx.connectionLabel ||
      active.config.host !== ctx.config.host || active.config.port !== ctx.config.port ||
      active.config.username !== ctx.config.username || active.config.protocol !== ctx.config.protocol) {
      throw new FileCheckError('The project or active profile changed while this operation was pending.');
    }
    await requireSafeLocalPath(ctx.fileService.workspace, file, { type: 'file', allowMissingLeaf: true });
    ctx.config.assertCurrent?.(file);
  }
}

async function entry(fs: FileSystem, name: string, casePeer?: string): Promise<FileStats | undefined> {
  // FTP lstat is listing-based. Inspect the actual spelling to catch aliases
  // and distinguish a case-only rename on a case-insensitive server.
  if (fs instanceof FTPFileSystem || casePeer) {
    const entries = await fs.list(posix.dirname(name));
    const exact = entries.find(e => e.name === posix.basename(name));
    if (!exact) {
      const alias = entries.find(e => fold(e.name) === fold(posix.basename(name)));
      if (alias && (!casePeer || alias.name !== posix.basename(casePeer))) {
        throw new FileCheckError('Another remote entry differs only by spelling or case.');
      }
      if (fs instanceof FTPFileSystem && !await fs.confirmsMissing(name)) {
        throw new FileCheckError('FTP listing and SIZE disagree. Cannot safely determine file identity.');
      }
      return undefined;
    }
    if (fs instanceof FTPFileSystem) return fs.ensureAccurateMtime(exact);
  }
  try { return await fs.lstat(name); }
  catch (error) {
    if (error?.code === 2 || error?.code === 'ENOENT') return undefined;
    throw error;
  }
}

export async function inspectRemote(fs: FileSystem, root: string, name: string, casePeer?: string) {
  const prefix = posix.isAbsolute(root) ? '/' : '.';
  const parents = posix.dirname(name).split('/').filter(p => p && p !== '.');
  const rootDepth = root.split('/').filter(p => p && p !== '.').length;
  const missing: string[] = [];
  let current = prefix;
  for (let i = 0; i < parents.length; ++i) {
    current = posix.join(current, parents[i]);
    const stat = missing.length ? undefined : await entry(fs, current);
    if (!stat) {
      if (i < rootDepth) throw new FileCheckError('Configured remotePath is missing or inaccessible.');
      missing.push(current);
    } else if (stat.type !== FileType.Directory || stat.target) {
      throw new FileCheckError('A remote parent is a symbolic link or is not a directory.');
    }
  }
  const stat = missing.length ? undefined : await entry(fs, name, casePeer);
  if (stat && (stat.type !== FileType.File || stat.target)) {
    throw new FileCheckError('Only regular remote files are supported. Links and directories are blocked.');
  }
  return { stat, missing };
}
