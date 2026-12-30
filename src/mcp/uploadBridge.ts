import * as path from 'path';
import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { inScope } from '../access/scope';
import { Trace, withTrace } from '../access/trace';
import { fileRight, protectedPath } from '../access/guards';
import { digest } from '../access/storage';
import { localPathContains, localPathKey } from '../helper/localPaths';
import { requireSafeLocalPath } from '../helper/safeLocalPath';
import { serverRefused } from '../core/fs/guardedPath';
import { getFileService } from '../modules/serviceManager';
import { redactedErrorMessage } from '../security/redaction';
import { SafeLocalPathError } from '../helper/safeLocalPath';
import { runMcpFiles } from './fileRunner';
import { runMcpUpload } from './uploadRunner';
import type { Job } from './operations';
import { OperationError, ToolData } from './operationContext';
import { FileJob, UploadItem, UploadJob, jobSummary } from './uploadContract';

export type UploadRunner = (workspace: string, file: string,
  update: (item: Partial<UploadItem>) => Promise<void>, signal: AbortSignal) => Promise<Partial<UploadItem>>;
export type RemoteFileRunner = (workspace: string, job: FileJob,
  save: () => Promise<void>, signal: AbortSignal, ready: Promise<void>) => Promise<void>;

interface Target {
  project: Project;
  guard: () => void;
  file: string;
  relative: string;
  sitePath: string;
}
export interface Plan {
  project: Project;
  targets: Array<Target | undefined>;
  paths: string[];
  pairs?: {from:string;to:string}[];
}

export function absoluteLocal(root: string, supplied: string) {
  const name = supplied.replace(/\\/g,'/');
  if (!name || name.startsWith('//') || /[\p{Cc}*?[\]{}]/u.test(name) || name.split('/').includes('..') ||
    /^(?:[a-z]:(?!\/)|[a-z][a-z0-9+.-]+:)/i.test(name) ||
    (process.platform !== 'win32' && /^[a-z]:/i.test(name))) {
    throw new OperationError('invalid_path','Use an unambiguous Local file within the workspace.', 'blocked');
  }
  const absolute = path.resolve(root,supplied);
  if (!localPathContains(root,absolute) || !path.relative(root,absolute)) {
    throw new OperationError('invalid_path','Choose a file inside the selected workspace.', 'blocked');
  }
  return absolute;
}

