import { randomUUID } from 'crypto';
import { posix } from 'path';
import { reserveCursor } from '../access/cursors';
import { diagnosticLimit, reserveDiagnostic } from '../access/locks';
import { inScope } from '../access/scope';
import { fileRight, protectedPath, validRelative } from '../access/guards';
import type { Project } from '../access/project';
import { Trace, withTrace } from '../access/trace';
import { digest } from '../access/storage';
import { withActivityOrigin } from '../modules/activity';
import { askApproval } from './approval';
import { Exchange, rejected } from './ipc';
import { FailureStatus, OperationContext, OperationError, ToolData } from './operationContext';

export const budgets = {resultBytes:32 * 1024 * 1024, resultCount:256, requests:4096, pending:64,
  resultsMs:600000, approvalsMs:300000, commandOutput:256 * 1024, parallelDiagnostics:diagnosticLimit};

type Group = 'files' | 'ssh' | 'db';
type Action = (job: Job) => Promise<ToolData>;
type VersionCheck = (project:Project, path:string, revision:string, owner:string) => Promise<string>;
type Result = {data:ToolData; check?: () => void};

export function groupFor(name: string): Group {
  return name.startsWith('ssh_') ? 'ssh' : name.startsWith('db_') ? 'db' : 'files';
}
function canonical(value: any): any {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key=>[key,canonical(value[key])]));
}
export function normalizedRequest(tool: string, input: ToolData) {
  const values = { ...input };
  delete values.timeoutSeconds;
  return digest(JSON.stringify([tool,canonical(values)]));
}
function error(code:string,message:string,status:FailureStatus='blocked'): never {
  throw new OperationError(code,message,status);
}
function denied() { return error('session_revoked','Access changed. Discover the destination again.'); }
function missing() { return error('result_expired','The result expired. Verify the effect in Activity without resubmitting.'); }
export function safeFailure(cause: any, sent = false) {
  if (cause instanceof OperationError) return cause;
  const code = typeof cause?.code === 'string' && /^[a-z][a-z_0-9]{2,60}$/.test(cause.code) ? cause.code : undefined;
  if (sent) return new OperationError('outcome_unknown','The server did not confirm the change. Verify the actual effect.', 'unknown');
  return new OperationError(code || 'operation_failed','Check the selected project, permissions and connection in the editor.', 'failed');
}

export function utf8Page(text: string, offset: number, max: number) {
  const bytes = Buffer.from(text);
  if (offset > bytes.length || (offset < bytes.length && (bytes[offset] & 192) === 128)) {
    error('invalid_offset','Use the nextOffset from the previous page.');
  }
  let end = Math.min(bytes.length,offset+max);
  while (end > offset && end < bytes.length && (bytes[end] & 192) === 128) --end;
  if (end === offset && end < bytes.length) {
    const min = bytes[offset] < 224 ? 2 : bytes[offset] < 240 ? 3 : 4;
    error('page_too_small','Increase maxBytes to at least ' + min + '.');
  }
  return {content:bytes.subarray(offset,end).toString('utf8'),nextOffset:end===bytes.length?null:end,eof:end===bytes.length};
}

export class Job implements OperationContext {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  readonly ownerSignal: AbortSignal;
  readonly operationId = randomUUID();
  readonly owner: string;
  readonly session: string;
  readonly trace: Trace;
  readonly group: Group;
  readonly created = Date.now();
  readonly checkAccess: () => void;
  readonly implicitLocal: boolean;
  private callers = new Set<() => void>();
  private sent = false;
  private outcome?: ToolData;
  private progress?: () => ToolData;
  private databasePages?: {cursor:string; rest:ToolData[]; bytes:number; release:() => void};
  private streams?: { stdout:string; stderr:string; truncated:boolean };
  private detach: () => void;
  private inFlight = true;
  private initialReplyPending = false;
  private deliveryUpdate?: Promise<void>;
  status = 'pending';
  finished = 0;
  bytes = 0;
  expired = false;
  requestId?: string;
  private firstConflict = false;
  private verified = new Map<string,string>();
  private readonly legacy: boolean;

