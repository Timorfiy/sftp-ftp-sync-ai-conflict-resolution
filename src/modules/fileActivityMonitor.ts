import * as vscode from 'vscode';
import logger from '../logger';
import { realpathSync, type Stats } from 'fs';
import * as path from 'path';
import app from '../app';
import StatusBarItem from '../ui/statusBarItem';
import {
  onDidOpenTextDocument,
  onDidRenameFiles,
  onDidSaveTextDocument,
  onWillRenameFiles,
  onWillSaveTextDocument,
  showConfirmMessage,
} from '../host';
import { readConfigsFromFile } from './config';
import {
  createFileService,
  getFileService,
  findAllFileService,
  disposeFileService,
  migrateLoadedServiceCredentials,
} from './serviceManager';
import { reportError, isValidFile, isConfigFile, isInWorkspace } from '../helper';
import { downloadFile, handleCtxFromUri, renameRemote, upload, uploadFile } from '../fileHandlers';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import {
  SAVE_SUPPRESSION_TTL,
  releaseWatcherSuppression,
  suppressWatcherFor,
} from './watcherSuppression';
import { isConflictPathActive } from '../fileHandlers/transfer/conflictBridge';
import { withActivityOrigin } from './activity';

let reload: ((workspace: string) => Promise<void>) | undefined;
export function setConfigurationReload(handler?: (workspace: string) => Promise<void>) {
  reload = handler;
}
let workspaceWatcher: vscode.Disposable;
let willRenameWatcher: vscode.Disposable;
let didRenameWatcher: vscode.Disposable;
let willSaveWatcher: vscode.Disposable;

export async function handleConfigSave(uri: vscode.Uri) {
  const workspaceFolder = vscode.workspace.getWorkspaceFolder(uri);
  if (!workspaceFolder) {
    return;
  }

  const workspacePath = workspaceFolder.uri.fsPath;
  if (reload) return reload(workspacePath);

  try {
    const configs = await readConfigsFromFile(uri.fsPath);

    // Replace services only after the updated configuration parsed
    // successfully, then migrate against the complete cross-workspace set.
    findAllFileService(service => service.workspace === workspacePath)
      .forEach(disposeFileService);
    configs.forEach(config => createFileService(config, workspacePath));
    try {
      await migrateLoadedServiceCredentials();
    } catch (error) {
      reportError(error, 'migrate saved credentials after config reload');
    }
  } catch (error) {
    reportError(error);
  } finally {
    app.remoteExplorer.refresh();
  }
}

async function handleFileSave(uri: vscode.Uri) {
  if (isConflictPathActive(uri.fsPath)) {
    logger.trace(`[file-save] skipped (active conflict) ${uri.fsPath}`);
    return;
  }
  const fileService = getFileService(uri);
  if (!fileService) {
    return;
  }

  const config = fileService.getConfig();
  if (config.uploadOnSave) {
    if (fileService.access && !fileService.access.canAutomate()) return;
    const fspath = realpathSync.native(uri.fsPath);
    if (fileService.access && getFileService(vscode.Uri.file(fspath)) !== fileService) return;
    uri = vscode.Uri.file(fspath);
    logger.info(`[file-save] ${fspath}`);
    try {
      await withActivityOrigin('save', () => uploadFile(uri));
    } catch (error) {
      logger.error(error, `download ${fspath}`);
      app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
    }
  }
}

/**
 * Claim a path just before VS Code writes it, so the watcher's change event for
 * that write is dropped and `uploadOnSave` stays the only thing that uploads.
 *
 * Runs on `onWillSaveTextDocument`, which fires before the bytes hit disk, so
 * the claim is always in place before the watcher can see anything. Writes made
 * outside the editor never reach this event, so those keep uploading through
 * the watcher as normal.
 */
