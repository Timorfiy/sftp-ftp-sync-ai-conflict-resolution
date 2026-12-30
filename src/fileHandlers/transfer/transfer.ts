import * as path from 'path';
import type { Stats } from 'fs';
import {
  FileSystem,
  FileEntry,
  FileType,
  TransferTask,
  TransferOption as TransferTaskTransferOption,
  TransferDirection,
  commitLocalChange,
  fileOperations,
} from '../../core';
import { FileHandleOption } from '../option';
import { flatten } from '../../utils';
import logger from '../../logger';
import { getOpenTextDocuments } from '../../host';
import type { ConflictReportRef } from './conflictBridge';
import {
  isConflictStatePath,
  isConflictStatePathOrAncestor,
} from './conflictStateIsolation';
import { withPathFailure } from '../../errors/actionable';
import { createDownloadDirectory, suppressWatcherFor } from '../../modules/watcherSuppression';
import { assertActivityNotCancelled, discoverActivityItem, recordActivityAction, settleActivityChildren, currentActivity } from '../../modules/activity';
import { toLocalPath, toRemotePath } from '../../helper/paths';
import { localPathKey } from '../../helper/localPaths';
import { requireSafeLocalPath } from '../../helper/safeLocalPath';
import { activeScope } from '../../access/scope';
import { withDirectoryStep } from '../../access/locks';
import { codeError } from '../../access/storage';
import { changeRemote, inspectPath, statOrMissing } from '../../core/fs/guardedPath';
import { FTPFileSystem } from '../../core/fs';
import { hashStream, recordBackupChange } from '../../core/backup';

export interface FileTransferContext {
  srcFsPath: string;
  targetFsPath: string;
  srcFs: FileSystem;
  targetFs: FileSystem;
  fileType: FileType;
  transferDirection: TransferDirection;
  sourceMtime: number;
  sourceSize: number;
  sha256?: string;
  conflictOverwrite?: boolean;
  conflictReport?: ConflictReportRef;
  expectedRemoteSha256?: string;
  expectedLocalSha256?: string;
  checkedRemote?: TransferTaskTransferOption['checkedRemote'];
}

export interface TransferLifecycleOption {
  selectedType?: FileType;
  reserveParent?: (path: string) => void;
  batch?: {paths:{path:string}[];deletions:(()=>Promise<void>)[]};
  reviews?: {prepare(): Promise<void>; fail(error: unknown): Promise<void>}[];
  syncPlan?: { downloads: Array<() => Promise<void>> };
  serviceConfig?: TransferTaskTransferOption['serviceConfig'];
  localBasePath?: string;
  agentUpload?: boolean;
  skipUpload?: (remotePath: string) => Promise<boolean>;
  beforeFileTransfer?: (context: FileTransferContext) => Promise<void>;
  afterFileTransfer?: (context: FileTransferContext) => Promise<void>;
  afterFileTransferError?: (
    context: FileTransferContext,
    error: unknown
  ) => Promise<void>;
}

interface InternalTransferOption
  extends FileHandleOption,
    TransferTaskTransferOption,
    TransferLifecycleOption {
  sourceSize?: number;
  listedTarget?: Pick<FileEntry,'mtime'|'size'>;
}

type ExternalTransferOption<T extends InternalTransferOption> = Pick<
  T,
  Exclude<
    keyof T,
    | 'mtime'
    | 'atime'
    | 'mode'
    | 'fallbackMode'
    | 'sourceSize'
    | 'listedTarget'
    | 'localDestination'
    | 'backupPriority'
    | 'ensureUploadParent'
    | 'onTransferSuccess'
    | 'onTransferError'
  >
>;

type TransferOption = ExternalTransferOption<InternalTransferOption>;
interface SyncOption extends TransferOption {
  // delete extraneous files from dest dirs
  delete?: boolean;

  // skip creating new files on dest
  skipCreate?: boolean;

  // skip updating files that exist on dest
  ignoreExisting?: boolean;

  // update the dest only if a newer version is on the src filesystem
  update?: boolean;

  // make newest file to be present in both locations.
  bothDiretions?: boolean;
}

let hasWarnedUnknownMtimeDuringSync = false;

interface BaseTransferHandleConfig {
  srcFsPath: string;
  targetFsPath: string;
  dirPerm?: number,
  filePerm?: number,
  srcFs: FileSystem;
  targetFs: FileSystem;
  transferDirection: TransferDirection;
  transferOption: TransferLifecycleOption;
}

interface TransferHandleConfig<T extends TransferLifecycleOption> extends BaseTransferHandleConfig {
  transferOption: T;
}

