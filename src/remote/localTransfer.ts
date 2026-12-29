import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { createHash } from 'crypto';
import type { Project } from '../access/project';
import { protectedPath } from '../access/guards';
import { codeError } from '../access/storage';
import { localPathContains, localPathKey } from '../helper/localPaths';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { getAllFileService } from '../modules/serviceManager';
import { isDownloadTemporaryPath } from '../modules/watcherSuppression';

export interface LocalSelection {
  localPath: string;
  size: number;
  exists: boolean;
  sha256(): Promise<string>;
  checkDirty(): void;
  check(): void;
}

const unavailable = () => codeError('local_unavailable','Choose a regular local file without links.');
const changed = () => codeError('local_changed','The local file changed after selection. Review it again.');
const protectedFile = () => codeError('protected_path','Choose a file outside protected or excluded paths.');

function checkAllowed(project: Project, file: string) {
  if (protectedPath(file) ||
      /(^|[\\/])(?:\.(?:vscode|cursor|sftp|ftpconfig|git-credentials)|authorized_keys|known_hosts)(?:[\\/]|$)/i.test(file) ||
      isDownloadTemporaryPath(file) || localPathContains(project.folder.root,file)) throw protectedFile();

  // A file outside the binding may still be a key or a backup for a different
  // open service. A manual selection must not bypass those protections.
  for (const service of new Set([project.service, ...getAllFileService()])) {
    const config = service === project.service ? project.config : service.getConfig();
    if (service.isConnectionFile(file,config)) throw protectedFile();
    if (!localPathContains(service.baseDir,file)) continue;
    const backup = config.backup;
    if (config.ignore?.(file) || (!service.access?.isRemote && backup?.location === 'local' && backup.folder &&
        localPathContains(path.resolve(service.baseDir,backup.folder),file))) throw protectedFile();
  }
}

function identity(info: fs.BigIntStats) {
  return [info.dev,info.ino,info.birthtimeNs].join('.');
}

function stamp(info?: fs.BigIntStats) {
  if (!info) return;
  if (!info.isFile() || info.isSymbolicLink() || info.nlink !== 1n) throw unavailable();
  return [identity(info),info.size,info.ctimeNs,info.mtimeNs,info.mode].join('.');
}

function parentIdentities(root: string, file: string) {
  let directory = root;
  return path.relative(root,path.dirname(file)).split(path.sep).map(part => {
    directory = path.join(directory,part);
    const info = fs.lstatSync(directory,{bigint:true});
    if (info.isSymbolicLink() || !info.isDirectory()) throw unavailable();
    return identity(info);
  }).join('/');
}

export function inspectLocal(
  project: Project, uri: vscode.Uri, download: boolean, signal: AbortSignal
): LocalSelection {
  const file = uri.fsPath;
  if (uri.scheme !== 'file' || uri.authority || uri.query || uri.fragment || !path.isAbsolute(file) ||
      /[\p{Cc}\p{Cs}]/u.test(file) || /^[\\/]{2}/.test(file) ||
      file.split(path.sep).some(part => part === '.' || part === '..') ||
      (process.platform === 'win32' && (file.slice(2).includes(':') || /[. ](?:[\\/]|$)/.test(file)))) throw unavailable();
  const root = path.parse(file).root;
  checkAllowed(project,file);

  const localKey = localPathKey(file);
  const checkDirty = () => {
    if (vscode.workspace.textDocuments.some(doc =>
      doc.isDirty && doc.uri.scheme === 'file' && localPathKey(doc.uri.fsPath) === localKey)) {
      throw codeError('dirty_local_buffer','Save or revert the open local document first.');
    }
  };
  checkDirty();
  const parents = parentIdentities(root,file);
  const stat = fs.lstatSync(file,{bigint:true,throwIfNoEntry:false});
  const expected = stamp(stat);
  if (!download && !stat) throw unavailable();
  const check = () => {
    if (signal.aborted) throw codeError('cancelled','Transfer cancelled.');
    checkDirty();
    if (parentIdentities(root,file) !== parents ||
        stamp(fs.lstatSync(file,{bigint:true,throwIfNoEntry:false})) !== expected) throw changed();
  };
  async function sha256() {
    check();
    await requireSafeLocalPath(root,file,{type:'file'}).catch(() => { throw unavailable(); });
    const source = await fs.promises.open(file,fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const hash = createHash('sha256');
    try {
      if (stamp(await source.stat({bigint:true})) !== expected) throw changed();
      for await (const bytes of source.createReadStream({autoClose:false,signal})) hash.update(bytes);
      if (stamp(await source.stat({bigint:true})) !== expected) throw changed();
    } finally { await source.close(); }
    check();
    return hash.digest('hex');
  }
  return {localPath:file,size:Number(stat?.size ?? 0),exists:!!stat,sha256,checkDirty,check};
}
