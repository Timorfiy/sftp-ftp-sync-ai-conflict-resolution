import { AsyncResource } from 'async_hooks';
import { activeScope } from '../access/scope';
import { checkFileDispatch } from '../core/fs/dispatch';

/**
 * Account for public SFTP operations only. Keeping the proxy as the receiver also
 * covers open/close calls made by ssh2's streams, readdir and readFile.
 */
const requests = new Set([
  'open', 'opendir', 'close', 'read', 'write', 'readdir', 'readFile', 'writeFile',
  'appendFile', 'stat', 'lstat', 'fstat', 'setstat', 'fsetstat', 'mkdir', 'rmdir',
  'symlink', 'readlink', 'realpath', 'unlink', 'rename', 'chmod', 'fchmod',
  'chown', 'fchown', 'utimes', 'futimes', 'fastGet', 'fastPut',
]);
const dispatches = new Set(['open', 'rename', 'ext_openssh_rename', 'mkdir', 'unlink', 'rmdir']);

type Callback = (error?: Error | null, ...values: any[]) => void;

function unavailable() {
  return Object.assign(new Error('The SFTP channel is closed.'), {code: 'sftp_channel_closed'});
}

export class SftpSession {
  readonly api: any;
  readonly limit: number;
  private handles = new Set<Buffer>();
  private opening = 0;
  private pending = 0;
  private queue: Array<() => void> = [];
  private closed = false;

  constructor(
    private readonly raw: any,
    limit: boolean | number | undefined,
    private readonly valid: () => boolean
  ) {
    this.limit = limit === true ? 222 :
      typeof limit === 'number' ? Math.max(127, Math.floor(limit)) : Infinity;
    this.api = new Proxy(raw, {
      get: (target, key, receiver) => {
        const method = Reflect.get(target, key, receiver);
        if (typeof key !== 'string' || typeof method !== 'function' ||
            (!requests.has(key) && !key.startsWith('ext_'))) return method;
        return (...args: any[]) => this.invoke(key, method, args);
      },
    });
    raw.once('close', () => this.dispose());
    // Pending requests also receive their own error from ssh2.
    raw.on('error', () => { if (!this.closed) this.end(); });
  }

  get inUse() {
    return this.pending !== 0 || this.handles.size !== 0 || this.queue.length !== 0;
  }

  get isClosed() {
    return this.closed;
  }

  private invoke(name: string, method: (...args: any[]) => any, args: any[]) {
    // ssh2 dispatches callbacks from the socket's context, which may have
    // belonged to a different request at login. Preserve this caller instead.
    const callback: Callback = typeof args[args.length - 1] === 'function'
      ? AsyncResource.bind(args.pop()) : () => {};
    const scope = activeScope();
    const opening = name === 'open' || name === 'opendir';
    if (name !== 'close') {
      try {
        scope?.check();
        if (dispatches.has(name)) checkFileDispatch();
      }
      catch (error) {
        queueMicrotask(() => callback(error as Error));
        return;
      }
    }
    if (this.closed || !this.valid()) {
      queueMicrotask(() => callback(unavailable()));
      return;
    }
    if (opening && this.handles.size + this.opening >= this.limit) {
      const resume = AsyncResource.bind(() => {
        scope?.signal.removeEventListener('abort', cancel);
        this.invoke(name, method, [...args, callback]);
      });
      const cancel = () => {
        const index = this.queue.indexOf(resume);
        if (index >= 0) this.queue.splice(index, 1);
        queueMicrotask(() => callback(unavailable()));
      };
      if (scope?.signal.aborted) return cancel();
      scope?.signal.addEventListener('abort', cancel, {once:true});
      this.queue.push(resume);
      return;
    }

    ++this.pending;
    if (opening) ++this.opening;
    let done = false;
    const finish: Callback = (error, ...values) => {
      if (done) return;
      done = true;
      --this.pending;
      if (opening) {
        --this.opening;
        if (!error && !this.closed) this.handles.add(values[0]);
      }
      if (name === 'close') this.handles.delete(args[0]);
      if ((opening || name === 'close') && this.queue.length) {
        queueMicrotask(() => this.pump());
      }
      if (this.closed && !error) callback(unavailable());
      else callback(error, ...values);
    };
    try {
      return Reflect.apply(method, this.api, [...args, finish]);
    } catch (error) {
      if (done) throw error;
      finish(error as Error);
    }
  }

  private pump() {
    while (this.queue.length && this.opening + this.handles.size < this.limit) {
      this.queue.shift()!();
    }
  }

  dispose() {
    if (this.closed) return;
    this.closed = true;
    this.handles.clear();
    for (const cancel of this.queue.splice(0)) cancel();
  }

  end() {
    this.dispose();
    this.raw.end();
  }
}
