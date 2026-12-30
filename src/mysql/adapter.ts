import { randomUUID } from 'crypto';
import type { Project } from '../access/project';
import type { Database } from '../access/state';
import { SerialWrites } from '../access/storage';
import { reserveDiagnostic } from '../access/locks';
import { OperationContext, OperationError, ToolData } from '../mcp/operationContext';
import { Control, DriverFault, MysqlSession, validateTransport } from './driver';
import { approvalDetails, request, Request, verifyReader } from './request';
import { databaseSecret } from './settings';

const idleMs = 10 * 60 * 1000;
const inTransaction = 1;
const autoCommit = 2;

interface Transaction {
  id:string;
  owner:string;
  project:Project;
  generation:number;
  identity:string;
  access:string;
  policy:Database['policy'];
  session:MysqlSession;
  queue:SerialWrites;
  operations:Set<string>;
  timer?:NodeJS.Timeout;
}

const expired = () => new OperationError('transaction_unavailable',
  'This transaction is no longer available. Verify its last outcome before starting new work.','blocked',
  {transactionState:'unknown'});
const revoked = () => new OperationError('session_revoked',
  'Access to this database changed. Check the current connection and permissions.','blocked');
const cancelled = () => new OperationError('cancelled','This action was cancelled before dispatch.','cancelled');

function serverError(fault: DriverFault, result: ToolData) {
  const special: Record<string,[string,string]> = {
    ER_LOCK_DEADLOCK:['db_deadlock','MySQL selected a deadlock victim. Check the reported transaction state.'],
    ER_LOCK_WAIT_TIMEOUT:['db_lock_timeout','A server lock wait expired. Check the transaction state before continuing.'],
    ER_CLIENT_LOCAL_FILES_DISABLED:['local_infile_disabled','The adapter does not transfer local files to MySQL.'],
    ER_NOT_ALLOWED_COMMAND:['local_infile_disabled','This file operation is not allowed.'],
    ER_PARSE_ERROR:['db_syntax','Use a single statement supported by this database server.'],
  };
  const [code,message] = special[fault.code] || ['db_query_rejected',
    'MySQL rejected the statement. Check the SQL, active schema and database permissions.'];
  return new OperationError(code,message,'failed',{...result,mysqlCode:fault.code});
}

function lost(req: Request, error: unknown, timeout: boolean) {
  const oversized = error instanceof DriverFault && error.code === 'ER_NET_PACKET_TOO_LARGE';
  const metadata = error instanceof DriverFault && error.code === 'DB_RESULT_METADATA_LIMIT';
  const commit = req.intent === 'commit';
  const code = commit ? 'commit_unknown' : metadata ? 'db_metadata_limit' : oversized ? 'db_packet_limit' :
    timeout ? 'db_timeout' : 'db_outcome_unknown';
  const message = commit ? 'Commit acknowledgement lost.' : metadata ?
    'The server exceeded the result-set metadata limit. The database connection was closed.' : oversized ?
    'A server packet exceeded 2 MiB. The database connection was closed.' :
    'The server did not confirm the SQL outcome. The statement may have run.';
  return new OperationError(code,message,'unknown',
    {transactionState:'unknown', ...(oversized || metadata ? {truncated:true} : {})},
    'Verify the affected data in a new session before any new change. Do not retry this operation.');
}

function ended(req:Request, priorStatus:number, currentStatus:number): ToolData {
  if (!(priorStatus & inTransaction)) return {transactionState:'none'};
  if (req.intent === 'rollback') return {transactionState:'rolledBack',rolledBack:true};
  const implicit = req.intent === 'ddl' ||
    (req.intent === 'session' && !(priorStatus & autoCommit) && !!(currentStatus & autoCommit));
  if (req.intent === 'commit' || implicit) {
    return {transactionState:'committed',committed:true,verified:false,
      ...(implicit ? {transactionChange:'implicitCommit'} : {})};
  }
  return {transactionState:'unknown',transactionChange:'ended',verifyPreviousChanges:true};
}

