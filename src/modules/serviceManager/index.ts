import { Uri } from 'vscode';
import * as path from 'path';
import app from '../../app';
import logger from '../../logger';
import { UResource, FileService, TransferTask } from '../../core';
import { validateConfig } from '../config';
import watcherService from '../fileWatcher';
import { activeScope } from '../../access/guards';
import {
  CredentialMigrationCandidate,
  credentialEndpointId,
  migrateLegacyCredentials,
} from '../secrets';
import Trie from './trie';
import { localPathKey, registerLocalPathRoot } from '../../helper/localPaths';

const WIN_DRIVE_REGEX = /^([a-zA-Z]):/;
const isWindows = process.platform === 'win32';

const serviceManager = new Trie<Set<FileService>>(
  {},
  {
    delimiter: path.sep,
  }
);

function normalizePathForTrie(pathname) {
  return localPathKey(pathname);
}

const services = new Set<FileService>();
const byRoot = new Map<string, Set<FileService>>();
const invalid = new Map<string, Set<string>>();
export function setInvalidContexts(workspace: string, contexts: string[]) {
  const key = localPathKey(workspace);
  if (!contexts.length) invalid.delete(key);
  else invalid.set(key, new Set(contexts.map(context => localPathKey(getBasePath(context, workspace)))));
}

const servicePathPolicies = new WeakMap<FileService, () => void>();

export function getBasePath(context: string, workspace: string) {
  let dirpath;
  if (context) {
    if (path.isAbsolute(context)) {
      dirpath = context;
      if (isWindows) {
        const contextBeginWithDrive = context.match(WIN_DRIVE_REGEX);
        // if a windows user omit drive, we complete it with a drive letter same with the workspace one
        if (!contextBeginWithDrive) {
          const workspaceDrive = workspace.match(WIN_DRIVE_REGEX);
          if (workspaceDrive) {
            const drive = workspaceDrive[1];
            dirpath = path.join(`${drive}:`, context);
          }
        }
      }
    } else {
      // Don't use path.resolve bacause it may change the root dir of workspace!
      // Example: On window path.resove('\\a\\b\\c') will result to '<drive>:\\a\\b\\c'
      // We know workspace must be a absolute path and context is a relative path to workspace,
      // so path.join will suit our requirements.
      dirpath = path.join(workspace, context);
    }
  } else {
    dirpath = workspace;
  }

  // Preserve the actual spelling for filesystem I/O; folding is for trie keys.
  const normalized = path.normalize(dirpath);
  return isWindows ? normalized.replace(/^([A-Z]):/, (_match, drive) => `${drive.toLowerCase()}:`) : normalized;
}

export function createFileService(config: any, workspace: string, attach?: (service: FileService) => void) {
  const releasePathPolicy = registerLocalPathRoot(workspace);

  const normalizedBasePath = getBasePath(config.context, workspace);
  const releaseBasePathPolicy = registerLocalPathRoot(normalizedBasePath);
  const service = new FileService(normalizedBasePath, workspace, config);
  servicePathPolicies.set(service, () => { releaseBasePathPolicy(); releasePathPolicy(); });

  service.name = config.name;
  service.setConfigValidator(validateConfig);
  try {
    attach?.(service);
    services.add(service);
    if (!service.access?.isRemote) {
      const key = normalizePathForTrie(normalizedBasePath);
      const entries = byRoot.get(key) || new Set<FileService>();
      entries.add(service);
      byRoot.set(key, entries);
      serviceManager.add(key, entries);
      service.ownsLocalPath = file => localService(file,service) === service;
      if (entries.size === 1) service.setWatcherService(watcherService);
      else watcherService.dispose(normalizedBasePath);
    }
  } catch (error) {
    services.delete(service);
    const key = normalizePathForTrie(normalizedBasePath);
    const entries = byRoot.get(key);
    if (entries?.delete(service) && !entries.size) {
      serviceManager.remove(key);
      byRoot.delete(key);
    }
    servicePathPolicies.get(service)?.();
    service.access?.dispose();
    throw error;
  }
  service.afterTransfer((error, task) => {
    if (error) logger.error(error, `when ${task.transferType} ${task.localFsPath}`);
    else logger.info(`${task.isCancelled() ? 'cancel transfer' : task.transferType} ${task.localFsPath}`);
  });

  return service;
}

export function getFileService(uri: Uri): FileService {
  if (UResource.isRemote(uri)) return app.remoteExplorer.findRoot(uri)?.explorerContext.fileService as FileService;
  return localService(uri.fsPath,activeScope()?.service) as FileService;
}

function localService(file: string, explicit?: FileService): FileService | undefined {
  const key = normalizePathForTrie(file);
  const entries = serviceManager.findPrefix(key);
  const fileService = entries?.size === 1 ? entries.values().next().value :
    explicit && entries?.has(explicit) ? explicit : undefined;
  if (!fileService) return;
  const length = localPathKey(fileService.baseDir).length;
  for (const roots of invalid.values()) {
    for (const root of roots) {
      if (root.length >= length && (key === root || key.startsWith(root + path.sep))) return;
    }
  }
  return fileService;
}

export function disposeFileService(fileService: FileService) {
  services.delete(fileService);
  const key = normalizePathForTrie(fileService.baseDir);
  const entries = byRoot.get(key);
  const had = entries?.delete(fileService);
  fileService.dispose();
  if (had && entries) {
    if (!entries.size) {
      serviceManager.remove(key);
      byRoot.delete(key);
    } else if (entries.size === 1) {
      entries.values().next().value?.setWatcherService(watcherService);
    }
  }
  servicePathPolicies.get(fileService)?.();
  servicePathPolicies.delete(fileService);
}

export function findAllFileService(predictor: (x: FileService) => boolean): FileService[] {
  if (serviceManager === undefined) {
    return [];
  }

  return getAllFileService().filter(predictor);
}

export function getAllFileService(): FileService[] {
  if (serviceManager === undefined) {
    return [];
  }

  return [...services];
}

export function getCredentialMigrationCandidates(): CredentialMigrationCandidate[] {
  const candidates = new Map<string, CredentialMigrationCandidate>();
  for (const service of getAllFileService()) {
    if (service.access?.isRemote) continue;
    for (const candidate of service.getCredentialMigrationCandidates()) {
      candidates.set(
        `${credentialEndpointId(candidate.endpoint)}\u0000${candidate.legacyHost}`,
        candidate
      );
    }
  }
  return [...candidates.values()];
}

export async function migrateLoadedServiceCredentials(): Promise<void> {
  await migrateLegacyCredentials(getCredentialMigrationCandidates());
}

export function getRunningTransformTasks(): TransferTask[] {
  return getAllFileService().reduce<TransferTask[]>((acc, fileService) => {
    return acc.concat(fileService.getPendingTransferTasks());
  }, []);
}
