import * as vscode from 'vscode';
import { posix } from 'path';
import type { Project } from '../access/project';
import { activeScope, requireTrust, validRelative } from '../access/guards';
import { ask, checkChoice, confirm, Dismissed, endpoint } from '../access/choices';
import { codeError } from '../access/storage';
import { currentTrace, type Entry } from '../access/trace';
import { redactText } from '../security/redaction';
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

async function reviewSource(p:Project, documents:Documents, check:()=>void, from:string, to?:string) {
  const guard = () => {
    check();
    documents.assertClean(p,from);
    if (to) documents.assertClean(p,to);
  };
  guard();
  const files = remoteFiles(p,{check:guard,signal:p.signal,owner:'user'});
  const prior = await files.stat(from,true);
  if (!prior?.revision || prior.type !== 'file') throw codeError('not_found','Select an existing regular Remote file.');
  return {guard,files,revision:prior.revision,sha256:prior.sha256};
}

async function refreshDocuments(p:Project, documents:Documents, check:()=>void, from:string, to?:string) {
  for (const file of to ? [from,to] : [from]) {
    try {
      check();
      await documents.changed(p,file,file===from?null:undefined);
    } catch {
      const trace = currentTrace();
      if (trace) trace.entry.warning ??= 'refresh_required';
    }
  }
}

function moveResult(label:string, total:number, entry?:Entry, problem?:string) {
  const warning = entry?.warning;
  const issue = problem || warning;
  if (!issue && !vscode.workspace.getConfiguration('sftp.notifications').get('showSuccess',true)) return;
  // Any parent directories recorded separately are not part of the selection.
  const items = entry?.items.filter(item=>item.destination) || [];
  const moved = items.filter(item=>item.state==='confirmed').length;
  const parts = [moved + ' of ' + total + (total===1?' move confirmed':' moves confirmed')];
  for (const state of ['refused','unknown','not_sent'] as const) {
    const count = items.filter(item=>item.state===state).length;
    if (count) parts.push(count + ' ' + state.replace('_',' '));
  }
  const hint = warning==='activity_write_failed' ? 'Check local Activity storage before closing the editor.'
    : warning ? 'Check Activity and refresh Remote Explorer.' : '';
  const message = redactText([label + ' · ' + parts.join(', ') + '.',problem,hint].filter(Boolean).join(' '));
  const actions = entry ? ['View Activity'] : [];
  const notice = issue ? vscode.window.showWarningMessage(message,...actions) : vscode.window.showInformationMessage(message,...actions);
  void Promise.resolve(notice).then(choice=>{
    if (choice==='View Activity') return vscode.commands.executeCommand('sftpSyncAI.activity.open');
  }).catch(()=>undefined);
}

function moveErrorCode(error:unknown) {
  const code = (error as {code?:unknown})?.code;
  return typeof code==='string' && /^[a-z][a-z0-9_]{2,60}$/.test(code) ? code : 'move_failed';
}