function suppressWatcherForSave(doc: vscode.TextDocument) {
  const uri = doc.uri;
  if (isConflictPathActive(uri.fsPath)) {
    return;
  }
  if (!isValidFile(uri) || !isInWorkspace(uri.fsPath) || isConfigFile(uri)) {
    return;
  }

  const fileService = getFileService(uri);
  if (!fileService) {
    return;
  }

  let config;
  try {
    config = fileService.getConfig();
  } catch (error) {
    // A profile that fails validation must not get in the way of saving.
    return;
  }

  // Only when the save itself will upload. Suppressing while `uploadOnSave` is
  // off would leave nothing to upload the file and silently break Ctrl+S.
  if (!config.uploadOnSave) {
    return;
  }

  // Nothing to suppress if the watcher isn't uploading in the first place.
  if (!config.watcher || !config.watcher.autoUpload) {
    return;
  }

  if (config.ignore && config.ignore(uri.fsPath)) {
    return;
  }

  logger.trace(`[file-will-save] claiming ${uri.fsPath} for uploadOnSave`);
  suppressWatcherFor(uri.fsPath, SAVE_SUPPRESSION_TTL);

  // handleFileSave uploads the resolved real path, and the watcher may report
  // either spelling for a symlinked file.
  try {
    const realPath = realpathSync.native(uri.fsPath);
    if (realPath !== uri.fsPath) {
      suppressWatcherFor(realPath, SAVE_SUPPRESSION_TTL);
    }
  } catch (error) {
    // Not on disk yet; the plain path is all there is to claim.
  }
}

async function downloadOnOpen(uri: vscode.Uri) {
  const fileService = getFileService(uri);
  if (!fileService) {
    return;
  }

  const config = fileService.getConfig();
  if (config.downloadOnOpen) {
    if (fileService.access && !fileService.access.canAutomate()) return;
    const epoch = fileService.id;
    let downloadTarget: Stats | null | undefined;
    if (config.downloadOnOpen === 'confirm') {
      downloadTarget = await requireSafeLocalPath(fileService.baseDir,uri.fsPath,{type:'file',allowMissingLeaf:true}) ?? null;
      const isConfirm = await showConfirmMessage('Do you want SFTP to download this file?');
      if (!isConfirm) return;
    }

    const fspath = uri.fsPath;
    if (fileService.access && (!fileService.access.canAutomate() || fileService.id !== epoch ||
      getFileService(uri) !== fileService)) return;
    logger.info(`[file-open] ${fspath}`);
    try {
      const destination = downloadTarget === undefined ? uri : {...handleCtxFromUri(uri),downloadTarget};
      await withActivityOrigin('open', () => downloadFile(destination));
    } catch (error) {
      logger.error(error, `download ${fspath}`);
      app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
    }
  }
}

function autoRenameEnabled(fileService: ReturnType<typeof getFileService>) {
  if (!fileService) {
    return false;
  }

  if (fileService.access && !fileService.access.canAutomate()) return false;
  const { watcher } = fileService.getConfig();
  return Boolean(watcher && watcher.autoRename);
}

/**
 * Runs before the files move on disk, so the watcher can never observe the
 * rename as a delete + create before we have claimed those paths.
 */
function suppressWatcherForRename(e: vscode.FileWillRenameEvent) {
  for (const { oldUri, newUri } of e.files) {
    if (!isValidFile(oldUri) || !autoRenameEnabled(getFileService(oldUri))) {
      continue;
    }

    suppressWatcherFor(oldUri.fsPath);
    suppressWatcherFor(newUri.fsPath);
  }
}