function getAltDirection(direction: TransferDirection) {
  return direction === TransferDirection.LOCAL_TO_REMOTE
    ? TransferDirection.REMOTE_TO_LOCAL
    : TransferDirection.LOCAL_TO_REMOTE;
}

function sourcePathKind(direction: TransferDirection): 'local' | 'remote' {
  return direction === TransferDirection.LOCAL_TO_REMOTE ? 'local' : 'remote';
}

function targetPathKind(direction: TransferDirection): 'local' | 'remote' {
  return direction === TransferDirection.LOCAL_TO_REMOTE ? 'remote' : 'local';
}

function sourceOperation<T>(
  direction: TransferDirection,
  operation: () => Promise<T>
): Promise<T> {
  return withPathFailure(sourcePathKind(direction), operation);
}

function targetOperation<T>(
  direction: TransferDirection,
  operation: () => Promise<T>
): Promise<T> {
  return withPathFailure(targetPathKind(direction), operation);
}

async function ensureTargetDirectory(config: BaseTransferHandleConfig, dir: string) {
  const connection = currentActivity()?.connection;
  const localPath = config.transferDirection === TransferDirection.REMOTE_TO_LOCAL ? dir
    : connection ? toLocalPath(dir, connection.remotePath, connection.basePath) : config.srcFsPath;
  const managed = config.transferOption.serviceConfig;
  const download = config.transferDirection === TransferDirection.REMOTE_TO_LOCAL;
  let newLocal: string | undefined;
  const check = () => {
    managed?.assertCurrent?.(localPath);
    if (!download) managed?.assertCurrent?.(config.srcFsPath);
  };
  check();
  if (managed?.assertCurrent) {
    if (download && config.transferOption.localBasePath) {
      const base = config.transferOption.localBasePath;
      if (!await requireSafeLocalPath(base, dir, { type: 'directory', allowMissingLeaf: true })) {
        newLocal = toRemotePath(dir,base,managed.remotePath);
      }
    } else if (!download) {
      if (await inspectPath(config.targetFs, dir, FileType.Directory, check, config.transferOption.reserveParent)) return;
      const allow = activeScope()?.canCreateParent;
      if (allow) {
        const paths = config.targetFs.pathResolver;
        let parent = dir;
        for (;;) {
          if (!allow(parent)) throw codeError('file_access_denied','Creating this folder requires permission.');
          const next = paths.dirname(parent);
          if (next === parent || await inspectPath(config.targetFs, next, FileType.Directory, check)) break;
          parent = next;
        }
      }
    }
  }
  return recordActivityAction('mkdir', localPath, download ? '' : dir, () => targetOperation(config.transferDirection, () =>
    download ? createDownloadDirectory(dir, () => {
      if (newLocal) return commitLocalChange(newLocal,check,() => config.targetFs.ensureDir(dir), {
        preflight:async () => {
          await requireSafeLocalPath(config.transferOption.localBasePath!,dir,{type:'directory',allowMissingLeaf:true});
        },
      });
      check();
      return config.targetFs.ensureDir(dir);
    })
      : withDirectoryStep(async shared => {
        if (shared && managed?.assertCurrent && await inspectPath(config.targetFs, dir, FileType.Directory, check)) return;
        await changeRemote(dir, check, () => config.targetFs.ensureDir(dir));
      })
  ));
}

function localPathForTransfer(
  direction: TransferDirection,
  srcFsPath: string,
  targetFsPath: string
): string {
  return direction === TransferDirection.LOCAL_TO_REMOTE ? srcFsPath : targetFsPath;
}

function accessesConflictState(config: BaseTransferHandleConfig): boolean {
  return isConflictStatePath(
    localPathForTransfer(config.transferDirection, config.srcFsPath, config.targetFsPath)
  );
}

function isFileModified(a: FileEntry, b: FileEntry): boolean {
  // compare time at seconds
  return Math.floor(a.mtime / 1000) !== Math.floor(b.mtime / 1000) || a.size !== b.size;
}

async function ensureAccurateFileEntry<T extends FileEntry>(entry: T, fs: FileSystem): Promise<T> {
  if (entry.type !== FileType.File) {
    return entry;
  }
  const accurateEntry = await fs.ensureAccurateMtime(entry);
  return {
    ...entry,
    ...accurateEntry,
  };
}

function toHash<T, R = T>(items: T[], key: string, transform?: (a: T) => R): { [key: string]: R } {
  return items.reduce((hash, item) => {
    const transformedItem = transform ? transform(item) : item;
    hash[transformedItem[key]] = transformedItem;
    return hash;
  }, Object.create(null));
}