export async function moveRemoteFiles(p:Project, documents:Documents, sources:readonly string[], dir:string) {
  requireTrust();
  if (activeScope()?.ai || !p.isRemote || !p.filesConnected || !validRelative(dir,true) || sources.some(file=>!validRelative(file))) {
    throw codeError('session_required','Choose files in a connected Remote project.');
  }
  const paths = sources.map(from=>({from,to:posix.join(dir,posix.basename(from))})).filter(row=>row.from!==row.to);
  if (!paths.length) return;
  const config = p.config, label = p.label;
  const check = checkChoice(p);
  let current = '', entry:Entry|undefined;
  try {
    await p.run(config,'move',dir,async()=>{
      if (new Set(paths.map(row=>row.to)).size !== paths.length) {
        throw codeError('duplicate','Select only one file for each destination name.');
      }
      const prepared:Awaited<ReturnType<typeof reviewSource>>[] = [];
      for (const {from,to} of paths) {
        current = from;
        const source = await reviewSource(p,documents,check,from,to);
        if (await source.files.stat(to)) throw codeError('target_exists','The destination already exists. Choose a free name.');
        prepared.push(source);
      }
      current = '';
      for (const source of prepared) source.guard();
      await confirm(label + ' · Move ' + paths.length + (paths.length===1?' file?':' files?'),'Move',
        redactText([endpoint(p),config.remotePath,...paths.map(({from,to})=>from+' → '+to)].join('\n')));
      check();
      const trace = currentTrace();
      if (!trace) throw codeError('state_unavailable','Activity is unavailable. Reopen Remote Explorer.');
      // A restart must also show the unattempted tail and both names of each move.
      try {
        await trace.plan(paths.map(({from,to})=>({
          path:posix.join(config.remotePath,from),destination:posix.join(config.remotePath,to),
        })));
      } catch {
        check();
        throw codeError('state_unavailable','Check space and permissions for Activity before moving files.');
      }
      entry = trace.entry;
      for (const [index,{from,to}] of paths.entries()) {
        const {guard,files,revision} = prepared[index];
        current = from;
        try {
          guard();
          const result = await files.move(from,to,revision);
          if (result.status==='alreadyMoved') await trace.mark(posix.join(config.remotePath,from),'confirmed',result.sha256);
        } catch (error) {
          const code = moveErrorCode(error);
          entry.error = code;
          if (entry.items[index]?.state==='not_sent' && !['state_unavailable','session_revoked','cancelled'].includes(code)) {
            await trace.mark(posix.join(config.remotePath,from),'refused');
          }
          throw error;
        }
        await refreshDocuments(p,documents,check,from,to);
      }
    });
  } catch (error) {
    if (error instanceof Dismissed) return;
    const code = moveErrorCode(error);
    const reason = code==='dirty_remote_buffer' ? 'Review Unpublished Changes before moving this file.'
      : code==='move_failed' || !error.message ? 'Check the selected files and connection.' : error.message;
    return moveResult(label,paths.length,entry,(current ? current + ' · ' : '') + reason);
  }
  moveResult(label,paths.length,entry);
}

async function changeFile(p:Project, documents:Documents, from:string, action:'delete'|'rename', to?:string) {
  requireTrust();
  if (activeScope()?.ai || !p.isRemote || !p.filesConnected || !validRelative(from) || (to && !validRelative(to))) {
    throw codeError('session_required','Choose a file in a connected Remote project.');
  }
  const config = p.config;
  const check = checkChoice(p);
  return p.run(config,action === 'delete' ? 'removeRemote' : 'rename',from,async()=>{
    const {guard,files,revision,sha256} = await reviewSource(p,documents,check,from,to);
    const {enabled,versions,onDelete,location}=config.backup;
    const removal = enabled && versions && onDelete ? 'Verified ' + location + ' backup required' : 'No delete backup. Cannot undo.';
    const label = to ? 'Move File' : 'Delete File';
    const source = posix.join(config.remotePath,from);
    const destination = to && posix.join(config.remotePath,to);
    const decision = await vscode.window.showWarningMessage(p.label + (to ? ' · Move this server file?' : ' · Delete this server file?'),{
      modal:true,detail:[endpoint(p), source, 'SHA-256 ' + sha256,
        destination ? 'Move to ' + destination + '\nMissing folders may be created. Occupied names are protected.' : removal].join('\n'),
    }, label);
    if (decision !== label) return;
    guard();
    await currentTrace()?.plan([{path:source,destination}]);
    if (to) await files.move(from,to,revision);
    else {
      const result = await files.remove(from,revision);
      if (result.status !== 'deleted') throw codeError('stale_revision','The source disappeared before deletion. Refresh Remote Explorer.');
    }
    await refreshDocuments(p,documents,check,from,to);
    try { p.refresh(); } catch {
      const trace = currentTrace();
      if (trace) trace.entry.warning='refresh_required';
    }
    if (vscode.workspace.getConfiguration('sftp.notifications').get('showSuccess',true)) {
      void vscode.window.showInformationMessage(p.label + (to ? ' · Moved ' : ' · Deleted ') + from);
    }
  });
}
