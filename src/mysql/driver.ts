import { readFile, stat } from 'fs/promises';
import { isIP } from 'net';
import { isAbsolute } from 'path';
import { Duplex } from 'stream';
import { EventEmitter } from 'events';
import { createConnection, Connection, PrepareStatementInfo, Query, SslOptions } from 'mysql2';
import type { Project } from '../access/project';
import type { Database } from '../access/state';
import type SSHClient from '../core/remote-client/sshClient';
import { OperationError } from '../mcp/operationContext';
import { RedactionScope } from '../security/redaction';
import { databaseLoopback, databaseSecret } from './settings';
import { packetLimit, ResultPages } from './results';

type Wire = Duplex & {close():void};
// mysql2 3.27 exposes these protocol fields at runtime but omits their types.
type Native = Connection & {serverStatus:number; stream:Duplex};
type Prepared = PrepareStatementInfo & {parameterCount:number};
export interface Control {
  signal: AbortSignal;
  check(): void;
}

/** Never propagate an error object from mysql2. It embeds the SQL and often data. */
export class DriverFault extends Error {
  constructor(readonly code: string, readonly refused = false) { super(code); }
  static from(cause:any) {
    if (cause instanceof DriverFault) return cause;
    const code = typeof cause?.code === 'string' && /^[A-Z0-9_]{2,64}$/.test(cause.code)
      ? cause.code : 'DB_CONNECTION_LOST';
    return new DriverFault(code,!cause?.fatal && Number.isInteger(cause?.errno) && typeof cause.sqlState === 'string');
  }
}

function unavailable() {
  return new OperationError('db_transport_unavailable',
    'This database needs an allowed SSH TCP forward. A server CLI, if installed, is a separate option.', 'blocked');
}

export function validateTransport(db: Database) {
  if (!db.host || db.host.startsWith('/') || db.host.includes('\\') || /\p{Cc}/u.test(db.host) ||
      !Number.isInteger(db.port) || db.port < 1 || db.port > 65535) throw unavailable();
  if (!db.tls && !databaseLoopback(db.host)) {
    throw new OperationError('db_tls_required','Enable verified TLS for a separate database host.','blocked');
  }
  if (db.tls && isIP(db.host)) {
    throw new OperationError('db_tls_name_required','Choose the database DNS name covered by its TLS certificate.','blocked');
  }
}

async function tlsOptions(db: Database, signal: AbortSignal): Promise<SslOptions | undefined> {
  if (!db.tls) return;
  let ca: Buffer | undefined;
  if (db.caPath) {
    try {
      if (!isAbsolute(db.caPath) || /^[\\/]{2}/.test(db.caPath)) throw new Error();
      const file = await stat(db.caPath);
      if (!file.isFile() || !file.size || file.size > packetLimit) throw new Error();
      ca = await readFile(db.caPath,{signal});
    } catch {
      throw new OperationError('db_ca_unavailable','Check the local database CA certificate and file permissions.','blocked');
    }
  }
  return {ca, minVersion:'TLSv1.2', rejectUnauthorized:true, verifyIdentity:true};
}

function closeWire(wire: Wire) {
  wire.resume();
  try { wire.close(); } catch { wire.destroy(); }
}

async function openWire(ssh: SSHClient, db: Database, control: Control): Promise<Wire> {
  control.check();
  return new Promise<Wire>((resolve,reject) => {
    const cancel = () => reject(new DriverFault('DB_INTERRUPTED'));
    control.signal.addEventListener('abort',cancel,{once:true});
    ssh.forward(db.host,db.port,control.check).then(wire => {
      if (!(wire instanceof Duplex) || typeof (wire as Wire).close !== 'function') {
        wire?.destroy?.();
        reject(unavailable());
        return;
      }
      if (control.signal.aborted) {
        closeWire(wire as Wire);
        cancel();
      } else resolve(wire as Wire);
    },() => reject(unavailable())).finally(() => control.signal.removeEventListener('abort',cancel));
  });
}

export class MysqlSession {
  private pending?: (fault:DriverFault) => void;
  private closed = false;
  onClose?: () => void;

  private constructor(
    private readonly driver: Native,
    private readonly wire: Wire,
    private readonly secrets: RedactionScope
  ) {
    driver.on('error',error => this.close(DriverFault.from(error)));
    driver.once('end',() => this.close());
    wire.once('close',() => this.close());
  }

