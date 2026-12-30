import { Uri } from 'vscode';
import type { Stats } from 'fs';
import app from '../app';
import { UResource, FileService, ServiceConfig } from '../core';
import logger from '../logger';
import { getFileService } from '../modules/serviceManager';
import { COMMAND_SYNC_REMOTE_TO_LOCAL } from '../constants';
import { isConflictStatePath } from './transfer/conflictStateIsolation';
import { ActivityConnection, withActivityOperation, recordActivityAction } from '../modules/activity';
import { toRemotePath } from '../helper/paths';
import { localPathKey } from '../helper/localPaths';
import * as path from 'path';
import { reservePaths } from '../access/locks';
import { LocalRoot } from '../access/choices';
import { codeError } from '../access/storage';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { localPathContains } from '../helper/localPaths';

const REMOTE_TO_LOCAL_COMMAND_URI = `file:///\${command:${COMMAND_SYNC_REMOTE_TO_LOCAL}}`;

interface FileHandlerConfig {
  _?: boolean;
}

export interface FileHandlerContext {
  target: UResource;
  fileService: FileService;
  config: ServiceConfig;
  connectionLabel: string;
  profile?: string | null;
  // Capture before the hook, sign-in or retry. Null means known absent.
  downloadTarget?: Stats | null;
  reserveParent?: (path: string) => void;
  onUploadConflict?: (conflictId: string, revision: number) => Promise<void>;
}

export function activityConnection(ctx: FileHandlerContext): ActivityConnection {
  const { config, fileService, profile, connectionLabel } = ctx;
  return {
    connectionId: fileService.access?.connectionId,
    key: JSON.stringify([fileService.access?.connectionId, localPathKey(fileService.workspace), localPathKey(fileService.baseDir),
      config.protocol, config.host, config.port, config.username, config.remotePath, connectionLabel]),
    label: profile || fileService.name || path.basename(fileService.workspace),
    description: connectionLabel, workspace: fileService.workspace,
    basePath: fileService.baseDir, remotePath: config.remotePath, protocol: config.protocol,
  };
}

export function reserveRemotePaths(ctx: FileHandlerContext, paths: string[], _exclusive: boolean) {
  return reservePaths(ctx.config, paths);
}

type FileHandlerContextMethod<R = void> = (this: FileHandlerContext) => R;
type FileHandlerContextMethodArg1<A, R = void> = (this: FileHandlerContext, a: A) => R;

interface FileHandlerOption<T> {
  name: string;
  handle: FileHandlerContextMethodArg1<T, Promise<any>>;
  beforeHandle?: FileHandlerContextMethodArg1<T, Promise<boolean>>;
  afterHandle?: FileHandlerContextMethod;
  config?: FileHandlerConfig;
  transformOption?: FileHandlerContextMethod<T>;
}

function resolveTarget(uri: Uri | LocalRoot) {
  if (uri instanceof LocalRoot) {
    uri.check();
    return {uri:Uri.file(uri.service.baseDir),fileService:uri.service};
  }
  if (uri.scheme && uri.scheme !== 'file' && !UResource.isRemote(uri)) {
    throw codeError('wrong_connection','Choose a file in a Local project or its Remote Explorer tree.');
  }
  const fileService = getFileService(uri);
  if (!fileService) {
    if (uri.toString(true) === REMOTE_TO_LOCAL_COMMAND_URI) {
      throw '';
    } else {
      throw new Error(`Config Not Found. (${uri.toString(true)})`);
    }
  }
  return {uri,fileService};
}

export function handleCtxFromUri(target: Uri | LocalRoot): FileHandlerContext {
  const {uri,fileService} = resolveTarget(target);
  return boundFileContext(uri, fileService, fileService.getConfig());
}

export function boundFileContext(uri: Uri, fileService: FileService, config: ServiceConfig,
  profile = fileService.profile): FileHandlerContext {
  const target = UResource.from(uri, {
    localBasePath: fileService.baseDir,
    remoteBasePath: config.remotePath,
    remoteId: fileService.id,
    remote: {
      host: config.host,
      port: config.port,
    },
  });

  return {
    fileService,
    config,
    target,
    connectionLabel: fileService.getConnectionLabel(profile),
    profile,
  };
}

