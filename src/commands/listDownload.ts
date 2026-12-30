import { Uri } from 'vscode';
import { posix } from 'path';
import { codeError } from '../access/storage';
import { FileService, FileType, ServiceConfig } from '../core';
import { downloadFile, downloadFolder } from '../fileHandlers';
import { boundFileContext } from '../fileHandlers/createFileHandler';
import { listFiles, toLocalPath, toRemotePath } from '../helper';
import { showTextDocument } from '../host';
import { getAllFileService } from '../modules/serviceManager';

function selectedPath(service:FileService,config:ServiceConfig,remote:string) {
  const local = toLocalPath(remote,config.remotePath,service.baseDir);
  if (/[\\\p{Cc}]/u.test(remote) || posix.normalize(remote)!==posix.normalize(toRemotePath(local,service.baseDir,config.remotePath))) {
    throw codeError('unsafe_path','The selected name cannot be represented in this Local folder.');
  }
  config.assertCurrent?.(local);
  return local;
}

export function listSource(service:FileService,config:ServiceConfig) {
  return async (folder:string) => {
    selectedPath(service,config,folder);
    return service.getRemoteFileSystem(config);
  };
}

// Keep the service and generation that produced the picker row. Resolving a
// local URI again after a profile change could silently address another site.
export async function downloadSelected(fileService:FileService, config:ServiceConfig,
  selected:{fsPath:string;type:FileType}, includeIgnored=false) {
  const uri = Uri.file(selectedPath(fileService,config,selected.fsPath));
  const ctx = boundFileContext(uri,fileService,config);
  const options = {selectedType:selected.type,...(includeIgnored ? {ignore:null} : {})};
  if (selected.type===FileType.Directory) return downloadFolder(ctx,options);
  await downloadFile(ctx,options);
  config.assertCurrent?.(uri.fsPath);
  try { await showTextDocument(uri); }
  catch { /* The download is complete even if the editor cannot display it. */ }
}

export async function listAndDownload(includeIgnored:boolean) {
  const roots = getAllFileService().filter(s=>!s.access?.isRemote)
    .map(fileService=>({fileService,config:fileService.getConfig()}));
  const selected = await listFiles(roots.map(({fileService,config},index)=>({
    index, name:config.name || config.remotePath, description:config.host,
    fsPath:config.remotePath, type:FileType.Directory,
    filter:includeIgnored || !config.ignore ? undefined : (item:{fsPath:string})=>!config.ignore!(item.fsPath),
    getFs:listSource(fileService,config),
  })));
  if (!selected) return;
  const {fileService,config}=roots[selected.index];
  await downloadSelected(fileService,config,selected,includeIgnored);
}
