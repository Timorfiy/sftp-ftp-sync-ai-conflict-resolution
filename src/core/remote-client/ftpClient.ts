import { Client } from 'basic-ftp';
import { checkFileDispatch } from '../fs/dispatch';
import { activeScope, outsideScope } from '../../access/scope';
import { ConnectionOptions, TLSSocket } from 'tls';
import { ftpsOptions } from '../../access/transportOptions';
import RemoteClient, { ConnectOption } from './remoteClient';
import logger from '../../logger';
import { bindFTPNetworkInterface, FTPNetworkBinding } from './ftpNetworkBinding';

class ProtectedClient extends Client {
  // basic-ftp intentionally accepts unsupported optional commands. Neither
  // of these two is optional for an FTPS connection.
  async sendIgnoringError(command: string) {
    const response = await super.sendIgnoringError(command);
    if ((command === 'PBSZ 0' || command === 'PROT P') && response.code !== 200) {
      this.close();
      throw new Error('FTPS data protection was refused. Enable private data transfers on the server.');
    }
    return response;
  }
}

/**
 * basic-ftp does not support concurrent commands on a single control connection.
 * Wrap the client so every method call is queued and executed one at a time.
 */
function createSerializedClient(client: Client, onUse: () => void): Client {
  let queue: Promise<unknown> = Promise.resolve();
  let disposed = false;
  const send = client.ftp.send;
  client.ftp.send = command => {
    if (/^(?:STOR|RNTO|DELE|RMD|MKD|SITE|MFMT) /i.test(command)) {
      try { activeScope()?.check(); checkFileDispatch(); }
      catch (error) {
        client.ftp.closeWithError(error as Error);
        return;
      }
    }
    if (client.ftp.hasTLS && /^(?:STOR|RETR|LIST|MLSD)(?: |$)/i.test(command) &&
      !(client.ftp.dataSocket instanceof TLSSocket)) {
      client.ftp.closeWithError(new Error('FTPS did not establish a protected data socket.'));
      return;
    }
    send.call(client.ftp, command);
  };

  // A control reset before the 150 reply can strand the pending data
  // transfer. Settle that command and release the queue even in this window.
  async function connected(task: () => Promise<unknown>) {
    const socket = client.ftp.socket;
    if (client.closed) throw new Error('FTP client is closed.');
    let interrupt: () => void;
    const lost = new Promise<never>((_, reject) => {
      interrupt = () => reject(new Error('FTP control socket closed during command.'));
      socket.once('error', interrupt).once('end', interrupt).once('close', interrupt);
    });
    try { return await Promise.race([task(), lost]); }
    finally {
      socket.removeListener('error', interrupt!).removeListener('end', interrupt!).removeListener('close', interrupt!);
    }
  }

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(
      () => task(),
      () => task()
    );
    queue = next.then(
      () => {},
      () => {}
    );
    return next;
  };

  return new Proxy(client, {
    get(target, prop) {
      const value = target[prop];
      // Disposal is also the emergency stop. Never put it behind a stalled
      // transfer, and let connected() reject the remaining queued commands.
      if (prop === 'close') return () => {
        disposed = true;
        target.close();
      };
      if (typeof value === 'function') {
        return function (...args: any[]) {
          const task = async () => {
            try {
              if (disposed) throw new Error('FTP client is closed.');
              activeScope()?.check();
              // basic-ftp changes CWD in ensureDir. Restore it within the same
              // serialized command so relative remotePath stays login-relative.
              if (prop === 'ensureDir') {
                const cwd = await target.pwd();
                try { return await value.apply(target, args); }
                finally { if (!target.closed) await target.cd(cwd); }
              }
              return await value.apply(target, args);
            } finally { onUse(); }
          };
          return enqueue(() => prop === 'access' ? task() : connected(task));
        };
      }
      return value;
    },
  }) as Client;
}

export default class FTPClient extends RemoteClient {
  private _keepaliveTimer?: ReturnType<typeof setInterval>;
  private _onDisconnectedCb?: (reason: string) => void;
  private _socket?: Client['ftp']['socket'];
  private _lastUse = Date.now();
  private _probe?: Promise<void>;
  private _networkBinding?: FTPNetworkBinding;

  _initClient() {
    const client = new ProtectedClient(this._option.connectTimeout ?? 10000);
    return createSerializedClient(client, () => {
      this._lastUse = Date.now();
      // basic-ftp can close internally and detach socket listeners on a
      // timeout. Check its public closed flag as the command settles too.
      if (this._socket && client.closed) this._lost(this._socket, 'closed');
    });
  }