function assertListedEntry(entry: FileEntry, parent: string, fs: FileSystem) {
  if (!entry.name || /[\\/\p{Cc}]/u.test(entry.name) || entry.name === '.' || entry.name === '..' ||
      entry.fspath !== fs.pathResolver.join(parent, entry.name)) {
    throw codeError('unsafe_path', 'The directory contains an ambiguous filename.');
  }
}

function ownsChild(config: BaseTransferHandleConfig, name: string) {
  const root = localPathForTransfer(config.transferDirection, config.srcFsPath, config.targetFsPath);
  return config.transferOption.serviceConfig?.ownsLocalPath?.(path.join(root,name)) !== false;
}

async function transferFolder(
  config: TransferHandleConfig<TransferOption>,
  collect: (t: TransferTask) => void
) {
  const { srcFsPath, targetFsPath, srcFs, targetFs, transferOption } = config;

  if (accessesConflictState(config)) {
    return;
  }
  if (transferOption.ignore && transferOption.ignore(srcFsPath)) {
    return;
  }

  await checkFolder(config);

  // Need this to make sure file can correct transfer
  await ensureTargetDirectory(config, targetFsPath);

  // If dirPerm is configured, we chmod the remote directory after creation.
  if(config.transferOption.dirPerm) {
    logger.info("chmod remote directory as configured by dirPerm, dirPerm is: ", config.transferOption.dirPerm)
    await targetOperation(config.transferDirection, () =>
      targetFs.chmod(
        targetFsPath,
        parseInt(String(config.transferOption.dirPerm), 8)
      )
    );
  }

  const fileEntries = await sourceOperation(config.transferDirection, () =>
    srcFs.list(srcFsPath)
  );
  await settleActivityChildren(
    fileEntries.map(async file => {
      if (transferOption.serviceConfig?.assertCurrent) assertListedEntry(file, srcFsPath, srcFs);
      if (!ownsChild(config,file.name)) return;
      if (transferOption.ignore?.(file.fspath)) return;
      const accurateFile = await sourceOperation(
        config.transferDirection,
        () => ensureAccurateFileEntry(file, srcFs)
      );
      return transferWithType(
        {
          ...config,
          transferOption: {
            ...config.transferOption,
            mtime: accurateFile.mtime,
            atime: accurateFile.atime,
            sourceSize: accurateFile.size,
          },
          srcFsPath: accurateFile.fspath,
          targetFsPath: targetFs.pathResolver.join(targetFsPath, accurateFile.name),
          ensureDirExist: false,
        },
        accurateFile.type,
        collect
      );
    })
  );

  logger.info('folder transfered.');
}

// A manual download starts with a local stat. Sync also has a listing:
// null means the path was absent, even inside a previously missing folder.
function localDestination(file: string, actual: Stats | undefined,
  listed?: InternalTransferOption['listedTarget'] | null): NonNullable<TransferTaskTransferOption['localDestination']> {
  const changed = () => codeError('conflict', 'The local destination changed. Review it before continuing.');
  if (listed === null ? actual : listed && (!actual || actual.size !== listed.size || actual.mtime.getTime() !== listed.mtime)) {
    throw changed();
  }
  const stamp = (s?: Stats) => s && [s.dev, s.ino, s.birthtimeMs, s.ctimeMs, s.mtimeMs, s.size].join(':');
  const version = stamp(actual);
  const key = localPathKey(file);
  return {
    createOnly: !actual,
    check(live) {
      if (version !== stamp(live)) throw changed();
      if (getOpenTextDocuments().some(doc => doc.isDirty && !doc.isClosed && doc.uri?.scheme === 'file' &&
          localPathKey(doc.uri.fsPath) === key)) {
        throw codeError('dirty_local_buffer', 'Save or revert the local document before replacing or deleting it.');
      }
    },
  };
}

