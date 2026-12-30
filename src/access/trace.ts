import { AsyncLocalStorage } from 'async_hooks';
import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { redactText } from '../security/redaction';
import { codeError, SerialWrites } from './storage';
import { ActivityRecords } from './activityRecords';

export type Source = 'User' | 'AI' | 'Save' | 'Watcher' | 'Open' | 'System';
type Step = 'not_sent' | 'sending' | 'confirmed' | 'refused' | 'unknown' | 'conflict' | 'skipped' | 'unchanged';
type Outcome = 'pending' | 'completed' | 'failed' | 'partial' | 'unknown' | 'cancelled' | 'conflict' | 'denied';

interface Mutation {
  path: string;
  destination?: string;
  state: Step;
  sha256?: string;
  backupId?: string;
  backupPending?: boolean;
  releaseStarted?: true;
}
export interface TraceTarget {
  connectionId: string;
  targetId: string;
  profile: string | null;
  environment: string;
}
export interface Entry extends TraceTarget {
  operationId: string;
  requestId?: string;
  batchId?: string;
  source: Source;
  action: string;
  time: number;
  ended?: number;
  status: Outcome;
  items: Mutation[];
  reviewed?: boolean;
  exitCode?: number;
  affectedRows?: number;
  databaseId?: string;
  transactionAction?: 'begin' | 'commit' | 'rollback';
  transactionState?: 'none' | 'active' | 'committed' | 'rolledBack' | 'unknown';
  transactionOpen?: true;
  transactionChange?: 'implicitCommit' | 'ended' | 'endedAfterError' | 'restarted' | 'boundaryRechecked' | 'chained';
  previousTransactionState?: 'committed' | 'rolledBack' | 'unknown';
  verified?: false;
  verifyPreviousChanges?: true;
  interrupted?: true;
  cancelledItems?: number;
  warning?: string;
  error?: string;
  phase?: 'awaitingApproval' | 'running' | 'cancelRequested';
}
export function needsReview(entry: Entry): boolean {
  return !entry.reviewed && (!!entry.interrupted || !!entry.verifyPreviousChanges ||
    ['unknown', 'pending', 'conflict'].includes(entry.status) || entry.items.some(item => item.backupPending));
}
function safePath(value: string) {
  return redactText(value.replace(/[\p{Cc}]/gu, '')).slice(0, 4096);
}
const idPattern = /^[a-f\d-]{36}$/i;