function activeState(req:Request, rotate:boolean): ToolData {
  if (!rotate) return {transactionState:'active'};
  return {
    transactionState:'active',
    transactionChange:req.intent === 'begin' ? 'restarted' : req.intent === 'opaque' ? 'boundaryRechecked' : 'chained',
    previousTransactionState:req.intent === 'rollback' ? 'rolledBack' : req.intent === 'opaque' ? 'unknown' : 'committed',
  };
}

// Keep the acknowledgement independent of access to the result pages and transaction handle.
function record(job:OperationContext, state:ToolData, affectedRows?:number) {
  const receipt:ToolData = {transactionState:state.transactionState};
  if (state.transactionChange) receipt.transactionChange = state.transactionChange;
  if (state.previousTransactionState) receipt.previousTransactionState = state.previousTransactionState;
  if (state.verified === false) receipt.verified = false;
  if (state.verifyPreviousChanges || state.previousTransactionState === 'unknown') receipt.verifyPreviousChanges = true;
  if (affectedRows !== undefined) receipt.affectedRows = affectedRows;
  job.recordDatabaseOutcome?.(receipt);
}

// A routine can COMMIT AND CHAIN while the protocol's IN_TRANS bit stays set.
// Compare this session's own statement counters only for indirect execution.
// If the counters cannot prove continuity, use a fresh handle or stop.
async function boundaries(session:MysqlSession, control:Control) {
  try {
    const records = await session.inspect(
      "SHOW SESSION STATUS WHERE Variable_name IN ('Com_begin','Com_commit','Com_rollback'," +
      "'Com_create_table','Com_alter_table','Com_drop_table','Com_truncate','Com_set_option'," +
      "'Com_lock_tables','Com_unlock_tables','Com_xa_commit','Com_xa_rollback')",control);
    const counts = new Map(records.map(([key,value])=>[String(key),String(value)]));
    if (['Com_begin','Com_commit','Com_rollback'].every(name=>counts.has(name))) return counts;
  } catch { /* Missing status privileges cannot establish the previous boundary. */ }
}

async function observedRequest(req:Request, session:MysqlSession, control:Control, before?:Map<string,string>) {
  if (!before || !session.live || control.signal.aborted) return req;
  const after = await boundaries(session,control);
  if (!after || after.size !== before.size) return req;
  const changed = [...after.keys()].filter(name=>after.get(name) !== before.get(name));
  if (!changed.length) return {...req,intent:'other' as const};
  if (changed.length === 1) {
    const count = changed[0];
    if (count === 'Com_commit') return {...req,intent:'commit' as const};
    if (count === 'Com_rollback') return {...req,intent:'rollback' as const};
    if (count === 'Com_begin') return {...req,intent:'begin' as const};
  }
  return req;
}

/** One channel per independent job. Only a live transaction can retain it. */
export class MysqlAdapter {
  private readonly transactions = new Map<string,Transaction>();
  private readonly slots = new Map<AbortController,Project>();
  private disposed = false;

  activeTransactions(p:Project) {
    return [...this.transactions.values()].filter(tx=>tx.project===p).length;
  }

  dispose() {
    this.disposed = true;
    for (const slot of this.slots.keys()) slot.abort();
  }

  private async open(p:Project, db:Database, control:Control, human=false) {
    control.check();
    if (this.disposed) throw revoked();
    if (this.slots.size >= 32 || [...this.slots.values()].filter(owner=>owner===p).length >= 8) {
      throw new OperationError('db_session_limit','Finish an open transaction before starting another database session.','blocked');
    }
    const slot = new AbortController();
    this.slots.set(slot,p);
    const release = p.register('ssh',!human,()=>slot.abort());
    const signal = AbortSignal.any([control.signal,slot.signal]);
    let connection: MysqlSession | undefined;
    const stop = () => connection?.close();
    const cleanup = () => {
      slot.signal.removeEventListener('abort',stop);
      this.slots.delete(slot);
      release();
    };
    slot.signal.addEventListener('abort',stop,{once:true});
    const check = () => {
      control.check();
      if (slot.signal.aborted || this.disposed) throw revoked();
    };
    try {
      const ssh = human ? p.sshClient : await p.openSsh(false);
      check();
      if (!ssh || ssh.isClosed()) throw new OperationError('session_required','Connect SSH in the editor first.','blocked');
      connection = await MysqlSession.connect(p,db,ssh,{signal,check});
      check();
      if (!connection.live) throw new DriverFault('DB_CONNECTION_LOST');
      connection.onClose = cleanup;
      return connection;
    } catch (error) {
      connection?.close();
      cleanup();
      control.check();
      if (error instanceof OperationError) throw error;
      throw new OperationError('db_connection_failed','Check the SSH session, database address and login.');
    }
  }

