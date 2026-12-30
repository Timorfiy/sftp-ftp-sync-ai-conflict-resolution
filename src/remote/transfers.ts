import * as path from 'path';
import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { activeScope, protectedPath, validRelative } from '../access/guards';
import { Trace, withTrace } from '../access/trace';
import { codeError } from '../access/storage';
import { localPathKey } from '../helper/localPaths';
import type { RemoteDocuments } from './documents';
import { remoteFiles, RemoteFiles, WriteOptions } from './files';
import { inspectLocal } from './localTransfer';
import { textEncoding } from './text';
import { reviewDownload, reviewUpload, showResult, TransferRow } from './transferReview';

const downloads = new Set<string>();
const reasons: Record<string,string> = {
  duplicate:'Choose one source for each destination name.',
  local_unavailable:'Select a regular local file without links.',
  local_changed:'The local file changed after selection. Review it again.',
  protected_path:'Choose a file outside protected or excluded paths.',
  dirty_local_buffer:'Save or revert the local document first.',
  dirty_remote_buffer:'Resolve the unpublished Remote changes first.',
  stale_revision:'The server version changed. Compare the current file.',
  target_exists:'A file appeared at the destination. Review it before replacing it.',
  target_missing:'The selected server file is missing. Refresh Remote Explorer.',
  path_busy:'Another transfer is using this file. Check Activity.',
  replacement_changed:'The available save method changed. Review the current options.',
  target_changed:'The local file changed during download. Review the destination again.',
  unsafe_path:'Select a regular file outside protected or excluded paths.',
  parent_missing:'The destination folder is missing. Refresh Remote Explorer.',
  private_stage_required:'Confirm a private staging directory and check its permissions.',
  safe_commit_unknown:'The server could not confirm safe replacement. Check staging and server support.',
  attributes_unsupported:'The server cannot preserve the required file attributes.',
  storage_full:'Free space in the selected storage before trying again.',
  permission_denied:'Check access to the selected file and its parent folder.',
  verification_failed:'The bytes could not be verified. Compare the current versions.',
  safe_commit_unsupported:'Safe replacement is unavailable. Review the staging directory and save options.',
  backup_unavailable:'The required backup could not be verified. Check storage and permissions.',
  outcome_unknown:'The server did not confirm the change. Verify the current version before retrying.',
};

interface Batch {
  check(): void;
  signal: AbortSignal;
  token: vscode.CancellationToken;
  progress(bytes: number): void;
  item(phase: string, index: number, total: number): void;
}

function failRow(row:TransferRow, error:unknown) {
  const code = (error as {code?:string})?.code || '';
  row.code = Object.prototype.hasOwnProperty.call(reasons,code) ? code : 'transfer_failed';
  row.status = row.code === 'outcome_unknown' ? 'unknown' : 'failed';
  row.message = reasons[row.code] || 'Check the file, available space, permissions and connection.';
}

function checkTarget(relative:string, directory = false) {
  if (!validRelative(relative,directory) || protectedPath(relative)) {
    throw codeError('protected_path',reasons.protected_path);
  }
}

/** A file picker or a drop grants no agent access to the selected local path. */
function manualGuard(project:Project) {
  if (!project.isRemote || activeScope()?.ai) {
    throw codeError('manual_required','Choose this action in the Remote Explorer.');
  }
  const guard = project.guard();
  const target = project.targetId;
  const environment = project.environment;
  return () => {
    guard();
    if (project.targetId !== target || project.environment !== environment || !project.filesConnected) {
      throw codeError('session_required','Connect the selected Remote project and review the destination.');
    }
  };
}

async function progress(
  project: Project, action: string, guard: () => void, work: (batch:Batch) => Promise<void>
) {
  const lifetime = project.signal;
  await project.run(project.config,'manualTransfer','.',async () => {
    await vscode.window.withProgress({
      location:vscode.ProgressLocation.Notification, title:project.label + ' · ' + action, cancellable:true,
    },async (report,token) => {
      const stop = new AbortController();
      const picker = new vscode.CancellationTokenSource();
      const abort = () => { stop.abort(); picker.cancel(); };
      const cancel = token.onCancellationRequested(abort);
      lifetime.addEventListener('abort',abort,{once:true});
      if (lifetime.aborted || token.isCancellationRequested) abort();
      let bytes = 0, last = 0, phase = '';
      const batch: Batch = {
        signal:stop.signal, token:picker.token,
        check() {
          if (stop.signal.aborted) throw codeError('cancelled','Transfer stopped.');
          guard();
        },
        item(label,index,total) {
          phase = label + ' ' + (index+1) + ' of ' + total;
          report.report({message:phase});
        },
        progress(delta) {
          bytes += delta;
          if (Date.now() - last < 100) return;
          last = Date.now();
          report.report({message:phase + ' · ' + (bytes/1048576).toFixed(1) + ' MiB processed'});
        },
      };
      try { batch.check(); await work(batch); }
      finally {
        lifetime.removeEventListener('abort',abort);
        cancel.dispose();
        picker.dispose();
      }
    });
  });
}