  _hasProvideAuth(connectOption: ConnectOption) {
    return connectOption.password != undefined;
  }

  isClosed() {
    return this._client.closed || !!(this._networkBinding && !this._networkBinding.isAvailable());
  }

  onDisconnected(cb: (reason: string) => void) {
    this._onDisconnectedCb = cb;
  }

  // Only on demand. A half-open idle socket may still report closed=false.
  checkReuse(): Promise<void> | undefined {
    if (!this._probe && Date.now() - this._lastUse >= 15_000) {
      this._probe = (this._client as Client).pwd().then(() => undefined)
        .finally(() => { this._probe = undefined; });
    }
    return this._probe;
  }

  async _doConnect(connectOption: ConnectOption): Promise<void> {
    const client = this._client as Client;
    this._socket = undefined;
    this._networkBinding?.dispose();
    this._networkBinding = undefined;
    if (connectOption.networkInterface) {
      this._networkBinding = bindFTPNetworkInterface(client, connectOption.networkInterface);
      logger.info(`FTP via ${this._networkBinding.name} (${this._networkBinding.address})`);
    }

    // Map secure option
    let secure: boolean | 'implicit' = false;
    if (connectOption.secure === true) {
      secure = true;
    } else if (connectOption.secure === 'implicit') {
      secure = 'implicit';
    } else if (connectOption.secure === 'control') {
      // basic-ftp does not support control-only TLS; use full TLS as safest fallback
      secure = true;
    }

    // Set up debug logging
    const originalDebug = connectOption.debug;
    client.ftp.log = (message: string) => {
      if (typeof message === 'string') {
        // Mask password in logs
        if (message.includes('PASS ')) {
          message = message.replace(/PASS .*/, 'PASS ******');
        }
        originalDebug(message);
      }
    };

    // Neither the socket, destination, verification function nor a local
    // network binding can be supplied through an arbitrary TLS options bag.
    const secureOptions: ConnectionOptions & { host: string; family?: number } = {
      ...ftpsOptions(connectOption.host, connectOption.secureOptions),
      host: connectOption.host,
      ...(this._networkBinding ? { localAddress: this._networkBinding.address, family: 4 } : {}),
    };
    await client.access({
      host: connectOption.host,
      port: connectOption.port,
      user: connectOption.username,
      password: connectOption.password,
      secure,
      // Implicit TLS creates its own control socket instead of using _newSocket.
      // Explicit TLS upgrades an already bound socket; PASV/EPSV use the factory.
      secureOptions,
    });

    this._attachSocketListeners();
    this._startKeepalive(
      connectOption.ftpKeepAliveInterval ?? connectOption.keepalive
    );
  }

  end() {
    this._socket = undefined;
    this._networkBinding?.dispose();
    this._networkBinding = undefined;
    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
      this._keepaliveTimer = undefined;
    }
    this._client.close();
  }

  getFsClient() {
    return this._client;
  }

  private _attachSocketListeners() {
    const socket = this._client.ftp.socket;
    if (!socket || this._socket === socket) {
      return;
    }

    this._socket = socket;
    socket.once('end', () => this._lost(socket,'end'));
    socket.once('close', () => this._lost(socket,'close'));
    socket.once('error', () => this._lost(socket,'error'));
  }

  private _lost(socket: Client['ftp']['socket'], reason: string) {
    if (this._socket !== socket) return;
    this._socket = undefined;
    clearInterval(this._keepaliveTimer);
    this._keepaliveTimer = undefined;
    this._onDisconnectedCb?.(reason);
  }

  private _startKeepalive(keepalive?: number) {
    // FTP keepalive is opt-in. Some shared hosts react badly to unsolicited
    // NOOP commands, and a default timer can amplify a degraded connection.
    if (!keepalive || keepalive <= 0) {
      return;
    }

    if (this._keepaliveTimer) {
      clearInterval(this._keepaliveTimer);
    }

    let pending = false;
    this._keepaliveTimer = outsideScope(() => setInterval(() => {
      if (!this._socket || pending) return;
      if (this._client.closed) return this._lost(this._socket, 'closed');
      pending = true;
      this._client.sendIgnoringError('NOOP')
        .catch(() => logger.debug('FTP keepalive did not complete.'))
        .finally(() => { pending = false; });
    }, keepalive));
    this._keepaliveTimer.unref();
  }
}