  constructor(readonly project: Project, readonly tool: string, readonly exchange: Exchange,
    readonly manager: Operations, input: ToolData, readonly dryRun = false) {
    this.owner = exchange.owner;
    this.session = project.sessionId;
    this.requestId = input.requestId;
    this.group = groupFor(tool);
    this.implicitLocal = project.legacyFiles && !input.sessionId &&
      ['upload_files','delete_files','rename_files','move_files'].includes(tool);
    const grant = this.implicitLocal ? project.compatibilitySignal : project.aiSignal;
    const service = this.implicitLocal ? undefined : project.serviceSignal?.(this.group === 'db' ? 'db:' + input.databaseId : this.group);
    this.ownerSignal = AbortSignal.any(service ? [grant,exchange.signal,service] : [grant,exchange.signal]);
    const guard = project.guard(project.generation,true,this.session,this.implicitLocal);
    this.checkAccess = () => {
      if (this.ownerSignal.aborted) denied();
      exchange.check();
      try { guard(); } catch { denied(); }
    };
    this.legacy = !project.isRemote && this.group === 'files';
    this.trace = new Trace(project.journal,project.traceTarget(),'AI',tool,()=>this.check(),
      {operationId:this.operationId,requestId:this.requestId});
    if (this.group === 'db' && /^[a-f\d-]{36}$/i.test(input.databaseId)) {
      this.trace.entry.databaseId = input.databaseId;
      if (tool === 'db_transaction' && ['begin','commit','rollback'].includes(input.action)) {
        this.trace.entry.transactionAction = input.action;
      }
    }
    if (exchange.replied) {
      this.initialReplyPending = true;
      void exchange.replied.then(()=>{this.initialReplyPending=false;});
    }
    const revoke = () => {
      // Protect an acknowledged effect immediately, even while the final
      // save is waiting and a user clears completed activity concurrently.
      if (this.inFlight || this.initialReplyPending) this.noteDeliveryLoss();
      this.controller.abort();
      this.expire();
    };
    this.ownerSignal.addEventListener('abort',revoke,{once:true});
    this.detach = () => {
      this.ownerSignal.removeEventListener('abort',revoke);
    };
  }
  check = () => {
    this.checkAccess();
    if (this.signal.aborted) this.fail('cancelled','This action was stopped before the next dispatch.','cancelled');
  };
  fail(code:string,message:string,status:FailureStatus='failed',result?:ToolData): never {
    throw new OperationError(code,message,status,result);
  }
  private wake() {
    for (const resolve of this.callers) resolve();
    this.callers.clear();
  }
  async approve(title:string,details:string) {
    this.check();
    await this.trace.phase('awaitingApproval');
    this.check();
    const approval = askApproval(this.project.connectionId,title,details,this.signal);
    this.status = 'awaitingApproval';
    this.wake();
    await approval;
    this.check();
    this.status = 'running';
    await this.trace.phase('running');
  }
  async beforeSend() {
    this.check();
    await this.trace.mark(this.tool,'sending');
    this.check();
    this.sent = true;
  }
  async confirmed(exitCode?:number) {
    this.sent = false;
    if (this.group === 'ssh' && Number.isSafeInteger(exitCode)) this.trace.entry.exitCode = exitCode;
    await this.trace.mark(this.tool,'confirmed');
  }
  recordDatabaseOutcome(receipt: ToolData) {
    if (this.group !== 'db') return;
    // Whitelist primitive metadata. The transaction handle, SQL, parameters,
    // rows and server messages are deliberately never copied to Activity.
    const entry = this.trace.entry;
    entry.transactionState = ['none','active','committed','rolledBack','unknown'].includes(receipt.transactionState)
      ? receipt.transactionState : undefined;
    if (entry.transactionState !== 'active') delete entry.transactionOpen;
    entry.transactionChange = ['implicitCommit','ended','endedAfterError','restarted','boundaryRechecked','chained']
      .includes(receipt.transactionChange) ? receipt.transactionChange : undefined;
    entry.previousTransactionState = ['committed','rolledBack','unknown'].includes(receipt.previousTransactionState)
      ? receipt.previousTransactionState : undefined;
    entry.verified = receipt.verified === false ? false : undefined;
    entry.verifyPreviousChanges = receipt.verifyPreviousChanges === true ? true : undefined;
    entry.affectedRows = Number.isSafeInteger(receipt.affectedRows) && receipt.affectedRows >= 0 ? receipt.affectedRows : undefined;
  }
  async refused() {
    this.sent = false;
    await this.trace.mark(this.tool,'refused');
  }
  output(stdout:string,stderr:string,truncated:boolean) {
    this.check();
    if (Buffer.byteLength(stdout) + Buffer.byteLength(stderr) > budgets.commandOutput) {
      this.fail('output_limit','Output exceeded the combined command budget.');
    }
    this.streams = {stdout,stderr,truncated};
  }
  databaseResult(pages: ToolData[]) {
    this.checkAccess();
    const [first, ...rest] = pages;
    if (!first) this.fail('db_result_incomplete','Check the outcome in Activity before continuing.','unknown');
    if (!rest.length) return first;
    // Allocate one cursor per live sequence. Exhausting the cursor budget
    // must not turn a confirmed change into an apparent failure.
    let release: () => void;
    try { release = reserveCursor(); }
    catch {
      return {...first, truncated:true, reason:'cursor_limit', cursor:null};
    }
    const cursor = randomUUID();
    this.databasePages = {cursor, rest, bytes:rest.reduce((n,page)=>n+Buffer.byteLength(JSON.stringify(page)),0),release};
    return {...first,cursor};
  }
  databasePage(cursor: string) {
    this.checkAccess();
    const pages = this.databasePages;
    if (!this.finished || !this.outcome?.ok || !pages || cursor !== pages.cursor) {
      return error('cursor_expired','Use the current cursor and operation ID from your database result.');
    }
    const page = pages.rest.shift()!;
    pages.cursor = pages.rest.length ? randomUUID() : '';
    if (!pages.cursor) {
      pages.release();
      this.databasePages = undefined;
    }
    return {ok:true,status:'completed',terminal:true,...this.ids(),result:{...page,cursor:pages.cursor || null}};
  }
  outputPage(input: ToolData) {
    this.checkAccess();
    if (!this.streams) return this.expired ? missing() : error('output_unavailable','Check ssh_wait before reading the output.');
    const {stream,offset,maxBytes}=input;
    return {ok:true,status:'completed',terminal:true,operationId:this.operationId,result:{
      stream,offset,...utf8Page(this.streams[stream],offset,maxBytes),truncated:this.streams.truncated,
    }};
  }
  async verifyFile(path: string, ref:{expectedRevision?:string;uploadOperationId?:string}) {
    this.check();
    return this.manager.verify(this,path,ref);
  }
  rememberUpload(file:string, sha256:string) { this.verified.set(file,sha256); }
  uploadHash(file:string) { return this.verified.get(file); }
  setProgress(get:()=>ToolData) { this.progress = get; }
  conflict() { this.firstConflict = true; this.wake(); }