/** One replaceable record per operation. Disjoint transfers do not rewrite each other's history. */
export class Journal {
  // A reload can coincide with any part of a paged write. Its pages and
  // header are one operation, including the time between individual renames.
  private static readonly active = new Map<string, {journal: Journal; users: number}>();
  private data = new Map<string, Entry>();
  private records = new ActivityRecords();
  private writes = new SerialWrites();
  private loaded?: Promise<void>;
  private readonly directory: string;
  constructor(root: string, readonly connectionId: string, private changed: (entry?:Entry) => void = () => undefined) {
    if (!idPattern.test(connectionId)) throw codeError('state_invalid', 'Invalid private connection identity.');
    this.directory = path.join(root, 'activity', connectionId);
  }
  private file(id: string) {
    if (!idPattern.test(id)) throw codeError('state_invalid', 'Invalid operation identifier.');
    return path.join(this.directory, id + '.record');
  }
  load(previous?: Journal): Promise<void> {
    if (this.loaded) return this.loaded;
    const active = Journal.active.get(this.directory)?.journal;
    const live = active || (previous?.entries().some(entry => !entry.ended) ? previous : undefined);
    if (live?.loaded && live.directory === this.directory) {
      // Share only history and serialization. Each Project keeps its own
      // event listener, generation, permissions and transport lifetime.
      this.data = live.data;
      this.records = live.records;
      this.writes = live.writes;
      this.loaded = live.loaded;
    } else this.loaded = this.withDisk(() => this.read());
    return this.loaded;
  }
  private retain() {
    const lease = Journal.active.get(this.directory) || {journal:this, users:0};
    if (lease.journal.writes !== this.writes) return;
    ++lease.users;
    Journal.active.set(this.directory,lease);
    return () => { if (--lease.users === 0) Journal.active.delete(this.directory); };
  }
  // A row may temporarily disappear from the configuration while an already
  // dispatched transfer is waiting for its reply. Keep the receipt live until
  // those tasks finish, without retaining their results or delaying reload.
  retainUntilSettled(tasks: ReadonlySet<Promise<unknown>>) {
    if (!tasks.size || !this.loaded) return;
    const release = this.retain();
    if (!release) return;
    let remaining = tasks.size;
    const settled = () => { if (--remaining === 0) release(); };
    for (const task of tasks) task.then(settled, settled);
  }
  private withDisk(work: () => Promise<void>): Promise<void> {
    const release = this.retain();
    if (!release) return Promise.reject(codeError('state_unavailable','Activity is being updated. Reopen this project.'));
    return this.writes.run(work).finally(release);
  }
  private async read() {
    let names: string[];
    try { names = await fs.promises.readdir(this.directory); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const name of names) {
      if (!/^[\da-f-]{36}\.record$/i.test(name)) continue;
      const id = name.slice(0, -7);
      const entry = await this.records.read(this.file(id));
      if (!entry || entry.connectionId !== this.connectionId || entry.operationId !== id ||
        !Array.isArray(entry.items) || !Number.isFinite(entry.time)) {
        throw codeError('state_invalid', 'Activity could not be verified. Inspect private storage before sending changes.');
      }
      const activeTransaction = entry.transactionOpen;
      if (activeTransaction) {
        delete entry.transactionOpen;
        entry.verifyPreviousChanges = true;
        entry.warning ??= 'transaction_interrupted';
      }
      if (entry.status === 'pending') {
        for (const item of entry.items) {
          if (item.state === 'sending') item.state = 'unknown';
          if (item.backupId && item.backupPending === undefined) item.backupPending = true;
        }
        const confirmed = entry.items.filter(item => item.state === 'confirmed').length;
        const missingOutcome = confirmed > 0 && ((entry.action.startsWith('ssh_') && entry.exitCode === undefined) ||
          (entry.action.startsWith('db_') && !entry.transactionState));
        entry.status = missingOutcome || entry.items.some(item => item.state === 'unknown') ? 'unknown'
          : entry.exitCode !== undefined && entry.exitCode !== 0 ? 'failed'
          : entry.items.some(item => item.state === 'conflict') ? 'conflict'
            : confirmed > 0 ? (confirmed === entry.items.length ? 'completed' : 'partial') : 'cancelled';
        // Even a confirmed last step can lose the response before the group
        // is closed. Retain the original receipt until the owner reviews it.
        entry.interrupted = true;
        if (entry.transactionState === 'active' || entry.transactionState === 'unknown') entry.verifyPreviousChanges = true;
        entry.ended = Date.now();
        delete entry.phase;
        await this.records.write(this.file(id), entry);
      } else if (activeTransaction) await this.records.write(this.file(id),entry);
      this.data.set(id, entry);
    }
    for (const name of names) {
      const part = /^([\da-f-]{36})\.record\.(0|[1-9]\d{0,8})\.items$/i.exec(name);
      if (part) await this.records.cleanUnused(this.file(part[1]), Number(part[2]));
      if (name.endsWith('.tmp')) await this.records.cleanTemporary(path.join(this.directory,name),this.connectionId,this.data);
    }
    await this.prune(100);
  }
  entries(): Entry[] {
    return [...this.data.values()].sort((a, b) => b.time - a.time);
  }
  private async prune(keep: number) {
    for (const entry of this.entries().filter(e => !e.transactionOpen && !needsReview(e)).slice(keep)) {
      await fs.promises.unlink(this.file(entry.operationId)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      await this.records.removePages(this.file(entry.operationId));
      this.data.delete(entry.operationId);
    }
  }
  async save(entry: Entry, index?: number): Promise<void> {
    await this.load();
    return this.withDisk(async () => {
      if (entry.connectionId !== this.connectionId) throw codeError('state_invalid', 'Wrong Activity destination.');
      await this.records.write(this.file(entry.operationId), entry, index);
      this.data.set(entry.operationId, entry);
      if (entry.ended && this.data.size > 100) await this.prune(100);
      this.changed(entry);
    });
  }
  async clearCompleted(): Promise<void> {
    await this.load();
    await this.withDisk(() => this.prune(0));
    this.changed();
  }
  async review(id: string): Promise<void> {
    const entry = this.data.get(id);
    if (!entry || !entry.ended || entry.status === 'pending' || entry.transactionOpen) return;
    await this.save({ ...entry, reviewed: true });
  }
  /** Called after verifying one specific protected copy, before releasing it.
   * A failure of the final review write must allow a safe, scoped retry. */
  async beginRelease(id:string,backupId:string) {
    const entry = this.data.get(id);
    if (!entry?.ended || entry.reviewed || !entry.items.some(item=>item.backupId===backupId)) {
      throw codeError('state_invalid','Review the current Activity record before releasing a copy.');
    }
    await this.save({...entry,items:entry.items.map(item=>item.backupId===backupId ? {...item,releaseStarted:true} : item)});
  }
  /** IDs are Activity operation IDs only. Never persist a live transaction handle. */
  async closeTransaction(operations: Iterable<string>, verifiedEnd: boolean) {
    await this.withDisk(async()=>{
      for (const id of operations) {
        const entry = this.data.get(id);
        if (!entry?.transactionOpen) continue;
        delete entry.transactionOpen;
        if (!verifiedEnd) {
          entry.verifyPreviousChanges = true;
          entry.warning ??= 'transaction_interrupted';
        }
        try { await this.records.write(this.file(id),entry); }
        catch {
          // A still-open marker on disk will require review on startup.
          entry.warning = 'activity_write_failed';
          entry.verifyPreviousChanges = true;
        }
        this.changed(entry);
      }
      if (this.data.size > 100) await this.prune(100).catch(()=>undefined);
    });
  }
  flush() { return this.writes.flush(); }
}

export class Trace {
  readonly entry: Entry;
  private indices = new Map<string, number>();
  private writes = new SerialWrites();
  private started = false;
  constructor(private journal: Journal, target: TraceTarget, source: Source, action: string,
    readonly guard: () => void, ids: {operationId?: string; requestId?: string} = {}, paths: string[] = []) {
    if (!/^[a-zA-Z0-9._ →-]{1,80}$/.test(action) || (ids.requestId && !idPattern.test(ids.requestId))) {
      throw codeError('invalid_request', 'An operation requires a safe action and request identifier.');
    }
    // Copy only non-sensitive target fields. Neither a transport nor a request is serializable here.
    this.entry = {
      connectionId: target.connectionId, targetId: target.targetId, profile: target.profile && safePath(target.profile),
      environment: target.environment, operationId: ids.operationId || randomUUID(), requestId: ids.requestId,
      time: Date.now(), action, source, status: 'pending', items: [],
    };
    for (const file of paths) this.itemIndex(file);
  }
  private itemIndex(file:string, destination?:string) {
    // Display paths can be identical after redaction or truncation. Keep the
    // exact lookup key only in this operation, never in the durable entry.
    const existing = this.indices.get(file);
    if (existing !== undefined) return existing;
    const index = this.entry.items.length;
    this.entry.items.push({path:safePath(file),state:'not_sent',...(destination?{destination:safePath(destination)}:{})});
    this.indices.set(file,index);
    return index;
  }
  async start() {
    this.guard();
    await this.writes.run(async () => {
      if (this.started) return;
      await this.journal.save(this.entry);
      this.started = true;
    });
    this.guard();
  }
  async plan(paths: {path:string;destination?:string}[]) {
    this.guard();
    await this.writes.run(async()=>{
      const previous = this.entry.items.length;
      for (const {path,destination} of paths) this.itemIndex(path,destination);
      const added = this.entry.items.length - previous;
      if (added || !this.started) await this.journal.save(this.entry,added===1?previous:undefined);
      this.started=true;
    });
    this.guard();
  }
  async phase(phase:Entry['phase']) {
    await this.writes.run(async()=>{
      if (!this.started || this.entry.ended) return;
      this.entry.phase=phase;
      await this.journal.save(this.entry);
    });
  }
  /** Persist the link before the catalog pins a copy. A pin on its own
   * conveys nothing about whether the destination has been changed. */
  async holdBackup(file: string, backupId: string): Promise<void> {
    this.guard();
    await this.writes.run(async () => {
      const index = this.itemIndex(file);
      const item = this.entry.items[index];
      if (!idPattern.test(backupId) || this.entry.ended || item.backupPending) {
        throw codeError('state_unavailable', 'Check the backup and its operation in Activity before proceeding.');
      }
      const previous = {...item};
      item.backupId = backupId;
      item.backupPending = true;
      try {
        await this.journal.save(this.entry,index);
        this.started = true;
      } catch {
        item.backupId = previous.backupId;
        item.backupPending = previous.backupPending;
        throw codeError('state_unavailable', 'Cannot record this backup safely. Check free space and storage permissions.');
      }
    });
    this.guard();
  }
  backupFinished(file: string, backupId: string, notRegistered = false): void {
    const index = this.indices.get(file);
    const item = index !== undefined && this.entry.items[index];
    if (!item || item.backupId !== backupId) return;
    if (notRegistered) {
      delete item.backupId;
      delete item.backupPending;
    } else item.backupPending = false;
  }
  async mark(file: string, state: Step, sha256?: string, backupId?: string) {
    if (state === 'sending') this.guard();
    await this.writes.run(async () => {
      const index = this.itemIndex(file);
      const item = this.entry.items[index];
      item.state = state;
      if (state==='confirmed' && this.entry.transactionState==='active') this.entry.transactionOpen = true;
      if (sha256 && /^[\da-f]{64}$/i.test(sha256)) item.sha256 = sha256;
      if (backupId && idPattern.test(backupId)) item.backupId = backupId;
      try {
        await this.journal.save(this.entry,index);
        this.started = true;
      } catch (error) {
        if (state === 'sending') {
          item.state = 'not_sent';
          throw codeError('state_unavailable', 'Cannot record this change safely. Check free space and storage permissions.');
        }
        // A confirmed effect must never be resubmitted because a local update failed.
        this.entry.warning = 'activity_write_failed';
      }
    });
    if (state === 'sending') {
      try { this.guard(); }
      catch (error) { await this.mark(file,'refused'); throw error; }
    }
  }
  async finish(outcome: Outcome) {
    await this.writes.run(async () => {
      if (!this.started || this.entry.ended) return;
      const { items } = this.entry;
      for (const item of items) if (item.state === 'sending') item.state = 'unknown';
      if (outcome === 'completed' && this.entry.source !== 'AI') {
        if (items.some(item=>item.state==='conflict')) outcome = 'conflict';
        else if (items.some(item=>item.state==='not_sent')) outcome = 'cancelled';
      }
      this.entry.status = items.some(item => item.state === 'unknown') ? 'unknown'
        : (outcome === 'failed' || outcome === 'cancelled') && items.length > 1 &&
          items.some(item => item.state === 'confirmed') ? 'partial' : outcome;
      this.entry.ended = Date.now();
      delete this.entry.phase;
      try { await this.journal.save(this.entry); }
      catch { this.entry.warning = 'activity_write_failed'; }
    });
  }
}
const traces = new AsyncLocalStorage<Trace>();
export const currentTrace = () => traces.getStore();
export function withTrace<T>(trace: Trace, task: () => Promise<T>): Promise<T> {
  return traces.run(trace, task);
}
export async function beforeChange(remotePath: string, sha256?: string, backupId?: string): Promise<void> {
  await currentTrace()?.mark(remotePath, 'sending', sha256, backupId);
}
export async function changeConfirmed(remotePath: string, sha256?: string): Promise<void> {
  await currentTrace()?.mark(remotePath, 'confirmed', sha256);
}
export async function changeRejected(remotePath: string): Promise<void> {
  await currentTrace()?.mark(remotePath, 'refused');
}