async function transferFile(
  config: TransferHandleConfig<InternalTransferOption>,
  fileType: FileType,
  collect: (t: TransferTask) => void
) {
  if (accessesConflictState(config)) {
    return;
  }
  if (config.transferOption.ignore && config.transferOption.ignore(config.srcFsPath)) {
    return;
  }

  if (config.transferDirection === TransferDirection.LOCAL_TO_REMOTE &&
      await config.transferOption.skipUpload?.(config.targetFsPath)) return;
  config.transferOption.batch?.paths.push({
    path:config.transferDirection === TransferDirection.LOCAL_TO_REMOTE ? config.targetFsPath : config.srcFsPath,
  });
  const security = config.transferOption.serviceConfig;
  const localPath = localPathForTransfer(config.transferDirection, config.srcFsPath, config.targetFsPath);
  security?.assertCurrent?.(localPath);
  if (security?.assertCurrent && config.transferOption.localBasePath) {
    const upload = config.transferDirection === TransferDirection.LOCAL_TO_REMOTE;
    const root = config.transferOption.localBasePath;
    const actual = await requireSafeLocalPath(root, localPath, { type: 'file', allowMissingLeaf: !upload });
    const { syncPlan, listedTarget } = config.transferOption;
    if (!upload) {
      const planned = config.transferOption.localDestination ??
        localDestination(localPath,actual,syncPlan ? listedTarget ?? null : undefined);
      planned.check(actual);
      config.transferOption.localDestination = planned;
      if (syncPlan && actual && security.conflictCheck && config.transferOption.reviews) syncPlan.downloads.push(async () => {
        assertActivityNotCancelled();
        planned.check(await requireSafeLocalPath(root, localPath, {type:'file', allowMissingLeaf:true}));
        security.assertCurrent?.(localPath);
        planned.sha256 = await hashStream(await config.targetFs.get(localPath));
      });
    }
    if (upload && security.conflictCheck) await inspectPath(config.targetFs, config.targetFsPath, FileType.File,
      () => security.assertCurrent?.(localPath));
  }
  const lifecycleContext: FileTransferContext = {
    srcFsPath: config.srcFsPath,
    targetFsPath: config.targetFsPath,
    srcFs: config.srcFs,
    targetFs: config.targetFs,
    fileType,
    transferDirection: config.transferDirection,
    sourceMtime: config.transferOption.mtime || 0,
    sourceSize: config.transferOption.sourceSize || 0,
  };

  assertActivityNotCancelled();
  discoverActivityItem(config.transferDirection === TransferDirection.LOCAL_TO_REMOTE ? 'upload' : 'download',
    localPathForTransfer(config.transferDirection, config.srcFsPath, config.targetFsPath),
    config.transferDirection === TransferDirection.LOCAL_TO_REMOTE ? config.targetFsPath : config.srcFsPath);

  const {beforeFileTransfer,reviews,afterFileTransferError} = config.transferOption;
  const prepare = async () => {
    security?.assertCurrent?.(localPath);
    await beforeFileTransfer?.(lifecycleContext);
    // The sync listing is a decision about a specific file, including its
    // absence. Only an explicit review of newer bytes can replace that decision.
    if (config.transferDirection === TransferDirection.LOCAL_TO_REMOTE && config.transferOption.syncPlan &&
        !lifecycleContext.expectedRemoteSha256) {
      lifecycleContext.checkedRemote = config.transferOption.listedTarget ?? null;
    }
    enqueueTransfer(config,fileType,collect,lifecycleContext);
  };
  if (reviews && beforeFileTransfer && security?.conflictCheck &&
      config.transferDirection === TransferDirection.LOCAL_TO_REMOTE) {
    reviews.push({prepare, fail: async error => { await afterFileTransferError?.(lifecycleContext,error); }});
    return;
  }
  await prepare();
}

function enqueueTransfer(config: TransferHandleConfig<InternalTransferOption>, fileType: FileType,
  collect: (t: TransferTask) => void, lifecycleContext: FileTransferContext) {
  const transferOption = {
    ...config.transferOption,
    checkedRemote: lifecycleContext.checkedRemote,
    mtime: lifecycleContext.sourceMtime,
    sourceSize: lifecycleContext.sourceSize,
    expectedRemoteSha256: lifecycleContext.expectedRemoteSha256,
    expectedLocalSha256: lifecycleContext.expectedLocalSha256,
    backupPriority: lifecycleContext.conflictOverwrite ? 'conflict' as const : 'normal' as const,
    onTransferSuccess: config.transferOption.afterFileTransfer
      ? (sha256?: string) => {
        lifecycleContext.sha256 = sha256;
        return config.transferOption.afterFileTransfer!(lifecycleContext);
      }
      : undefined,
    onTransferError: config.transferOption.afterFileTransferError
      ? (error: unknown) => config.transferOption.afterFileTransferError!(lifecycleContext, error)
      : undefined,
  };

  collect(
    new TransferTask(
      {
        fsPath: config.srcFsPath,
        fileSystem: config.srcFs,
      },
      {
        fsPath: config.targetFsPath,
        fileSystem: config.targetFs,
      },
      {
        fileType,
        transferDirection: config.transferDirection,
        transferOption,
      }
    )
  );
}