  /** Human diagnostic. The caller has explicitly signed in to SSH. */
  async test(p:Project, db:Database):Promise<void> {
    if (!p.sshConnected) throw new OperationError('session_required','Connect SSH before testing this database.','blocked');
    validateTransport(db);
    const release = reserveDiagnostic(p);
    if (!release) throw new OperationError('busy','Wait for an active diagnostic before testing this database.','blocked');
    const deadline = new AbortController();
    const timer = setTimeout(()=>deadline.abort(),15_000);
    const guard = p.guard();
    const control = {signal:AbortSignal.any([p.signal,deadline.signal]),check:()=>{
      guard();
      if (deadline.signal.aborted) throw new OperationError('db_timeout','The database test timed out.');
    }};
    let session: MysqlSession | undefined;
    try {
      session = await this.open(p,db,control,true);
      if (db.policy === 'readOnly') await verifyReader(session,control);
      const [row] = await session.inspect('SELECT 1',control);
      if (Number(row?.[0]) !== 1) throw new Error();
    } catch (error) {
      if (error instanceof OperationError) throw error;
      throw new OperationError('db_test_failed','The database did not confirm the test query.');
    } finally {clearTimeout(timer);session?.close();release();}
  }

  private hold(p:Project,db:Database,job:OperationContext,session:MysqlSession):Transaction {
    const tx: Transaction = {
      id:randomUUID(), owner:job.owner, project:p, generation:p.generation, identity:databaseSecret(p,db),
      access:p.sessionId, policy:db.policy, session, queue:new SerialWrites(), operations:new Set(),
    };
    const cleanup = session.onClose!;
    const ownerSignal = job.ownerSignal;
    const lostOwner = () => session.close();
    let release!: () => void;
    // Finish and Switch can wait for an explicit COMMIT or ROLLBACK, even
    // between separate tool invocations. Other projects have no dependency.
    p.track(new Promise<void>(resolve=>{release=resolve;}));
    this.transactions.set(tx.id,tx);
    session.onClose = () => {
      clearTimeout(tx.timer);
      this.transactions.delete(tx.id);
      ownerSignal.removeEventListener('abort',lostOwner);
      cleanup();
      // The channel may close during the COMMIT acknowledgement. Let that
      // statement settle before deciding whether earlier work needs review.
      if (tx.operations.size && p.journal) {
        void tx.queue.run(()=>this.closeReceipts(tx)).then(release,release);
      } else release();
    };
    ownerSignal.addEventListener('abort',lostOwner,{once:true});
    return tx;
  }

  private async closeReceipts(tx: Transaction, outcome = 'unknown') {
    const operations = tx.operations;
    tx.operations = new Set();
    if (operations.size && tx.project.journal) {
      await tx.project.journal.closeTransaction(operations,outcome==='committed' || outcome==='rolledBack');
    }
  }

  private active(tx:Transaction, state:ToolData) {
    if (state.transactionChange) {
      this.transactions.delete(tx.id);
      tx.id = randomUUID();
      this.transactions.set(tx.id,tx);
    }
    clearTimeout(tx.timer);
    tx.timer = setTimeout(()=>tx.session.close(),idleMs);
    tx.timer.unref();
    return {...state,transactionId:tx.id};
  }

