import { Uri } from 'vscode';
import { posix } from 'path';
import { codeError } from '../access/storage';
import { FileService, FileType, ServiceConfig } from '../core';
import { LocalRoot } from '../access/choices';
import { downloadFile, downloadFolder } from '../fileHandlers';
import { boundFileContext } from '../fileHandlers/createFileHandler';
import { listFiles, toLocalPath, toRemotePath } from '../helper';
import { showTextDocument } from '../host';
import { localRoots } from './shared';

function selectedPath(service:FileService,config:ServiceConfig,remote:string) {
  const local = toLocalPath(remote,config.remotePath,service.baseDir);
  if (/[\\\p{Cc}]/u.test(remote) || posix.normalize(remote)!==posix.normalize(toRemotePath(local,service.baseDir,config.remotePath))) {
    throw codeError('unsafe_path','The selected name cannot be represented in this Local folder.');
  }
  config.assertCurrent?.(local);
  return local;
}

export function listSource(root:LocalRoot,config:ServiceConfig) {
  return async (folder:string) => {
    root.check();
    selectedPath(root.service,config,folder);
    return root.service.getRemoteFileSystem(config);
  };
}

// Keep the service and generation that produced the picker row. Resolving a
// local URI again after a profile change could silently address another site.
export async function downloadSelected(root:LocalRoot, config:ServiceConfig,
  selected:{fsPath:string;type:FileType}, includeIgnored=false) {
  root.check();
  const fileService = root.service;
  const uri = Uri.file(selectedPath(fileService,config,selected.fsPath));
  const ctx = boundFileContext(uri,fileService,config);
  const options = {selectedType:selected.type,...(includeIgnored ? {ignore:null} : {})};
  if (selected.type===FileType.Directory) return downloadFolder(ctx,options);
  await downloadFile(ctx,options);
  try {
    root.check();
    config.assertCurrent?.(uri.fsPath);
    await showTextDocument(uri);
  }
  catch { /* The download is complete even if the editor cannot display it. */ }
}

export async function listAndDownload(includeIgnored:boolean) {
  const roots = localRoots().map(root=>({root,config:root.service.getConfig()}));
  if (!roots.length) return;
  const selected = await listFiles(roots.map(({root,config},index)=>{
    const {label,description,detail}=root.describe(config);
    return {
      index, name:label, description, detail, fsPath:config.remotePath, type:FileType.Directory,
      filter:includeIgnored || !config.ignore ? undefined : (item:{fsPath:string})=>!config.ignore!(item.fsPath),
      getFs:listSource(root,config),
    };
  }),{openSingleRoot:true});
  if (!selected) return;
  const {root,config}=roots[selected.index];
  await downloadSelected(root,config,selected,includeIgnored);
}