async function transferWithType(
  config: TransferHandleConfig<InternalTransferOption> & {
    ensureDirExist: boolean;
  },
  fileType: FileType,
  collect: (t: TransferTask) => void
) {
  if (accessesConflictState(config)) {
    return;
  }
  if (config.transferOption.ignore?.(config.srcFsPath)) return;
  if (fileType === FileType.SymbolicLink && config.transferOption.serviceConfig?.assertCurrent) {
    throw codeError('unsafe_path', 'Symbolic links cannot be transferred.');
  }
  switch (fileType) {
    case FileType.Directory:
      await transferFolder(config, collect);
      break;
    case FileType.File:
    case FileType.SymbolicLink:
      if (config.ensureDirExist) {
        const { targetFs, targetFsPath, transferOption } = config;
        const parent = targetFs.pathResolver.dirname(targetFsPath);
        const prepareParent = () => ensureTargetDirectory(config,parent);
        // A managed direct upload already checks each ancestor just before
        // opening the file. Only a missing destination may need mkdir.
        if (fileType===FileType.File && config.transferDirection===TransferDirection.LOCAL_TO_REMOTE &&
            transferOption.serviceConfig?.assertCurrent && !transferOption.serviceConfig.conflictCheck &&
            !transferOption.dirPerm && !transferOption.useTempFile && !transferOption.backup?.enabled) {
          config.transferOption = {...transferOption,ensureUploadParent:prepareParent};
        } else await prepareParent();
        // If dirPerm is configured, we chmod the remote directory after creation.
        if(config.transferOption.dirPerm) {
          if (config.transferDirection === TransferDirection.LOCAL_TO_REMOTE) transferOption.reserveParent?.(parent);
          logger.info("Running chmod on remote directory with perm: ", config.transferOption.dirPerm)
          await targetOperation(config.transferDirection, () => withDirectoryStep(async () => {
            transferOption.serviceConfig?.assertCurrent?.(config.srcFsPath);
            await targetFs.chmod(
              targetFs.pathResolver.dirname(targetFsPath),
              parseInt(String(config.transferOption.dirPerm), 8)
            );
          }));
        }
      }
      if (config.transferDirection === TransferDirection.LOCAL_TO_REMOTE) {
        config.transferOption.serviceConfig?.assertCurrent?.(config.srcFsPath);
        const textDocuments = getOpenTextDocuments();
        const document = textDocuments.find(doc => doc.fileName && localPathKey(doc.fileName) === localPathKey(config.srcFsPath));
        if (document && !document.isClosed && document.isDirty) {
          if (config.transferOption.agentUpload || !await document.save()) {
            throw codeError('dirty_local_buffer', 'Save or revert the unsaved editor buffer before publishing this file.');
          }
          // Update mtime after file was saved
          const stat = await sourceOperation(config.transferDirection, () =>
            config.srcFs.lstat(config.srcFsPath)
          );
          config.transferOption.mtime = stat.mtime;
          config.transferOption.sourceSize = stat.size;
          logger.info('save before upload.');
        }
      }
      await transferFile(config, fileType, collect);
      break;
    default:
      logger.warn(`Unsupported file type (type = ${fileType}). File ${config.srcFsPath}`);
  }
}

