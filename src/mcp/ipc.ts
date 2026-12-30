import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import { TextDecoder } from 'util';
import { z } from 'zod';
import { OperationError, ToolData } from './operationContext';
import { MAX_IPC, validateCall } from './tools';

export const VERSION = 2 as const;
const METHODS = ['invoke','discover','cancel','pages'] as const;
const nonce = () => randomBytes(32).toString('hex');
const secret = z.string().regex(/^[a-f0-9]{64}$/);
export const addressSchema = z.strictObject({ version:z.literal(VERSION), instance:z.string().uuid() });
export const launchSchema = addressSchema.extend({ key:secret });
export type Address = z.infer<typeof addressSchema>;
export type Launch = z.infer<typeof launchSchema>;
export type Channel = 'builtin' | 'external';
export interface Exchange {
  readonly owner: string;
  readonly channel: Channel;
  readonly signal: AbortSignal;
  /** Settles after this call's last access check and local write attempt. */
  readonly replied?: Promise<void>;
  check(): void;
}
export interface Delivery {
  data: ToolData;
  /** Final live authorization check, immediately before writing bytes. */
  check?: () => void;
}
export type Invoke = (exchange: Exchange, tool: string, input: ToolData) => Promise<Delivery>;
const hello = addressSchema.extend({ channel:z.enum(['builtin','external']), client:secret });
const call = z.strictObject({ instance:z.string().uuid(), sequence:z.number().int().positive(),
  name:z.string().min(1).max(64), input:z.record(z.string(),z.unknown()) });
const restart = () => new OperationError('protocol_mismatch','Restart your MCP connection in the editor.', 'blocked');
const revoked = () => new OperationError('session_revoked','This editor exchange has closed. Refresh project access.', 'blocked');

export function rejected(error: unknown): ToolData {
  const safe = error instanceof OperationError ? error :
    new OperationError('unavailable','The editor could not complete this request. Check the connection in Activity.', 'blocked');
  return {ok:false,terminal:true,status:safe.status,
    ...(safe.result ? {result:safe.result} : {}),
    error:{code:safe.code,message:safe.message,nextStep:safe.nextStep ||
      (safe.status === 'unknown' ? 'Verify the actual effect before any new request.' : 'Review get_capabilities and get_documentation.')}};
}

function parent() {
  // A fixed short location avoids Darwin's small socket-name limit and varying client TMPDIRs.
  return path.join('/tmp','sftp-sync-' + process.getuid!());
}
function checkDirectory(dir: string) {
  const stat = fs.lstatSync(dir);
  if (!stat.isDirectory() || stat.isSymbolicLink() || stat.uid !== process.getuid!() || (stat.mode & 0o077)) {
    throw new OperationError('ipc_permissions','Use a private IPC directory owned by this user.', 'blocked');
  }
}
export function pipeName(id: string) {
  if (!z.string().uuid().safeParse(id).success) throw restart();
  if (process.platform === 'win32') return '\\\\.\\pipe\\sftp-sync-' + id;
  const dir = parent();
  checkDirectory(dir);
  const name = path.join(dir,id + '.sock');
  if (Buffer.byteLength(name) > 100) throw restart();
  return name;
}