  static async connect(project:Project, db:Database, ssh:SSHClient, control:Control) {
    validateTransport(db);
    control.check();
    const password = await project.secretStorage.get(databaseSecret(project,db)).then(value=>value,()=>undefined);
    if (password === undefined) {
      throw new OperationError('db_credentials_required','Save the database password in Manage Database Connections.','blocked');
    }
    const ssl = await tlsOptions(db,control.signal);
    control.check();
    const wire = await openWire(ssh,db,control);
    const secrets = new RedactionScope();
    let session: MysqlSession | undefined;
    try {
      control.check();
      secrets.register(password);
      // The stream is mandatory. Never pass arbitrary connection options or
      // let mysql2 construct a TCP socket as a fallback.
      const driver = createConnection({
        stream:wire, host:db.host, port:db.port, user:db.username, password, database:db.schema, ssl,
        flags:['-LOCAL_FILES','PS_MULTI_RESULTS'], multipleStatements:false, pipelining:false,
        rowsAsArray:true, dateStrings:true, timezone:'Z', supportBigNumbers:true, bigNumberStrings:true,
        decimalNumbers:false, jsonStrings:true, disableEval:true, charset:'UTF8MB4_UNICODE_CI',
        maxAllowedPacket:packetLimit, connectTimeout:15_000, enableKeepAlive:false,
      }) as Native;
      session = new MysqlSession(driver,wire,secrets);
      await session.perform<void>(control,done => driver.connect(error=>done(error)));
      if (ssl && (!(driver.stream as any).encrypted || !(driver.stream as any).authorized)) {
        throw new DriverFault('HANDSHAKE_SSL_ERROR');
      }
      await session.inspect("SET SESSION time_zone = '+00:00', innodb_lock_wait_timeout = 15, lock_wait_timeout = 15",control);
      return session;
    } catch (error) {
      if (session) session.close();
      else { closeWire(wire); secrets.dispose(); }
      control.check();
      if (error instanceof OperationError) throw error;
      const code = DriverFault.from(error).code;
      if (code === 'HANDSHAKE_SSL_ERROR' || code === 'HANDSHAKE_NO_SSL_SUPPORT') {
        throw new OperationError('db_tls_failed','Verify TLS, the database DNS name and its trusted certificate authority.','failed');
      }
      if (code === 'ER_ACCESS_DENIED_ERROR' || code === 'ER_DBACCESS_DENIED_ERROR') {
        throw new OperationError('db_authentication_failed','Check the saved database account, password and schema permissions.','failed');
      }
      throw new OperationError('db_connection_failed','The database did not accept a session. Check the selected database and transport.','failed');
    }
  }

  get live() { return !this.closed; }
  get status(): number { return this.driver.serverStatus; }

  close(fault = new DriverFault('DB_CONNECTION_LOST')) {
    if (this.closed) return;
    this.closed = true;
    this.pending?.(fault);
    this.secrets.dispose();
    // Closing a local stream is not evidence that the remote SQL stopped.
    try { this.driver.destroy(); } catch { /* Continue with the underlying channel. */ }
    if (this.driver.stream !== this.wire) this.driver.stream.destroy();
    closeWire(this.wire);
    this.onClose?.();
  }

  /** One command at a time. Fatal connection errors need not reach the query emitter. */
  private perform<T>(control: Control, start:(done:(error?:unknown, value?:T)=>void)=>void): Promise<T> {
    control.check();
    if (control.signal.aborted) throw new DriverFault('DB_INTERRUPTED');
    if (this.closed || this.pending) throw new DriverFault('DB_SESSION_UNAVAILABLE');
    return new Promise<T>((resolve,reject) => {
      const stop = () => this.close(new DriverFault('DB_INTERRUPTED'));
      let complete = false;
      const done = (error?:unknown, value?:T) => {
        if (complete) return;
        complete = true;
        this.pending = undefined;
        control.signal.removeEventListener('abort',stop);
        if (error) reject(DriverFault.from(error));
        else resolve(value!);
      };
      this.pending = error => done(error);
      control.signal.addEventListener('abort',stop,{once:true});
      try { start(done); } catch (error) { done(error); }
    });
  }

  /** Only fixed extension-owned session and privilege checks go through here. */
  async inspect(sql:string, control:Control) {
    const rows: unknown[][] = [];
    let size = 0;
    await this.perform<void>(control,done=>{
      this.driver.query(sql).on('result',value => {
        if (!Array.isArray(value)) return;
        size += Buffer.byteLength(JSON.stringify(value));
        if (rows.length >= 128 || size > 128*1024) this.close(new DriverFault('DB_METADATA_LIMIT'));
        else rows.push(value);
      }).on('error',error=>done(error)).on('end',()=>done());
    });
    control.check();
    return rows;
  }

  async prepare(sql:string, values:unknown[], control:Control) {
    let statement: Prepared | undefined;
    if (values.length) {
      statement = await this.perform<Prepared>(control,done=>{
        this.driver.prepare(sql,(error,record)=>done(error,record as Prepared));
      });
      if (statement.parameterCount !== values.length) {
        statement.close();
        throw new DriverFault('DB_BIND_COUNT',true);
      }
    }
    const dispatch = (): Query => statement ? statement.execute(values) : this.driver.query(sql);
    return {
      execute: async () => {
        const pages = new ResultPages();
        await this.perform<void>(control,done=>{
          const query: EventEmitter = dispatch();
          let sets = 0, columns = 0;
          // mysql2 retains raw metadata until the command ends, even in
          // event mode. Bound pathological multi-result procedures as well.
          query.on('fields',fields=>{
            columns += fields?.length ?? 0;
            if (++sets > 512 || columns > 8192) this.close(new DriverFault('DB_RESULT_METADATA_LIMIT'));
            else pages.fields(fields);
          }).on('result',pages.result)
            .on('error',error=>done(error)).on('end',()=>done());
        });
        return pages;
      },
      close: () => { if (!this.closed) statement?.close(); },
    };
  }
}