async function removeFile(
  entry: FileEntry,
  fs: FileSystem,
  option: SyncOption,
  direction: TransferDirection,
  requireAbsent: () => Promise<void>
) {
  const {fspath:file,type:fileType} = entry;
  if (
    direction === TransferDirection.REMOTE_TO_LOCAL &&
    isConflictStatePathOrAncestor(file)
  ) {
    return;
  }
  if (option.ignore && option.ignore(file)) {
    return;
  }

  // Deletions target the receiving side, which is local when syncing
  // remote ➞ local. Label it so the log is not misleading.
  const side =
    direction === TransferDirection.LOCAL_TO_REMOTE ? 'remote' : 'local';

  const connection = currentActivity()?.connection;
  const security = option.serviceConfig;
  const remote = direction === TransferDirection.LOCAL_TO_REMOTE;
  const localPath = !remote ? file : security && option.localBasePath
    ? toLocalPath(file, security.remotePath, option.localBasePath)
    : connection ? toLocalPath(file, connection.remotePath, connection.basePath) : file;
  const remotePath = remote ? file : security && option.localBasePath
    ? toRemotePath(file,option.localBasePath,security.remotePath) : '';
  const batch: TransferLifecycleOption['batch'] = option.batch;
  const check = () => security?.assertCurrent?.(localPath);
  let local: TransferTaskTransferOption['localDestination'];
  let directory: Stats | undefined;
  const listed = remote && security?.assertCurrent ? await ensureAccurateFileEntry(entry,fs) : entry;
  const inspect = async () => {
    check();
    if (fileType !== FileType.File && fileType !== FileType.Directory) {
      throw codeError('unsafe_path', 'Only regular files and directories can be removed by sync.');
    }
    if (remote) {
      const live = await inspectPath(fs,file,fileType,check);
      if (!live || (fileType === FileType.File && (listed.size !== live.size || listed.mtime !== live.mtime))) {
        throw codeError('conflict','The server sync destination changed. Review it before deleting it.');
      }
    } else if (option.localBasePath) {
      const live = await requireSafeLocalPath(option.localBasePath,file,{type:fileType===FileType.Directory?'directory':'file'});
      if (fileType === FileType.File) {
        local ??= localDestination(file,live,entry);
        local.check(live);
      } else {
        // The planned child removals change directory timestamps.
        if (directory && (directory.dev !== live?.dev || directory.ino !== live.ino || directory.birthtimeMs !== live.birthtimeMs)) {
          throw codeError('conflict','The local sync folder was replaced. Review it before deleting it.');
        }
        directory = live;
      }
    }
  };
  batch?.paths.push({path:remotePath});
  if (security?.assertCurrent && (!remote || fileType === FileType.Directory)) await inspect();
  // Discover children before planning, then remove them before their parent.
  // Never recursively delete an excluded or newly appeared file.
  if (security?.assertCurrent && fileType === FileType.Directory) {
    await requireAbsent();
    for (const child of await fs.list(file)) {
      assertListedEntry(child, file, fs);
      await removeFile(child,fs,option,direction,requireAbsent);
    }
  }
  const execute = () => recordActivityAction('delete', localPath, remote ? file : '', async () => {
    if (security?.assertCurrent) {
      check();
      const preflight = async () => {
        await requireAbsent();
        await inspect();
      };
      const remove = () => fileType === FileType.Directory ? fs.rmdir(file, false) : fs.unlink(file);
      if (remote) {
        await changeRemote(file, check, remove, {preflight});
        await recordBackupChange(security, file).catch(() => logger.warn('Refresh the backup history after sync.'));
      } else {
        await commitLocalChange(remotePath,check,() => {
          suppressWatcherFor(file);
          return remove();
        }, {preflight});
      }
      return;
    }
    if (fileType === FileType.Directory) await targetOperation(direction, () => fileOperations.removeDir(file, fs, option));
    else if (fileType === FileType.File || fileType === FileType.SymbolicLink) {
      await targetOperation(direction, () => fileOperations.removeFile(file, fs, option));
    }
    logger.info(`${side} entry removed: ${file}`);
  });
  if (batch) batch.deletions.push(execute);
  else await execute();
}

async function checkFolder(config: BaseTransferHandleConfig) {
  const { serviceConfig, localBasePath } = config.transferOption;
  if (!serviceConfig?.assertCurrent || !localBasePath) return;
  const download = config.transferDirection === TransferDirection.REMOTE_TO_LOCAL;
  const file = download ? config.targetFsPath : config.srcFsPath;
  serviceConfig.assertCurrent(file);
  await requireSafeLocalPath(localBasePath, file, { type: 'directory', allowMissingLeaf: download });
  if (download) await inspectPath(config.srcFs, config.srcFsPath, FileType.Directory, () => serviceConfig.assertCurrent?.(file));
}