/** Bounded byte frames. Unauthenticated sockets can only send a small handshake. */
function readFrames(socket: net.Socket, limit: () => number, onMessage: (value: ToolData) => void) {
  const decoder = new TextDecoder('utf-8',{fatal:true});
  let chunks: Buffer[] = [];
  let size = 0;
  socket.on('data',(data: Buffer) => {
    try {
      let start = 0;
      while (start < data.length) {
        const end = data.indexOf(10,start);
        const part = data.subarray(start, end === -1 ? data.length : end);
        size += part.length;
        if (size > limit()) {
          socket.destroy();
          return;
        }
        if (part.length) chunks.push(part);
        if (end === -1) return;
        const frame = JSON.parse(decoder.decode(chunks.length === 1 ? chunks[0] : Buffer.concat(chunks,size)));
        chunks = [];
        size = 0;
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw restart();
        onMessage(frame);
        if (socket.destroyed || socket.writableEnded) return;
        start = end + 1;
      }
    } catch { socket.destroy(); }
  });
}
function frame(payload: unknown) {
  const value = JSON.stringify(payload);
  if (Buffer.byteLength(value) > MAX_IPC) throw new OperationError('message_too_large',
    'The serialized request or result exceeds 4 MiB. Use smaller pages or text changes.', 'blocked');
  return value + '\n';
}
function proof(key: string, role: string, init: z.infer<typeof hello>, challenge: string) {
  return createHmac('sha256',Buffer.from(key,'hex'))
    .update(JSON.stringify([VERSION,role,init.instance,init.channel,init.client,challenge,METHODS])).digest('hex');
}
function matches(expected: string, supplied: unknown) {
  return typeof supplied === 'string' && secret.safeParse(supplied).success &&
    timingSafeEqual(Buffer.from(expected,'hex'),Buffer.from(supplied,'hex'));
}

export async function listen(invoke: Invoke, mismatch: () => void = () => undefined) {
  const instance = randomUUID();
  const address: Address = {version:VERSION,instance};
  const internal = nonce();
  let external: string | undefined;
  let disposed = false;
  const peers = new Map<net.Socket,Channel | undefined>();
  if (process.platform !== 'win32') {
    fs.mkdirSync(parent(),{recursive:true,mode:0o700});
    checkDirectory(parent());
  }
  const filename = pipeName(instance);
  const server = net.createServer(socket => {
    if (disposed || peers.size >= 32) return socket.destroy();
    peers.set(socket,undefined);
    socket.setTimeout(5000,()=>socket.destroy());
    const closing = new AbortController();
    const owner = randomUUID();
    let init: z.infer<typeof hello> | undefined;
    let key: string | undefined;
    let exchange: Exchange | undefined;
    let pending = 0;
    let last = 0;
    const challenge = nonce();
    socket.on('error',()=>socket.destroy());
    socket.once('close',()=>{ peers.delete(socket); closing.abort(); });
    const check = () => {
      if (!exchange || disposed || closing.signal.aborted || socket.destroyed || socket.writableEnded ||
        (exchange.channel === 'external' && (!external || external !== key))) throw revoked();
    };
    const send = (payload: unknown) => {
      if (socket.writableLength > MAX_IPC) return socket.destroy();
      socket.write(frame(payload));
    };
    readFrames(socket,()=>exchange ? MAX_IPC : 2048,message=>{
      if (!init) {
        const parsed = hello.safeParse(message);
        if (!parsed.success || parsed.data.instance !== instance) {
          mismatch();
          return socket.end(frame(rejected(restart())));
        }
        init = parsed.data;
        key = init.channel === 'builtin' ? internal : external;
        if (!key) return socket.end(frame(rejected(revoked())));
        peers.set(socket,init.channel);
        return send({version:VERSION,challenge,proof:proof(key,'host',init,challenge),methods:METHODS});
      }
      if (!exchange) {
        if (!key || (init.channel === 'external' && key !== external) ||
          !matches(proof(key,'client',init,challenge),message.proof)) return socket.destroy();
        exchange={owner,channel:init.channel,signal:closing.signal,check};
        socket.setTimeout(0);
        return send({ready:true,version:VERSION});
      }
      const parsed = call.safeParse(message);
      if (!parsed.success || parsed.data.instance !== instance || parsed.data.sequence !== ++last || pending >= 64) {
        return socket.destroy();
      }
      const {sequence,name,input} = parsed.data;
      ++pending;
      let finishReply!: () => void;
      const active = {...exchange, replied:new Promise<void>(resolve => { finishReply = resolve; })};
      void Promise.resolve().then(async () => {
        check();
        const result = await invoke(active,name,validateCall(name,input));
        check();
        result.check?.();
        send({sequence,data:result.data});
      }).catch(error=>{
        if (!socket.destroyed && !socket.writableEnded) {
          try { send({sequence,data:rejected(error)}); } catch { socket.destroy(); }
        }
      }).finally(()=>{ finishReply(); --pending; });
    });
  });
  await new Promise<void>((resolve,reject)=>{
    server.once('error',reject);
    server.listen(filename,()=>{server.removeListener('error',reject); resolve();});
  });
  server.on('error',()=>{ for (const socket of peers.keys()) socket.destroy(); });
  server.unref();
  return {
    address,
    builtin:{...address,key:internal} as Launch,
    external(enabled: boolean) {
      external = enabled ? nonce() : undefined;
      for (const [peer,channel] of peers) if (channel === 'external') peer.destroy();
      return external;
    },
    close() {
      disposed = true;
      external = undefined;
      for (const peer of peers.keys()) peer.destroy();
      server.close();
    },
  };
}