async function handleFileRename(e: vscode.FileRenameEvent) {
  const files = e.files.map(pair => {
    const service = getFileService(pair.oldUri);
    return { ...pair, service, generation: service?.id };
  });
  for (const { oldUri, newUri, service, generation } of files) {
    if (!isValidFile(oldUri) || !isInWorkspace(oldUri.fsPath)) {
      continue;
    }

    const fileService = getFileService(oldUri);
    if (service !== fileService || generation !== fileService?.id || !autoRenameEnabled(fileService)) {
      continue;
    }

    const config = fileService.getConfig();

    // Moving between two different configs isn't a server-side rename, so hand
    // it back to the normal upload/delete path.
    if (getFileService(newUri) !== fileService) {
      logger.info(`[file-rename] skipped (crosses config boundary) ${oldUri.fsPath}`);
      releaseWatcherSuppression(oldUri.fsPath);
      releaseWatcherSuppression(newUri.fsPath);
      continue;
    }

    if (config.ignore && (config.ignore(oldUri.fsPath) || config.ignore(newUri.fsPath))) {
      releaseWatcherSuppression(oldUri.fsPath);
      releaseWatcherSuppression(newUri.fsPath);
      continue;
    }

    // The suppression was sized for the watcher's debounce, not for however
    // long the server takes. Extend it so late events still get dropped.
    suppressWatcherFor(oldUri.fsPath);
    suppressWatcherFor(newUri.fsPath);

    logger.info(`[file-rename] ${oldUri.fsPath} ➞ ${newUri.fsPath}`);
    try {
      await withActivityOrigin('watcher', () => renameRemote(oldUri, { newLocalPath: newUri.fsPath }));
    } catch (error) {
      logger.error(error, `rename ${oldUri.fsPath}`);

      // Only a positively verified missing source and free target can become a new upload.
      suppressWatcherFor(oldUri.fsPath);
      suppressWatcherFor(newUri.fsPath);
      if (error?.code === 'SOURCE_NOT_FOUND_TARGET_FREE' && config.watcher?.autoUpload && config.watcher.files &&
        path.matchesGlob(path.relative(fileService.baseDir, newUri.fsPath), config.watcher.files) &&
        (!fileService.access || (fileService.access.canAutomate() && generation === fileService.id))) {
        // Keep the rename claim until the watcher's late CREATE has passed.
        // This is the single authorized fallback, never an overwrite.
        try {
          await withActivityOrigin('watcher', () => upload(newUri, { createOnly: true }));
        } catch (uploadError) {
          logger.error(uploadError, `upload ${newUri.fsPath}`);
          app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
        }
      } else {
        app.sftpBarItem.updateStatus(StatusBarItem.Status.error);
      }
    }
  }
}

function watchWorkspace({
  onDidSaveFile,
  onDidSaveSftpConfig,
}: {
  onDidSaveFile: (uri: vscode.Uri) => void;
  onDidSaveSftpConfig: (uri: vscode.Uri) => void;
}) {
  if (workspaceWatcher) {
    workspaceWatcher.dispose();
  }

  workspaceWatcher = onDidSaveTextDocument((doc: vscode.TextDocument) => {
    const uri = doc.uri;
    if (!isValidFile(uri) || !isInWorkspace(uri.fsPath)) {
      return;
    }

    // remove staled cache
    if (app.fsCache.has(uri.fsPath)) {
      app.fsCache.delete(uri.fsPath);
    }

    if (isConfigFile(uri)) {
      onDidSaveSftpConfig(uri);
      return;
    }

    onDidSaveFile(uri);
  });
}

function init() {
  onDidOpenTextDocument((doc: vscode.TextDocument) => {
    if (!isValidFile(doc.uri) || !isInWorkspace(doc.uri.fsPath)) {
      return;
    }

    void downloadOnOpen(doc.uri).catch(error => reportError(error));
  });

  watchWorkspace({
    onDidSaveFile: uri => { void handleFileSave(uri).catch(error => reportError(error)); },
    onDidSaveSftpConfig: handleConfigSave,
  });

  willSaveWatcher = onWillSaveTextDocument(e => suppressWatcherForSave(e.document));

  willRenameWatcher = onWillRenameFiles(suppressWatcherForRename);
  didRenameWatcher = onDidRenameFiles(e => {
    // VS Code doesn't await this event, so nothing else will catch a rejection.
    handleFileRename(e).catch(error => reportError(error));
  });
}

function destory() {
  if (workspaceWatcher) {
    workspaceWatcher.dispose();
  }

  if (willSaveWatcher) {
    willSaveWatcher.dispose();
  }

  if (willRenameWatcher) {
    willRenameWatcher.dispose();
  }

  if (didRenameWatcher) {
    didRenameWatcher.dispose();
  }
}

export default {
  init,
  destory,
};