async function _sync(
  config: TransferHandleConfig<SyncOption>,
  collect: (t: TransferTask) => void,
  deleted: FileEntry[]
) {

  const { srcFsPath, targetFsPath, srcFs, targetFs, transferOption, transferDirection } = config;
  if (accessesConflictState(config)) {
    return;
  }
  if (transferOption.ignore && transferOption.ignore(srcFsPath)) {
    return;
  }

  await checkFolder(config);

  const altDirection = getAltDirection(transferDirection);
  const syncFiles = async (srcFileEntries: FileEntry[], desFileEntries: FileEntry[]) => {
    if (transferOption.serviceConfig?.assertCurrent) {
      for (const file of srcFileEntries) assertListedEntry(file, srcFsPath, srcFs);
      for (const file of desFileEntries) assertListedEntry(file, targetFsPath, targetFs);
      // Exclude the nested service on BOTH sides. Filtering just the source
      // would turn its unchanged counterpart into a sync-delete candidate.
      srcFileEntries = srcFileEntries.filter(entry => ownsChild(config,entry.name));
      desFileEntries = desFileEntries.filter(entry => ownsChild(config,entry.name));
    }
    const srcFileTable = toHash(srcFileEntries, 'id', fileEntry => ({
      ...fileEntry,
      id: fileEntry.name,
    }));

    const desFileTable = toHash(desFileEntries, 'id', fileEntry => ({
      ...fileEntry,
      id: fileEntry.name,
    }));

    const file2trans: [string, string, TransferDirection, InternalTransferOption][] = [];
    const dir2trans: [string, string, TransferDirection][] = [];
    const dir2sync: [string, string][] = [];

    const fileMissed: FileEntry[] = [];
    const dirMissed: FileEntry[] = [];

    for (const id of Object.keys(srcFileTable)) {
      let srcFile = srcFileTable[id];
      let desFile = desFileTable[id];
      delete desFileTable[id];

      // files exist on both side
      if (desFile) {
        if (transferOption.serviceConfig?.assertCurrent &&
          (srcFile.type !== desFile.type || srcFile.type === FileType.SymbolicLink || srcFile.type === FileType.Unknown)) {
          throw codeError('unsafe_path', 'Sync cannot replace a different entry type or follow links.');
        }
        if (transferOption.ignoreExisting) {
          continue;
        }

        [srcFile, desFile] = await Promise.all([
          sourceOperation(transferDirection, () =>
            ensureAccurateFileEntry(srcFile, srcFs)
          ),
          targetOperation(transferDirection, () =>
            ensureAccurateFileEntry(desFile, targetFs)
          ),
        ]);

        let from: FileEntry = srcFile;
        let to: FileEntry = desFile;
        let direction: TransferDirection = transferDirection;
        switch (from.type) {
          case FileType.Directory:
            dir2sync.push([from.fspath, to.fspath]);
            break;
          case FileType.File:
          case FileType.SymbolicLink:
            if (transferOption.bothDiretions) {
              // from new to old
              if (desFile.mtime > srcFile.mtime) {
                from = desFile;
                to = srcFile;
                direction = altDirection;
              }
            }

            if (transferOption.update) {
              const hasAccurateTimes = from.mtime > 0 && to.mtime > 0;
              if (hasAccurateTimes && from.mtime <= to.mtime) {
                continue;
              }
              if (!hasAccurateTimes) {
                if (!hasWarnedUnknownMtimeDuringSync) {
                  hasWarnedUnknownMtimeDuringSync = true;
                  logger.warn(
                    'Exact modification time is unavailable during sync; update comparison falls back to file size.'
                  );
                }
                if (from.size === to.size) {
                  continue;
                }
              }
            }

            // only transfer changed files
            if (isFileModified(from, to)) {
              file2trans.push([
                from.fspath,
                to.fspath,
                direction,
                {
                  ...transferOption,
                  listedTarget: {size:to.size,mtime:to.mtime},
                  mode: to.mode, // prefer target mode
                  mtime: from.mtime,
                  atime: from.atime,
                  sourceSize: from.size,
                },
              ]);
            }
            break;
          default:
          // do not process
        }
        continue;
      }

      // files exist only on src
      if (transferOption.skipCreate) {
        continue;
      }

      srcFile = await sourceOperation(transferDirection, () =>
        ensureAccurateFileEntry(srcFile, srcFs)
      );

      const fspath = targetFs.pathResolver.join(targetFsPath, srcFile.name);
      switch (srcFile.type) {
        case FileType.Directory:
          dir2trans.push([srcFile.fspath, fspath, transferDirection]);
          break;
        case FileType.File:
        case FileType.SymbolicLink:
          file2trans.push([
            srcFile.fspath,
            fspath,
            transferDirection,
            {
              ...transferOption,
              fallbackMode: srcFile.mode,
              mtime: srcFile.mtime,
              atime: srcFile.atime,
              sourceSize: srcFile.size,
            },
          ]);
          break;
        default:
        // do not process
      }
    }

    // files exist only on target
    if (transferOption.bothDiretions) {
      if (transferOption.skipCreate !== true) {
        Object.keys(desFileTable).forEach(id => {
          const file = desFileTable[id];
          const fspath = srcFs.pathResolver.join(srcFsPath, file.name);
          switch (file.type) {
            case FileType.Directory:
              dir2trans.push([file.fspath, fspath, altDirection]);
              break;
            case FileType.File:
            case FileType.SymbolicLink:
              file2trans.push([
                file.fspath,
                fspath,
                altDirection,
                {
                  ...transferOption,
                  fallbackMode: file.mode,
                  mtime: file.mtime,
                  atime: file.atime,
                  sourceSize: file.size,
                },
              ]);
              break;
            default:
            // do not process
          }
        });
      }
    } else if (transferOption.delete) {
      Object.keys(desFileTable).forEach(id => {
        const file = desFileTable[id];
        if (isConflictStatePathOrAncestor(file.fspath)) {
          return;
        }
        deleted.push(file);
        switch (file.type) {
          case FileType.Directory:
            dirMissed.push(file);
            break;
          case FileType.File:
          case FileType.SymbolicLink:
            fileMissed.push(file);
            break;
          default:
          // do not process
        }
      });
    }

    // A server can omit an existing name (including a directory) from LIST.
    // Confirm absence again for the same source before deleting a counterpart.
    const requireAbsent = (target: string) => async () => {
      const source = srcFs.pathResolver.join(srcFsPath,targetFs.pathResolver.basename(target));
      transferOption.serviceConfig?.assertCurrent?.(localPathForTransfer(transferDirection,source,target));
      const absent = srcFs instanceof FTPFileSystem ? await srcFs.confirmsMissing(source)
        : !await statOrMissing(srcFs,source);
      if (!absent) throw codeError('source_changed','Sync could not confirm the source is missing. Refresh the folder before deleting files.');
    };
    await settleActivityChildren(
      fileMissed.map(file =>
        removeFile(file, targetFs, transferOption, transferDirection, requireAbsent(file.fspath))
      )
    );
    await settleActivityChildren(
      dirMissed.map(file =>
        removeFile(file, targetFs, transferOption, transferDirection, requireAbsent(file.fspath))
      )
    );

    const transFilePromise = file2trans.map(([src, target, direction, option]) => {
      const isReversed = direction === altDirection;
      return transferFile(
        {
          ...config,
          srcFs: isReversed ? config.targetFs : config.srcFs,
          targetFs: isReversed ? config.srcFs : config.targetFs,
          transferDirection: direction,
          transferOption: option,
          srcFsPath: src,
          targetFsPath: target,
        },
        FileType.File,
        collect
      );
    });

    const transDirPromise = dir2trans.map(([src, target, direction]) => {
      const isReversed = direction === altDirection;
      return transferFolder(
        {
          ...config,
          srcFs: isReversed ? config.targetFs : config.srcFs,
          targetFs: isReversed ? config.srcFs : config.targetFs,
          transferDirection: direction,
          srcFsPath: src,
          targetFsPath: target,
        },
        collect
      );
    });

    const syncPromise = dir2sync.map(([src, target]) =>
      _sync(
        {
          ...config,
          srcFsPath: src,
          targetFsPath: target,
        },
        collect,
        deleted
      )
    );

    return settleActivityChildren([...transFilePromise, ...transDirPromise, ...syncPromise]).then(flatten);
  };

  // create dir here so we don't have to ensure it for children files.
  await ensureTargetDirectory(config, targetFsPath);

  const files = await Promise.all([
    sourceOperation(transferDirection, () => srcFs.list(srcFsPath)),
    targetOperation(transferDirection, () => targetFs.list(targetFsPath)),
  ]);
  await syncFiles(
    files[0].filter(entry => !isConflictStatePath(entry.fspath)),
    files[1].filter(entry => !isConflictStatePath(entry.fspath))
  );
}