function writeOptions(row:TransferRow): WriteOptions {
  return row.existing ? {mode:'replace',expectedRevision:row.existing.revision,expectedReplacement:row.replacement}
    : {mode:'create',expectedReplacement:row.replacement};
}

function initialState(row:TransferRow) {
  if (row.status === 'failed') return 'refused';
  if (row.status === 'skipped' || row.status === 'unchanged') return row.status;
  return 'not_sent';
}

/** Persist the whole accepted list before dispatch so a crash leaves unsent rows identifiable. */
async function commit(
  project: Project, action: string, rows: TransferRow[], batch: Batch, send: (row:TransferRow) => Promise<void>
) {
  const root = project.config.remotePath;
  const paths = rows.map((row,i) => row.status === 'failed' ? 'Selection ' + (i+1) : path.posix.join(root,row.target));
  const trace = new Trace(project.journal,project.traceTarget(),'User',action,batch.check,{},paths);
  trace.entry.items.forEach((item,index) => { item.state = initialState(rows[index]); });
  try { await trace.start(); }
  catch { batch.check(); throw codeError('state_unavailable','Check space and permissions for Activity before transferring files.'); }
  let stopped = false;
  await withTrace(trace,async () => {
    for (const [index,row] of rows.entries()) {
      if (row.status !== 'pending') continue;
      if (stopped || batch.signal.aborted) {
        row.status = batch.signal.aborted ? 'cancelled' : 'not sent';
        continue;
      }
      const item = trace.entry.items[index];
      try {
        batch.check();
        batch.item(action,index,rows.length);
        await send(row);
        const state = (row.status as TransferRow['status']) === 'unchanged' ? 'unchanged' : 'confirmed';
        if (item.state !== state) await trace.mark(paths[index],state,row.sourceHash);
      } catch (error) {
        if (item.state === 'confirmed') {
          row.status = row.existing ? 'updated' : 'created';
          row.message = 'The transfer was confirmed. Refresh the document to check the latest version.';
          row.code = 'refresh_required';
        } else if (item.state === 'sending' || (error as any)?.code === 'outcome_unknown') {
          failRow(row,codeError('outcome_unknown',reasons.outcome_unknown));
          await trace.mark(paths[index],'unknown');
          stopped = true;
        } else if (batch.signal.aborted) {
          row.status = 'cancelled';
        } else {
          failRow(row,error);
          await trace.mark(paths[index],'refused');
        }
      }
    }
  });
  const failed = rows.some(row=>row.status === 'failed');
  const sent = trace.entry.items.some(item=>item.state === 'confirmed');
  const cancelled = rows.filter(row=>row.status==='cancelled').length;
  if (cancelled) trace.entry.cancelledItems = cancelled;
  await trace.finish(stopped ? 'unknown' : cancelled ? 'cancelled' :
    failed ? sent ? 'partial' : 'failed' : 'completed');
  return trace.entry.warning;
}

export class RemoteTransfers {
  constructor(private readonly documents: RemoteDocuments) {}

  async upload(project:Project,directory:string,sources?:readonly vscode.Uri[]) {
    checkTarget(directory,true);
    await this.publish(project,directory,undefined,sources);
  }

  async replace(project:Project,target:string) {
    checkTarget(target);
    await this.publish(project,path.posix.dirname(target),target);
  }