export function allHandleCtxFromUri(target: Uri | LocalRoot): Array<FileHandlerContext> {
  const {uri,fileService} = resolveTarget(target);
  return fileService.getAvailableProfiles().map(profile =>
    boundFileContext(uri, fileService, fileService.getConfig(profile), profile));
}

export default function createFileHandler<T>(
  handlerOption: FileHandlerOption<T>
): (ctx: FileHandlerContext | Uri, option?: Partial<T>) => Promise<void> {
  async function fileHandle(ctx: Uri | FileHandlerContext, option?: T) {
    const handleCtx = ctx instanceof Uri ? handleCtxFromUri(ctx) : { ...ctx };
    const { target, fileService, config } = handleCtx;
    const fileSession = fileService?.id;
    if (fileService?.access) {
      if (fileService.access.isRemote) throw new Error('Use Remote file commands for this connection.');
      config.assertCurrent?.(target.localFsPath);
      if (!localPathContains(fileService.baseDir, target.localFsPath)) throw new Error('File is outside the selected service.');
      const current = await requireSafeLocalPath(fileService.baseDir, target.localFsPath, { allowMissingLeaf: true });
      if (handlerOption.name.startsWith('download') && handleCtx.downloadTarget === undefined) {
        handleCtx.downloadTarget = current ?? null;
      }
      config.assertCurrent?.(target.localFsPath);
    }
    if (isConflictStatePath(target.localFsPath)) {
      logger.warn(`Blocked transfer access to private conflict state: ${target.localFsPath}`);
      return;
    }

    const invokeOption = handlerOption.transformOption
      ? handlerOption.transformOption.call(handleCtx)
      : {};
    if (option) {
      Object.assign(invokeOption, option);
    }

    if (invokeOption.ignore && invokeOption.ignore(target.localFsPath)) {
      return;
    }

    if (
      handlerOption.beforeHandle &&
      !(await handlerOption.beforeHandle.call(handleCtx, invokeOption))
    ) {
      return;
    }

    logger.trace(`handle ${handlerOption.name} for`, target.localFsPath);

    const tracked = /^(upload|download|sync|removeRemote|rename|create)/.test(handlerOption.name);
    const execute = async () => {
      const action = handlerOption.name === 'removeRemote' ? 'delete' : handlerOption.name === 'rename' ? 'rename'
        : handlerOption.name.startsWith('create') ? 'mkdir' : undefined;
      if (action) {
        await recordActivityAction(action, target.localFsPath, target.remoteFsPath,
          () => handlerOption.handle.call(handleCtx, invokeOption));
      } else {
        await handlerOption.handle.call(handleCtx, invokeOption);
      }
    };
    const dispatch = async () => {
      if (!tracked) {
        app.sftpBarItem.startSpinner();
        try { await execute(); } finally { app.sftpBarItem.stopSpinner(); }
        return;
      }
      const run = () => withActivityOperation(handlerOption.name, activityConnection(handleCtx), execute);
      // These handlers own a scheduler and reserve the path after sign-in
      // and the pre-hook decision, then release it before the post-hook.
      if (/^(upload|download|sync)/.test(handlerOption.name)) return run();
      const paths = [target.remoteFsPath];
      if (handlerOption.name === 'rename') {
        const { newLocalPath, newRemotePath } = invokeOption;
        if (newRemotePath) paths.push(newRemotePath);
        else if (newLocalPath) paths.push(toRemotePath(newLocalPath, handleCtx.fileService.baseDir, handleCtx.config.remotePath));
      }
      const release = reserveRemotePaths(handleCtx, paths, false);
      if (handlerOption.name === 'rename') handleCtx.reserveParent = release.include;
      try { await run(); }
      finally { release(); }
    };
    if (fileService?.access) {
      if (fileSession !== fileService.id) {
        throw codeError('session_revoked','The file connection changed. Select the destination again.');
      }
      config.assertCurrent?.(target.localFsPath);
      await fileService.access.run(config, handlerOption.name, target.remoteFsPath, dispatch);
    } else await dispatch();
    if (handlerOption.afterHandle) {
      handlerOption.afterHandle.call(handleCtx);
    }
  }

  return fileHandle;
}