  private noteDeliveryLoss() {
    const entry = this.trace.entry;
    if (this.dryRun || !entry.items.some(item=>item.state==='confirmed')) return;
    entry.interrupted = true;
    entry.warning ??= 'delivery_interrupted';
    if (entry.transactionState === 'active') {
      delete entry.transactionOpen;
      entry.verifyPreviousChanges = true;
    }
    if (entry.ended && !this.deliveryUpdate) {
      this.deliveryUpdate = this.project.track(this.project.journal.save(entry).catch(()=>{
        entry.warning='activity_write_failed';
      }));
    }
  }

  async run(action: Action, admission: 'immediate' | 'localPlan') {
    const p = this.project;
    const scope = {service:p.service, ai:true, owner:this.owner, implicitLocal:this.implicitLocal, signal:this.signal, check:this.check,
      approveLocal:p.approveLocal.bind(p)};
    const execute = async () => {
      this.check();
      // Local file batches persist the complete authorized plan in runLocal,
      // before any hook or host I/O. Avoid flushing an empty record first.
      if (!this.dryRun && admission==='immediate') await this.trace.start();
      this.status = 'running';
      const data = await action(this);
      if (this.legacy) return {...data,operationId:this.operationId, ...(this.requestId ? {requestId:this.requestId} : {})};
      return {ok:true,terminal:true,status:'completed',result:data,...this.ids()};
    };
    let value: ToolData;
    try {
      value = await inScope(scope,()=>withActivityOrigin('ai',()=>this.dryRun ? execute() : withTrace(this.trace,execute)));
    } catch (e) {
      let failure = safeFailure(e,this.sent);
      if (this.sent && failure.status !== 'unknown') failure = new OperationError('outcome_unknown',
        'The request may have executed. Verify the effect before retrying.', 'unknown', failure.result);
      value = {...rejected(failure),...this.ids()};
      if (failure.result?.partial) value.partial = true;
    }
    const result = value.result ?? value;
    if (typeof value.error?.code === 'string' && /^[a-z0-9_]{1,60}$/.test(value.error.code)) this.trace.entry.error = value.error.code;
    if (Number.isSafeInteger(result.exitCode)) this.trace.entry.exitCode = result.exitCode;
    if (Number.isSafeInteger(result.affectedRows)) this.trace.entry.affectedRows = result.affectedRows;
    const failed = !value.ok || value.failed || (value.uploaded !== undefined && value.uploaded !== value.total);
    // Cancellation before dispatch can surface as a session error at a
    // checkpoint. Preserve every confirmed or uncertain effect separately.
    const cancellations = Array.isArray(result.files) ? result.files.filter((file:ToolData)=>file.status==='cancelled').length : 0;
    if (cancellations) this.trace.entry.cancelledItems = cancellations;
    const cancelledBatch = this.legacy && Array.isArray(value.files) &&
      value.files.some((file:ToolData)=>file.status==='cancelled') &&
      value.files.every((file:ToolData)=>['cancelled','uploaded','deleted','moved','renamed'].includes(file.status));
    const failedFile = Array.isArray(result.files) && result.files.some((file:ToolData)=>file.status==='failed');
    const stoppedBeforeSend = this.signal.aborted && failed && !failedFile && !this.sent && !this.trace.entry.transactionState &&
      this.trace.entry.items.every(item=>['not_sent','skipped','conflict','refused'].includes(item.state));
    // Delivery and the confirmed server effects have independent outcomes.
    const acknowledged = this.trace.entry.items.some(item=>item.state==='confirmed');
    const deliveryLost = acknowledged && this.ownerSignal.aborted;
    const confirmedOnly = this.trace.entry.items.every(item=>item.state==='confirmed' || item.state==='unchanged');
    const lostAfterSuccess = deliveryLost && confirmedOnly && value.error?.code==='session_revoked' &&
      (this.group !== 'ssh' || this.trace.entry.exitCode === 0);
    if (lostAfterSuccess) delete this.trace.entry.error;
    if (deliveryLost) this.noteDeliveryLoss();
    const state = lostAfterSuccess ? 'completed' : value.status === 'unknown' || value.unknown ? 'unknown'
      : stoppedBeforeSend || cancelledBatch || value.status === 'cancelled' ? 'cancelled'
        : value.status === 'denied' ? 'denied' : failed ? 'failed' : 'completed';
    if (!this.dryRun) await this.trace.finish(state);
    if (this.deliveryUpdate) await this.deliveryUpdate;
    if (this.trace.entry.warning) value.warnings = [this.trace.entry.warning];
    this.progress = undefined;
    this.inFlight = false;
    this.finished = Date.now();
    if (!this.expired) {
      this.outcome = value;
      this.bytes = Buffer.byteLength(JSON.stringify(value)) + (this.databasePages?.bytes || 0) +
        (this.streams ? Buffer.byteLength(this.streams.stdout)+Buffer.byteLength(this.streams.stderr) : 0) +
        [...this.verified.keys()].reduce((n,k)=>n+Buffer.byteLength(k)+64,0);
      this.manager.completed(this);
    }
    this.wake();
  }
  private ids() { return {operationId:this.operationId,...(this.requestId ? {requestId:this.requestId} : {})}; }
  private snapshot(timedOut = false): ToolData {
    if (this.expired) return missing();
    if (this.outcome) return this.outcome;
    if (this.legacy && this.progress) return {...this.progress(),...this.ids(),...(timedOut?{timedOut:true}:{})};
    return {ok:false,status:this.status,terminal:false,...this.ids(),...(timedOut ? {timedOut:true} : {})};
  }
  async wait(seconds=30,initial=false) {
    this.checkAccess();
    if (this.outcome || this.expired || (initial && (this.status === 'awaitingApproval' || this.firstConflict))) return this.snapshot();
    if (this.callers.size >= 16) error('busy','Too many active waiters for this operation.');
    let timedOut = false;
    await new Promise<void>(resolve=>{
      const done = () => { clearTimeout(timer); this.callers.delete(done); resolve(); };
      const timer = setTimeout(()=>{timedOut=true;done();},seconds*1000);
      this.callers.add(done);
    });
    this.checkAccess();
    return this.snapshot(timedOut && !this.outcome);
  }
  cancel() {
    this.checkAccess();
    if (this.inFlight) {
      this.status = 'cancelRequested';
      void this.trace.phase('cancelRequested').catch(()=>undefined);
      this.controller.abort();
      this.wake();
    }
    return this.snapshot();
  }
  expire() {
    if (this.expired) return;
    this.expired = true;
    if (this.inFlight) this.controller.abort();
    this.detach();
    this.outcome = undefined;
    this.streams = undefined;
    this.databasePages?.release();
    this.databasePages = undefined;
    this.verified.clear();
    this.progress = undefined;
    this.manager.release(this);
    this.wake();
  }
}