  private async publish(project:Project,directory:string,target?:string,sources?:readonly vscode.Uri[]) {
    const guard = manualGuard(project);
    guard();
    const label = project.label;
    const action = target ? 'Replace from Local File' : 'Upload Files';
    const selected = sources ?? await vscode.window.showOpenDialog({
      title:project.label + ' · ' + action, canSelectFiles:true,canSelectFolders:false,canSelectMany:!target,
    });
    if (!selected?.length || (target && selected.length !== 1)) return;
    guard();
    let result: TransferRow[] | undefined;
    let warning: string | undefined;
    await progress(project,action,guard,async batch => {
      // Capture every local identity before any network wait, including later
      // elements of a drag-and-drop selection.
      const names = new Map<string,TransferRow>();
      const rows = selected.map((uri,index) => {
        const row: TransferRow = {target:'Selection ' + (index+1),status:'pending'};
        try {
          row.local = inspectLocal(project,uri,false,batch.signal);
          const file = target || (directory === '.' ? '' : directory+'/') + path.basename(row.local.localPath);
          checkTarget(file);
          row.target = file;
          const previous = names.get(file);
          if (previous) {
            const error = codeError('duplicate',reasons.duplicate);
            failRow(previous,error);
            failRow(row,error);
          } else names.set(file,row);
        } catch (error) { failRow(row,error); }
        return row;
      });
      const prepared = new Map<TransferRow,RemoteFiles>();
      for (const [index,row] of rows.entries()) {
        if (batch.signal.aborted) return;
        if (row.status !== 'pending') continue;
        try {
          batch.check();
          batch.item('Checking',index,rows.length);
          this.documents.assertClean(project,row.target);
          row.sourceHash = await row.local!.sha256();
          const files = remoteFiles(project,{
            signal:batch.signal, owner:'user', progress:batch.progress, encoding:file=>textEncoding(project,file),
            check:() => { batch.check(); row.local!.checkDirty(); this.documents.assertClean(project,row.target); },
            checkLocal:row.local!.check,
          });
          const stat = await files.stat(row.target,true);
          if (!stat && target) throw codeError('target_missing',reasons.target_missing);
          if (stat) {
            if (stat.type !== 'file' || !stat.revision || !stat.sha256) throw codeError('target_exists',reasons.target_exists);
            row.existing = {size:stat.size,sha256:stat.sha256,revision:stat.revision};
            if (stat.sha256 === row.sourceHash) { row.status = 'unchanged'; continue; }
          }
          const plan = await files.plan(row.target,writeOptions(row));
          row.replacement = plan.replacement;
          row.backupRequired = plan.backupRequired;
          prepared.set(row,files);
        } catch (error) { failRow(row,error); }
      }
      if (batch.signal.aborted) return;
      batch.check();
      if (rows.some(row=>row.status === 'pending')) {
        const decision = await reviewUpload(project,directory,rows,!!target,batch.token);
        if (!decision || batch.signal.aborted) return;
        if (decision === 'new') {
          for (const row of rows) if (row.status === 'pending' && row.existing) row.status = 'skipped';
        }
      }
      batch.check();
      warning = await commit(project,action,rows,batch,async row => {
        row.local!.check();
        this.documents.assertClean(project,row.target);
        const written = await prepared.get(row)!.write(row.target,{
          localPath:row.local!.localPath,sha256:row.sourceHash!,
        },writeOptions(row));
        row.status = written.status;
        if (written.status !== 'unchanged') {
          try {
            guard();
            await this.documents.changed(project,row.target);
          } catch {
            row.code = 'refresh_required';
            row.message = 'The server confirmed the transfer. Reopen the document to refresh it.';
          }
        }
      });
      result = rows;
    });
    if (result) showResult(project,label,result,false,warning);
  }

  async download(project:Project,target:string) {
    checkTarget(target);
    const guard = manualGuard(project);
    guard();
    const label = project.label;
    const name = path.posix.basename(target);
    const invalidLocalName = process.platform === 'win32' && /[<>:"|?*]|[. ]$/.test(name);
    const chosen = await vscode.window.showSaveDialog({
      title:project.label + ' · Download As',
      defaultUri:invalidLocalName ? undefined : vscode.Uri.file(path.join(project.service.workspace,name)),
    });
    if (!chosen) return;
    guard();
    const row: TransferRow = {target,status:'pending'};
    let warning: string | undefined;
    await progress(project,'Download As',guard,async batch => {
      try {
        batch.check();
        const local = row.local = inspectLocal(project,chosen,true,batch.signal);
        const files = remoteFiles(project,{signal:batch.signal, owner:'user', progress:batch.progress,
          check:() => { batch.check(); local.checkDirty(); },checkLocal:local.check});
        batch.item('Checking',0,1);
        const source = await files.stat(target,local.exists);
        if (source?.type !== 'file') throw codeError('target_missing',reasons.target_missing);
        if (local.exists) {
          if (!source.sha256) throw codeError('stale_revision',reasons.stale_revision);
          const hash = await local.sha256();
          if (!await reviewDownload(project,target,local.localPath,hash,source.sha256,batch.token)) {
            row.status = 'cancelled';
            return;
          }
        }
        local.check();
        const key = localPathKey(local.localPath);
        if (downloads.has(key)) throw codeError('path_busy',reasons.path_busy);
        downloads.add(key);
        try {
          row.sourceHash = source.sha256;
          warning = await commit(project,'Download As',[row],batch,async () => {
            await files.download(target,local.localPath,source.sha256,!local.exists);
            row.status = 'downloaded';
          });
        } finally { downloads.delete(key); }
      } catch (error) {
        if (batch.signal.aborted) row.status = 'cancelled';
        else failRow(row,error);
      }
    });
    showResult(project,label,[row],true,warning);
  }
}