  async execute(p:Project,db:Database,input:ToolData,job:OperationContext):Promise<ToolData[]> {
    job.check();
    if (this.disposed || job.ownerSignal.aborted) throw revoked();
    if (db.policy === 'disabled') throw new OperationError('db_disabled','Database access is disabled.','denied');
    validateTransport(db);
    const req = request(db,input);
    const identity = databaseSecret(p,db);
    const check = () => {
      job.check();
      const current = p.policy.databases.find(item=>item.databaseId===db.databaseId);
      if (!current || current.policy !== db.policy || databaseSecret(p,current) !== identity ||
          job.ownerSignal.aborted || this.disposed) throw revoked();
    };
    check();
    if (!req.transactionId) return this.run(p,db,req,job,check);
    const tx = this.transactions.get(req.transactionId);
    if (!tx) throw expired();
    if (tx.project !== p || tx.owner !== job.owner || tx.generation !== p.generation ||
        tx.access !== p.sessionId || tx.identity !== identity || tx.policy !== db.policy) {
      throw new OperationError('not_owned','Use the same database, profile and client exchange that started the transaction.','blocked');
    }
    return new Promise<ToolData[]>((resolve,reject)=>{
      const cancel = () => reject(cancelled());
      job.signal.addEventListener('abort',cancel,{once:true});
      tx.queue.run(async()=>{
        job.signal.removeEventListener('abort',cancel);
        check();
        if (!tx.session.live || tx.id !== req.transactionId) throw expired();
        return this.run(p,db,req,job,check,tx);
      }).then(resolve,reject);
    });
  }