/** Resolve every destination before queuing. A failed child service never falls back to a parent. */
export function planLocal(candidates: Project[], tool: string, input: ToolData): Plan {
  const root = candidates[0].service.workspace;
  const paths: string[] = input.paths || input.files.map(pair=>pair.from);
  const explicit = input.connectionId && candidates.find(p=>p.connectionId === input.connectionId);
  const targets = paths.map((supplied,i)=>{
    let file: string;
    try { file = absoluteLocal(root,supplied); }
    catch (error) { if (tool !== 'upload_files') return; throw error; }
    const resolve = () => getFileService(vscode.Uri.file(file));
    const service = explicit ? inScope({service:explicit.service, ai:true, signal:explicit.aiSignal, check:()=>{},
      approveLocal:async()=>false},resolve) : resolve();
    const p = candidates.find(p=>p.service===service);
    if (!p || (explicit && p !== explicit) || p.isRemote) return;
    if (input.files) {
      let other: string;
      try { other = absoluteLocal(root,input.files[i].to); }
      catch { return; }
      if (!localPathContains(service.baseDir,other)) return;
    }
    const relative = path.relative(root,file).replace(/\\/g,'/');
    const sitePath = path.relative(p.service.baseDir,file).replace(/\\/g,'/');
    return {project:p,guard:p.guard(p.generation,true,p.sessionId,p.legacyFiles && !input.sessionId),file,relative,sitePath};
  });
  // An old, unscoped batch can include inaccessible paths. Its first path
  // must not decide whether another eligible legacy service can participate.
  const compatible = !input.sessionId && !explicit && targets.find(t=>t?.project.legacyFiles &&
    ['granted','readyToConnect'].includes(t.project.state()));
  const primary = explicit || (compatible && compatible.project) || targets.find(t=>t)?.project ||
    (candidates.length===1 ? candidates[0] : undefined);
  if (!primary) throw new OperationError('connection_required','Choose an unambiguous Local service.','blocked');
  if (tool === 'upload_files') {
    const seen = new Set<string>();
    const indexes = paths.map((_,i)=>i).filter(i=>{
      const key = targets[i] && localPathKey(targets[i]!.file);
      if (!key) return true;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    return {project:primary,targets:indexes.map(i=>targets[i]),paths:indexes.map(i=>targets[i]?.relative || paths[i])};
  }
  return {project:primary,targets,paths,pairs:input.files};
}

function permitted(p:Project,sitePath:string,action:string) {
  if (protectedPath(sitePath,true)) return false;
  if (p.legacyFiles) return true;
  if (action === 'upload_files') return fileRight(p.policy,sitePath,'create') || fileRight(p.policy,sitePath,'read','write');
  const op = action === 'rename_files' ? 'rename' : action === 'move_files' ? 'move' : 'delete';
  return fileRight(p.policy,sitePath,'read',op);
}

function message(error: any) {
  if (error?.code === 'file_access_denied') return 'The destination requires a file action outside the current permission.';
  if (error instanceof SafeLocalPathError) return 'Only regular files without links are allowed.';
  const detail = redactedErrorMessage(error);
  if (/dirty editor buffer|unsaved editor|excluded by project|active conflict/i.test(detail)) return detail.slice(0,200);
  if (error?.code === 'outcome_unknown') return 'Remote change not confirmed. Verify the destination before retrying.';
  return 'Transfer failed. Review Activity and verify the destination before any new request.';
}

// Keep the old sequencing guarantee for destructive Local batches without delaying
// unrelated services, approvals, or the user's conflict-resolution flow.
const mutations = new WeakMap<Project,Promise<void>>();

export async function runLocal(plan:Plan, job:Job, runner:UploadRunner=runMcpUpload, files:RemoteFileRunner=runMcpFiles) {
  const {project,targets,paths,pairs} = plan;
  const root = project.service.workspace;
  const base = {operationId:job.operationId,workspace:project.folder.bucket,session:digest(job.session),terminal:false};
  const data: UploadJob | FileJob = job.tool === 'upload_files'
    ? {...base,version:1,files:paths.map(file=>({path:file,status:'pending'}))}
    : {...base,version:2,kind:job.tool as FileJob['kind'],dryRun:job.dryRun,
      files:paths.map((file,i)=>({...pairs?.[i] || {path:file},status:'pending'}))};
  const summary = () => ({ok:true,...jobSummary(data)});
  job.setProgress(summary);
  const traces = new Map<Project,Trace>([[project,job.trace]]);
  const access = (target:Target) => {
    const p = target.project;
    let uploadMode:'create'|'replace'|undefined;
    if (!p.legacyFiles && job.tool==='upload_files') {
      if (!fileRight(p.policy,target.sitePath,'create')) uploadMode='replace';
      else if (!fileRight(p.policy,target.sitePath,'read','write')) uploadMode='create';
    }
    const root = p.config.remotePath;
    return { service:p.service, ai:true, owner:job.owner, implicitLocal:job.implicitLocal, signal:job.signal,
      uploadMode, canCreateParent:p.legacyFiles ? undefined : (dir:string)=>{
        const relative = path.posix.relative(root,dir);
        return !!relative && relative!=='..' && !relative.startsWith('../') && fileRight(p.policy,relative,'createParents');
      },
      check:()=>{job.check();target.guard();},approveLocal:p.approveLocal.bind(p) };
  };
  const perTarget = new Map<Project,number[]>();
  let errors = 0;
  try {
    for (const [i,item] of data.files.entries()) {
      const target = targets[i];
      if (!target || (target.project !== project && (!target.project.legacyFiles ||
          !['granted','readyToConnect'].includes(target.project.state()))) ||
          !permitted(target.project,target.sitePath,job.tool)) {
        item.status = data.version === 1 ? 'skipped' : 'blocked';
        item.message = 'Excluded by project configuration or file permissions.';
        ++errors;
        continue;
      }
      const p = target.project;
      if (pairs && !permitted(p,path.relative(p.service.baseDir,absoluteLocal(root,pairs[i].to)).replace(/\\/g,'/'),job.tool)) {
        item.status = 'blocked';
        item.message = 'The destination is outside the permitted area.';
        ++errors;
        continue;
      }
      if (!traces.has(p)) {
        traces.set(p,new Trace(p.journal,p.traceTarget(),'AI',job.tool,target.guard,{operationId:job.operationId,requestId:job.requestId}));
      }
      if (!perTarget.has(p)) perTarget.set(p,[]);
      perTarget.get(p)!.push(i);
    }
    if (!job.dryRun && !perTarget.has(project)) await job.trace.start();
    if (!job.dryRun) for (const [p,indexes] of perTarget) {
      const base = p.config.remotePath;
      await traces.get(p)!.plan(indexes.map(i=>({
        path: path.posix.join(base,targets[i]!.sitePath),
        destination:pairs ? path.posix.join(base,path.relative(p.service.baseDir,absoluteLocal(root,pairs[i].to)).replace(/\\/g,'/')) : undefined,
      })));
    }
    if (data.version === 1) {
      // Complete the path preflight before accepting the first transfer. A later
      // missing file must not cause an otherwise invalid batch to publish a prefix.
      for (const [i,item] of data.files.entries()) {
        if (item.status !== 'pending') continue;
        const target = targets[i]!;
        access(target).check();
        try { await requireSafeLocalPath(root,target.file,{type:'file'}); }
        catch { throw new OperationError('invalid_path','Select existing regular files without links.','blocked'); }
      }
      for (const [i,item] of data.files.entries()) {
        if (item.status !== 'pending') continue;
        const target = targets[i]!;
        const p = target.project;
        const trace = traces.get(p)!;
        const scope = access(target);
        if (job.signal.aborted) { item.status = 'cancelled'; continue; }
        try {
          scope.check();
          await requireSafeLocalPath(root,target.file,{type:'file'});
          scope.check();
          item.status = 'uploading';
          const result = await inScope(scope,()=>withTrace(trace,()=>runner(root,target.file,async changes=>{
            scope.check();
            Object.assign(item,changes);
            if (item.status === 'conflict') {
              await trace.mark(path.posix.join(p.config.remotePath,target.sitePath),'conflict');
              job.conflict();
            }
          },job.signal)));
          Object.assign(item,result);
          if (result.status === 'uploaded') {
            const step = trace.entry.items.find(s=>s.path===path.posix.join(p.config.remotePath,target.sitePath) && s.state === 'confirmed');
            if (step?.sha256 && p === project) job.rememberUpload(target.sitePath,step.sha256);
          } else ++errors;
        } catch (error) {
          // A stopped wait cannot turn a refusal or a possible partial
          // write into a promise that nothing happened on the server.
          const stopped = job.signal.aborted && error?.code !== 'outcome_unknown' && !serverRefused(error);
          item.status = stopped ? 'cancelled' : 'failed';
          item.message = message(error);
          ++errors;
        }
      }
    } else {
      for (const [p,indexes] of perTarget) {
        const scope = access(targets[indexes[0]]!);
        const slice: FileJob = {...data,files:indexes.map(i=>data.files[i])};
        try {
          scope.check();
          const ready = mutations.get(p) || Promise.resolve();
          const run = () => {
            const work = files(root,slice,async()=>{},job.signal,ready);
            const completed = work.then(()=>undefined,()=>undefined);
            mutations.set(p,completed);
            void completed.then(()=>{ if (mutations.get(p) === completed) mutations.delete(p); });
            return work;
          };
          await inScope(scope,()=>job.dryRun ? run() : withTrace(traces.get(p)!,run));
        } catch (error) {
          for (const item of slice.files) if (item.status === 'pending') {
            item.status = job.signal.aborted ? 'cancelled' : 'blocked';
            item.message = message(error);
          }
          ++errors;
        }
      }
    }
    data.terminal = true;
    return summary();
  } finally {
    for (const [p,trace] of traces) if (p !== project) await trace.finish(errors ? 'failed' : 'completed');
  }
}