interface Receipt {
  owner:string;
  signature:string;
  session:string;
  operationId:string;
  lifetime:AbortSignal;
}

export class Operations {
  private jobs = new Map<string,Job>();
  private receipts = new Map<string,Receipt>();
  private readonly cleanup: NodeJS.Timeout;
  private total = 0;
  constructor(private remoteVersion?: VersionCheck) {
    this.cleanup = setInterval(()=>this.sweep(),30000);
    this.cleanup.unref();
  }
  private sweep() {
    const cutoff = Date.now() - budgets.resultsMs;
    for (const [id,receipt] of this.receipts) {
      if (receipt.lifetime.aborted) this.receipts.delete(id);
    }
    for (const job of this.jobs.values()) {
      if (job.finished && job.finished <= cutoff) job.expire();
    }
  }
  completed(job: Job) {
    this.total += job.bytes;
    while (this.total > budgets.resultBytes || this.jobs.size > budgets.resultCount) {
      const oldest = [...this.jobs.values()].filter(item=>!!item.finished).sort((a,b)=>a.finished-b.finished)[0];
      if (!oldest) return;
      oldest.expire();
    }
  }
  release(job: Job) {
    this.total -= job.bytes;
    this.jobs.delete(job.operationId);
  }
  dispose() {
    clearInterval(this.cleanup);
    for (const job of this.jobs.values()) job.expire();
    this.receipts.clear();
  }
  /** Called after an owner decision in Activity. Never exposed as an MCP method. */
  cancelFromEditor(project:Project,id:string): boolean {
    const job = this.jobs.get(id);
    if (!job || job.finished || job.project!==project || job.session!==project.sessionId) return false;
    job.cancel();
    return true;
  }
  ownerProject(exchange: Exchange, id: string, local: Project[]) {
    const job = this.jobs.get(id);
    if (job?.owner === exchange.owner && local.includes(job.project)) return job.project;
    return undefined;
  }
  isRepeat(project:Project, exchange:Exchange, name:string, input:ToolData) {
    const receipt = input.requestId && this.receipts.get(input.requestId);
    return !!receipt && !receipt.lifetime.aborted && receipt.owner===exchange.owner &&
      receipt.session===project.sessionId && receipt.signature===normalizedRequest(name,input);
  }
  private find(project: Project, exchange: Exchange, id: string, group: Group): Job {
    const job = this.jobs.get(id);
    if (!job) return missing();
    if (job.owner !== exchange.owner || job.group !== group || job.project !== project || job.session !== project.sessionId) {
      error('not_owned','Use the exchange that started this operation.');
    }
    if (job.finished && Date.now() - job.finished >= budgets.resultsMs) { job.expire(); return missing(); }
    job.checkAccess();
    return job;
  }
  verify(job: Job, file:string, ref:{expectedRevision?:string;uploadOperationId?:string}) {
    const p = job.project;
    if (!validRelative(file) || protectedPath(file,true) || !fileRight(p.policy,file,'read')) {
      error('file_access_denied','Request read access to the selected file.','denied');
    }
    if (p.isRemote) {
      if (!this.remoteVersion || !ref.expectedRevision) error('stale_revision','Read this Remote file first.');
      return this.remoteVersion(p,file,ref.expectedRevision,job.owner);
    }
    if (!ref.uploadOperationId) error('stale_revision','Provide the confirmed Local upload operation ID.');
    const upload = this.find(p,job.exchange,ref.uploadOperationId,'files');
    const hash = upload.uploadHash(posix.normalize(file));
    if (!hash || upload.tool !== 'upload_files') error('stale_revision','No matching confirmed upload in this batch.');
    return Promise.resolve(hash);
  }