  private async run(p:Project,db:Database,req:Request,job:OperationContext,check:()=>void,tx?:Transaction) {
    if (db.policy === 'askEveryTime') {
      try {
        await job.approve('Run one MySQL statement?',approvalDetails(p,db,req));
      } catch (error) {
        if (!tx) throw error;
        tx.session.close();
        record(job,{transactionState:'unknown',verifyPreviousChanges:true});
        if (error instanceof OperationError) {
          throw new OperationError(error.code,error.message,error.status,
            {transactionState:'unknown',rollbackConfirmed:false},
            'The transaction connection was closed. Verify the effects before new work.');
        }
        throw new OperationError('approval_rejected','SQL was not approved. The transaction connection was closed.',
          'denied',{transactionState:'unknown',rollbackConfirmed:false});
      }
    }
    check();
    if (tx && !tx.session.live) {
      record(job,{transactionState:'unknown',verifyPreviousChanges:true});
      throw expired();
    }
    clearTimeout(tx?.timer);
    const deadline = new AbortController();
    const timer = setTimeout(()=>deadline.abort(),p.policy.timeoutSeconds*1000);
    const control:Control = {
      signal:AbortSignal.any([job.signal,job.ownerSignal,p.signal,deadline.signal]),
      check:()=>{
        check();
        if (deadline.signal.aborted) throw new OperationError('db_timeout','The SQL execution budget expired before dispatch.');
      },
    };
    let session = tx?.session;
    let retained = false;
    let dispatched = false;
    try {
      if (!session) session = await this.open(p,db,control);
      if (db.policy === 'readOnly') await verifyReader(session,control);
      const prior = session.status;
      const before = tx && req.intent === 'opaque' ? await boundaries(session,control) : undefined;
      let prepared: Awaited<ReturnType<MysqlSession['prepare']>>;
      try { prepared = await session.prepare(req.sql,req.values,control); }
      catch (error) {
        control.check();
        if (error instanceof DriverFault && error.refused) {
          if (tx && session.live && (prior & inTransaction)) {
            this.active(tx,activeState(req,false));
            retained = true;
          }
          throw new OperationError('db_parameters_unsupported',
            'Check server support and the number of value placeholders. The statement was not executed.','blocked',
            retained ? {transactionState:'active',transactionId:tx!.id} : {transactionState:'none'});
        }
        throw new OperationError('db_prepare_failed','Preparation did not finish. Check the connection.','blocked',
          {transactionState:tx?'unknown':'none'});
      }
      try {
        await job.beforeSend();
        try {control.check();}
        catch (error) {await job.refused();throw error;}
        if (!session.live) {
          await job.refused();
          throw new OperationError('db_connection_lost','The database connection closed before dispatch.','failed',
            {transactionState:tx?'unknown':'none'});
        }
        let result;
        dispatched = true;
        try {result = await prepared.execute();}
        catch (error) {
          const uncertain = {transactionState:'unknown',verifyPreviousChanges:true};
          if (!(error instanceof DriverFault) || !error.refused) {
            record(job,uncertain);
            throw lost(req,error,deadline.signal.aborted);
          }
          // Persist the refusal before inspecting the connection. In particular,
          // a failed DDL statement may already have committed the previous work.
          const refused = tx ? uncertain : {transactionState:'none'};
          record(job,refused);
          await job.refused();
          if (!tx) throw serverError(error,refused);
          // ERR packets carry no fresh status flags. This constant expression
          // references no table and cannot start another InnoDB transaction.
          try {await session.inspect('SELECT 1',control);}
          catch {throw serverError(error,uncertain);}
          if (session.status & inTransaction) {
            const observed = await observedRequest(req,session,control,before);
            const state = activeState(observed,req.intent === 'opaque' && observed.intent !== 'other');
            // A procedure can finish the previous transaction, start another
            // and then fail. Its new ID must not inherit the previous receipts.
            if (state.transactionChange) await this.closeReceipts(tx,state.previousTransactionState);
            if (!session.live) throw serverError(error,uncertain);
            record(job,state);
            retained = true;
            throw serverError(error,this.active(tx,state));
          }
          const state = error.code === 'ER_LOCK_DEADLOCK' ?
            {transactionState:'rolledBack',rolledBack:true} :
            {...uncertain,transactionChange:'endedAfterError'};
          record(job,state);
          if (state.transactionState==='rolledBack') await this.closeReceipts(tx,state.transactionState);
          throw serverError(error,state);
        }

        const status = session.status;
        const outcome = (statement:Request) => status & inTransaction
          ? activeState(statement,!!tx && ['begin','commit','rollback','opaque'].includes(statement.intent))
          : ended(statement,prior,status);
        let state = outcome(req);
        record(job,state,result.affectedRows);
        await job.confirmed();
        if (before) {
          const observed = await observedRequest(req,session,control,before);
          if (observed !== req) {
            state = outcome(observed);
            record(job,state,result.affectedRows);
          }
        }
        // Resolve indirect COMMIT/ROLLBACK before classifying earlier work.
        if (tx && (!(status & inTransaction) || state.transactionChange)) {
          await this.closeReceipts(tx,state.previousTransactionState ?? state.transactionState);
        }
        if (job.ownerSignal.aborted) throw revoked();
        if (!(status & inTransaction)) return result.finish(state);
        if (!session.live) {
          // Acknowledged COMMIT AND CHAIN can lose the *new* transaction.
          const closed = {...state,transactionState:'unknown',verifyPreviousChanges:true};
          record(job,closed,result.affectedRows);
          throw new OperationError('db_connection_lost',
            'The statement completed but its transaction connection closed. Verify the effects before new work.',
            'unknown',closed);
        }
        const lease = tx || this.hold(p,db,job,session);
        lease.operations.add(job.operationId);
        retained = true;
        return result.finish(this.active(lease,state));
      } finally {prepared.close();}
    } catch (error) {
      if (tx && !dispatched && !retained && error instanceof OperationError && error.status==='cancelled') {
        throw new OperationError(error.code,error.message,error.status,
          {transactionState:'unknown',rollbackConfirmed:false,verifyPreviousChanges:true},
          'The transaction connection was closed. Verify the effects before new work.');
      }
      throw error;
    } finally {
      clearTimeout(timer);
      // Losing an existing transaction while preparing this statement can
      // invalidate earlier work even when this invocation was never sent.
      if (tx && !dispatched && !retained) record(job,{transactionState:'unknown',verifyPreviousChanges:true});
      if (!retained) session?.close();
    }
  }
}
