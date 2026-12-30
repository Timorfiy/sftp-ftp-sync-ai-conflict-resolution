import * as path from 'path';
import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { endpoint } from '../access/choices';
import { redactOutput } from '../security/redaction';
import type { LocalSelection } from './localTransfer';

export interface TransferRow {
  target: string;
  local?: LocalSelection;
  sourceHash?: string;
  existing?: {revision:string; sha256:string; size:number};
  replacement?: 'create' | 'safe' | 'direct';
  backupRequired?: boolean;
  status: 'pending' | 'created' | 'updated' | 'unchanged' | 'downloaded' | 'skipped' |
    'cancelled' | 'failed' | 'unknown' | 'not sent';
  code?: string;
  message?: string;
}

const safe = (value:string) => redactOutput(value.replace(/[\p{Cc}\p{Cf}]/gu,' '),false).replace(/\$\(/g,'\\$(');

function details(row: TransferRow): vscode.QuickPickItem {
  const match = row.existing;
  const source = row.local ? path.basename(row.local.localPath) : '';
  return {
    label:safe(row.target), description:row.status === 'pending' ? match ? 'Replace' : 'New' : row.status,
    detail:safe(row.message || (match ? source + ' · ' + match.size + ' existing bytes · SHA-256 ' + match.sha256 :
      source + ' · ' + (row.local?.size ?? 0) + ' bytes')),
  };
}

export async function reviewUpload(
  project: Project, directory: string, rows: TransferRow[], replace: boolean, token: vscode.CancellationToken
): Promise<'all' | 'new' | undefined> {
  const ready = rows.filter(row => row.status === 'pending');
  const matches = ready.filter(row => row.existing);
  const added = ready.length - matches.length;
  const direct = matches.filter(row => row.replacement === 'direct').length;
  const notProtected = matches.filter(row => !row.backupRequired).length;
  const destination = path.posix.join(project.config.remotePath,directory);
  const title = safe(project.label + ' · ' + added + ' new · ' + matches.length +
    (matches.length === 1 ? ' replacement' : ' replacements') +
    (ready.length < rows.length ? ' · ' + (rows.length-ready.length) + ' excluded or unchanged' : ''));
  const detail = [
    matches.length ? (notProtected ? notProtected + ' without backup or recovery' : 'Verified backups required') : '',
    direct ? (direct === 1 ? '1 direct write' : direct + ' direct writes') + ' may leave a partial file if interrupted' : '',
  ].filter(Boolean).join(' · ');
  const choices: Array<vscode.QuickPickItem & {value:'all'|'new'|'review'|'cancel'}> = [
    {label:'Cancel', description:'Keep server files unchanged', value:'cancel'},
  ];
  if (rows.length > 1 || matches.length) {
    choices.push({label:matches.length ? 'Review Matches' : 'Review Files',value:'review',
      description:'Check names, prior versions and exclusions'});
  }
  if (matches.length && !replace) choices.push({label:'Skip Existing', description:'Send ' + added + (added === 1 ? ' new file' : ' new files'),value:'new'});
  const specific = replace && matches[0] ? safe(path.basename(matches[0].local!.localPath) + ' → ' + matches[0].target) : '';
  choices.push({
    label:matches.length ? 'Replace Existing' : 'Upload Files', value:'all',
    description:specific || (ready.length === 1 ? safe(ready[0].target) : ready.length + ' files'),
    detail:[detail, replace ? 'SHA-256 ' + matches[0].existing!.sha256 : ''].filter(Boolean).join(' · '),
  });
  const placeHolder = safe(endpoint(project) + ' · ' + destination);
  while (!token.isCancellationRequested) {
    const picked = await vscode.window.showQuickPick(choices,{title,placeHolder,ignoreFocusOut:true},token);
    if (!picked || picked.value === 'cancel') return;
    if (picked.value !== 'review') return picked.value;
    const back = await vscode.window.showQuickPick([
      {label:'Back to Transfer Options', row:undefined}, ...rows.map(row=>({...details(row),row})),
    ],{title, placeHolder,matchOnDescription:true,ignoreFocusOut:true},token);
    if (!back) return;
    if (back.row && !token.isCancellationRequested) {
      const row = back.row;
      await vscode.window.showInformationMessage(safe(row.target), {modal:true,detail:[
        row.local ? safe(path.basename(row.local.localPath)) + ' · ' + row.local.size + ' bytes' : '',
        row.sourceHash ? 'Local SHA-256\n' + row.sourceHash : '',
        row.existing ? 'Server SHA-256\n' + row.existing.sha256 : '',
        row.message && safe(row.message),
      ].filter(Boolean).join('\n')}, 'Back');
    }
  }
}

export async function reviewDownload(
  project:Project, target:string, local:string, localHash:string, remoteHash:string, token:vscode.CancellationToken
) {
  const picked = await vscode.window.showQuickPick([
    {label:'Cancel', replace:false},
    {label:'Replace Local File', replace:true, description:safe(local),
      detail:'Local SHA-256 ' + localHash + ' · Server SHA-256 ' + remoteHash},
  ],{
    title:safe(project.label + ' · Download ' + target),
    placeHolder:'Replacing the local file does not create a server backup.', ignoreFocusOut:true,
  },token);
  return picked?.replace === true;
}

export function showResult(project:Project, label:string, rows:TransferRow[], download=false, warning?:string) {
  const count = (status:TransferRow['status']) => rows.filter(row => row.status === status).length;
  const success = count('created') + count('updated') + count('downloaded');
  const issue = !!warning || rows.some(row=>row.code || row.status === 'unknown' || row.status === 'not sent');
  const cancelled = count('cancelled') > 0;
  if (!issue && !cancelled && !vscode.workspace.getConfiguration('sftp.notifications').get('showSuccess',true)) return;
  const parts = [success + ' ' + (download ? 'downloaded' : 'uploaded')];
  for (const status of ['unchanged','skipped','cancelled','not sent','failed','unknown'] as const) {
    const n=count(status);
    if (n) parts.push(n + ' ' + status);
  }
  const problem = rows.find(row=>row.status === 'unknown') || rows.find(row=>row.message);
  const notice = !warning ? '' : warning === 'activity_write_failed'
    ? ' Activity could not be updated. Check local storage before closing the editor.'
    : ' Review backup and staging cleanup in Activity. Do not repeat confirmed transfers.';
  const message = safe(label + ' · ' + parts.join(', ') + '.' + (problem?.message ? ' ' + problem.message : '') + notice);
  // Keep only display-safe rows while a non-blocking notification is visible.
  const items = rows.map(details);
  const settings = rows.some(row=>row.code === 'safe_commit_unsupported');
  const toast = issue ? vscode.window.showWarningMessage(message,'View Results',...(settings ? ['Review Save Options'] : [])) :
    vscode.window.showInformationMessage(message,'View Results');
  void Promise.resolve(toast).then(async choice => {
    if (choice === 'View Results') await vscode.window.showQuickPick(items,{title:message,matchOnDescription:true});
    else if (choice === 'Review Save Options' && project.active && project.label === label) {
      await vscode.commands.executeCommand('sftpSyncAI.projectSettings',project.connectionId);
    }
  }).catch(() => undefined);
}
