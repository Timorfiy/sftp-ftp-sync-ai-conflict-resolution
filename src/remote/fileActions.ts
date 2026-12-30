import * as vscode from 'vscode';
import { posix } from 'path';
import type { Project } from '../access/project';
import { activeScope, requireTrust, validRelative } from '../access/guards';
import { ask, checkChoice, endpoint } from '../access/choices';
import { codeError } from '../access/storage';
import { currentTrace } from '../access/trace';
import type { RemoteDocuments } from './documents';
import { remoteFiles } from './files';

type Documents = Pick<RemoteDocuments,'assertClean'|'changed'>;

export function removeRemoteFile(project:Project, documents:Documents, file:string) {
  return changeFile(project,documents,file,'delete');
}

export async function renameRemoteFile(project:Project, documents:Documents, file:string) {
  requireTrust();
  const check = checkChoice(project);
  const name = await ask(project.label,'New path relative to the Remote root',file,value=>validRelative(value));
  check();
  if (name !== file) return changeFile(project,documents,file,'rename',name);
}

async function changeFile(p:Project, documents:Documents, from:string, action:'delete'|'rename', to?:string) {
  requireTrust();
  if (activeScope()?.ai || !p.isRemote || !p.filesConnected || !validRelative(from) || (to && !validRelative(to))) {
    throw codeError('session_required','Choose a file in a connected Remote project.');
  }
  const config = p.config;
  const check = checkChoice(p);
  const guard = () => {
    check();
    documents.assertClean(p,from);
    if (to) documents.assertClean(p,to);
  };
  return p.run(config,action === 'delete' ? 'removeRemote' : 'rename',from,async()=>{
    guard();
    const files = remoteFiles(p,{check:guard,signal:p.signal,owner:'user'});
    const prior = await files.stat(from,true);
    if (!prior?.revision || prior.type !== 'file') throw codeError('not_found','Select an existing regular Remote file.');
    const {enabled,versions,onDelete,location}=config.backup;
    const removal = enabled && versions && onDelete ? 'Verified ' + location + ' backup required' : 'No delete backup. Cannot undo.';
    const label = to ? 'Move File' : 'Delete File';
    const source = posix.join(config.remotePath,from);
    const destination = to && posix.join(config.remotePath,to);
    const decision = await vscode.window.showWarningMessage(p.label + (to ? ' · Move this server file?' : ' · Delete this server file?'),{
      modal:true,detail:[endpoint(p), source, 'SHA-256 ' + prior.sha256,
        destination ? 'Move to ' + destination + '\nMissing folders may be created. Occupied names are protected.' : removal].join('\n'),
    }, label);
    if (decision !== label) return;
    guard();
    await currentTrace()?.plan([{path:source,destination}]);
    if (to) await files.move(from,to,prior.revision);
    else {
      const result = await files.remove(from,prior.revision);
      if (result.status !== 'deleted') throw codeError('stale_revision','The source disappeared before deletion. Refresh Remote Explorer.');
    }
    try {
      await documents.changed(p,from,null);
      if (to) await documents.changed(p,to);
      p.refresh();
    } catch {
      const trace = currentTrace();
      if (trace) trace.entry.warning='refresh_required';
    }
    if (vscode.workspace.getConfiguration('sftp.notifications').get('showSuccess',true)) {
      void vscode.window.showInformationMessage(p.label + (to ? ' · Moved ' : ' · Deleted ') + from);
    }
  });
}