/** A stdio client owns a different authenticated socket for each live extension window. */
export class Link {
  private socket: net.Socket;
  private sequence = 0;
  private ready: Promise<void>;
  private waiting = new Map<number, {resolve(data:ToolData):void;reject(error:unknown):void;timer:NodeJS.Timeout}>();
  constructor(config: Launch, channel: Channel, onClose: () => void) {
    const {instance,version,key} = launchSchema.parse(config);
    this.address = instance;
    const socket = this.socket = net.connect(pipeName(instance));
    const init = {instance,version,channel,client:nonce()};
    let confirmed = false;
    let answered = false;
    this.ready = new Promise<void>((resolve,reject)=>{
      const timer = setTimeout(()=>socket.destroy(),5000);
      socket.on('error',()=>socket.destroy());
      socket.once('close',()=>{
        clearTimeout(timer);
        reject(revoked());
        for (const waiter of this.waiting.values()) {
          clearTimeout(waiter.timer);
          waiter.reject(revoked());
        }
        this.waiting.clear();
        onClose();
      });
      socket.once('connect',()=>socket.write(frame(init)));
      readFrames(socket,()=>confirmed ? MAX_IPC : 2048,message=>{
        if (!confirmed) {
          if (message.version !== VERSION) {
            reject(message.error?.code === 'session_revoked' ? revoked() : restart());
            return socket.destroy();
          }
          if (!answered) {
            if (!secret.safeParse(message.challenge).success || !matches(proof(key,'host',init,message.challenge),message.proof) ||
                JSON.stringify(message.methods) !== JSON.stringify(METHODS)) return socket.destroy();
            answered = true;
            return socket.write(frame({proof:proof(key,'client',init,message.challenge)}));
          }
          if (message.ready !== true) return socket.destroy();
          confirmed = true;
          clearTimeout(timer);
          return resolve();
        }
        const consumer = this.waiting.get(message.sequence);
        if (!consumer || !message.data || typeof message.data !== 'object') return socket.destroy();
        clearTimeout(consumer.timer);
        this.waiting.delete(message.sequence);
        consumer.resolve(message.data);
      });
    });
    this.ready.catch(()=>undefined);
  }
  readonly address: string;
  async request(name: string, input: ToolData) {
    await this.ready;
    if (this.socket.destroyed || this.socket.writableEnded) throw revoked();
    if (this.waiting.size >= 48 || this.socket.writableLength > MAX_IPC) {
      throw new OperationError('busy','Too many active IPC calls. Wait for a pending operation.', 'blocked');
    }
    const sequence = this.sequence + 1;
    const payload = frame({sequence,instance:this.address,name,input});
    this.sequence = sequence;
    return new Promise<ToolData>((resolve,reject)=>{
      const timer = setTimeout(()=>{
        this.socket.destroy();
        reject(new OperationError('exchange_lost','No acknowledgement. Check Activity before another change.', 'unknown'));
      },135000);
      this.waiting.set(sequence,{resolve,reject,timer});
      this.socket.write(payload);
    });
  }
  close() { this.socket.destroy(); }
}