  async dispatch(p: Project, exchange: Exchange, name: string, input: ToolData, action: Action,
    admission: 'immediate' | 'localPlan' = 'immediate'): Promise<Result> {
    this.sweep();
    const group = groupFor(name);
    if (['files_wait','uploads_wait','files_cancel','ssh_wait','ssh_cancel','ssh_output','db_wait','db_cancel'].includes(name)) {
      const job = this.find(p,exchange,input.operationId,group);
      if (name === 'uploads_wait' && job.tool !== 'upload_files') error('wrong_operation','Use files_wait for this batch.');
      const data = name.endsWith('_cancel') ? job.cancel() : name === 'ssh_output' ? job.outputPage(input)
        : name === 'db_wait' && input.cursor ? job.databasePage(input.cursor) : await job.wait(input.timeoutSeconds);
      return {data,check:job.checkAccess};
    }
    const signature = input.requestId ? normalizedRequest(name,input) : '';
    if (input.requestId) {
      const duplicate = this.receipts.get(input.requestId);
      if (duplicate) {
        if (duplicate.owner !== exchange.owner || duplicate.session !== p.sessionId) error('not_owned','A different exchange or session owns this request.');
        if (duplicate.signature !== signature) error('request_mismatch','This request ID belongs to a different operation.');
        const job = this.find(p,exchange,duplicate.operationId,group);
        return {data:await job.wait(input.timeoutSeconds,true),check:job.checkAccess};
      }
      if (this.receipts.size >= budgets.requests) error('request_limit','The session request budget is exhausted. Review Activity and reconnect.');
      if (p.journal.entries().some(entry => entry.requestId === input.requestId)) {
        error('verification_required','This request was accepted in an earlier session. Verify its outcome in Activity.');
      }
    }
    const active = [...this.jobs.values()].filter(job=>!job.finished);
    if (active.length >= budgets.pending) error('busy','Wait for or cancel one of the active operations.');
    const release = group === 'files' ? undefined : reserveDiagnostic(p);
    if (group !== 'files' && !release) {
      error('busy','Wait for or cancel one of the active operations.');
    }
    let job:Job;
    try { job = new Job(p,name,exchange,this,input,input.dryRun === true); }
    catch (error) { release?.(); throw error; }
    this.jobs.set(job.operationId,job);
    if (input.requestId) this.receipts.set(input.requestId,{owner:job.owner,signature,session:job.session,operationId:job.operationId,lifetime:p.aiSignal});
    // Register the receipt synchronously, before any approval, I/O or queue wait.
    // Finish and Switch must not retire the generation between a confirmed
    // transaction and the final IPC authorization check for that same call.
    // Revocation and Emergency Disconnect still invalidate it synchronously.
    const work = job.run(action,admission);
    if (release) void work.then(release,release);
    const completion = exchange.replied ? Promise.all([work,exchange.replied]).then(()=>undefined) : work;
    void p.track(completion).catch(()=>job.expire());
    return {data:await job.wait(input.timeoutSeconds,true),check:job.checkAccess};
  }
}