export { TransferOption, SyncOption, TransferDirection };

export async function transfer(
  config: TransferHandleConfig<TransferOption>,
  collect: (t: TransferTask) => void,
  downloadTarget?: Stats | null
) {
  if (accessesConflictState(config)) {
    return;
  }
  const stat = await sourceOperation(config.transferDirection, () =>
    config.srcFs.lstat(config.srcFsPath)
  );
  if (config.transferOption.selectedType !== undefined && config.transferOption.selectedType !== stat.type) {
    throw codeError('source_changed','The selected entry changed type. Open the list again.');
  }
  const transferOption = {
    ...config.transferOption,
    localDestination: config.transferDirection === TransferDirection.REMOTE_TO_LOCAL &&
      stat.type === FileType.File && downloadTarget !== undefined
      ? localDestination(config.targetFsPath,downloadTarget ?? undefined) : undefined,
    fallbackMode: stat.mode,
    mtime: stat.mtime,
    atime: stat.atime,
    sourceSize: stat.size,
    filePerm: config?.filePerm,
    dirPerm: config?.dirPerm
  };
  await transferWithType({ ...config, transferOption, ensureDirExist: true }, stat.type, collect);
}

export async function sync(
  config: TransferHandleConfig<SyncOption>,
  collect: (t: TransferTask) => void
): Promise<FileEntry[]> {
  const deleted: FileEntry[] = [];
  const options = config.transferOption;
  const syncPlan: NonNullable<SyncOption['syncPlan']> = {downloads:[]};
  try {
    await _sync({...config, transferOption:{...options, syncPlan}}, collect, deleted);
    // collectAndRun releases the directory claim for upload reviews. Hash
    // only selected existing downloads, one at a time, before that gap.
    if (options.reviews?.length) for (const capture of syncPlan.downloads) await capture();
  } finally { syncPlan.downloads.length = 0; }
  return deleted;
}
