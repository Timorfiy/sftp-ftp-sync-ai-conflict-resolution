import { Client } from 'ssh2';
import { Duplex } from 'stream';
import { performance } from 'perf_hooks';
import { setTimeout as delay } from 'timers/promises';
import { TypedFailure } from '../../errors/actionable';
import { authenticate, connectionTimeout, disconnected, endpoint, hasAuth } from '../../ssh/authentication';
import { SftpSession } from '../../ssh/sftpSession';
import { hasInterfaceAddress, resolveNetworkInterface } from '../networkInterface';
import RemoteClient, { ConnectOption, Config } from './remoteClient';

type Guard = () => void;
type OpenChannel = (callback: (error: any, channel: any) => void) => void;
type Service = 'SFTP' | 'terminal' | 'command' | 'forwarding';

function closeChannel(channel: any) {
  // ssh2 delays the close event while unread data is buffered.
  channel.resume?.();
  channel.stderr?.resume?.();
  if (channel.close) channel.close();
  else channel.end?.();
}

/** One SSH route. A transport never reconnects itself or silently changes hosts. */
export default class SSHClient extends RemoteClient {
  private readonly closing = new AbortController();
  private readonly transports: any[] = [];
  private readonly channels = new Map<any, Service>();
  private readonly pending = new Set<(error: Error) => void>();
  private connected = false;
  private onLost?: (reason: string) => void;
  private networkBinding?: {name: string; address: string};
  private sftp?: SftpSession;
  private openingSftp?: Promise<any>;
  private descriptorLimit?: boolean | number;
  private channelTimeout = 15_000;
  private heartbeat?: NodeJS.Timeout;
  private lastTick = 0;
  private lastUse = 0;
  private reuseProbe?: Promise<void>;
  private lastSessionClose = 0;

  _initClient() { return new Client(); }

  _hasProvideAuth(option: ConnectOption) { return hasAuth(option); }

  isClosed() {
    if (this.connected && (Date.now() - this.lastTick > 60_000 || !this.routeAvailable())) {
      this.shutdown('route changed');
    }
    return !this.connected || this.closing.signal.aborted;
  }

  private routeAvailable() {
    const binding = this.networkBinding;
    return !binding || hasInterfaceAddress(binding.name, binding.address);
  }

  onDisconnected(cb: (reason: string) => void) { this.onLost = cb; }

  // The legacy file-service API requires SFTP. A manual SSH login does not.
  connect(option: ConnectOption, config: Config) {
    return this._doConnect(option, config);
  }

  async _doConnect(option: ConnectOption, config: Config) {
    try {
      await this.connectTransport(option, config);
      await this.ensureSftp();
    } catch (error) {
      this.end();
      throw error;
    }
  }

  async connectTransport(option: ConnectOption, config: Config): Promise<void> {
    if (this.closing.signal.aborted || this.transports.length) throw disconnected();
    const {hop, ...base} = option;
    const route = [base, ...(Array.isArray(hop) ? hop : hop && Object.keys(hop).length ? [hop] : [])];
    for (const step of route) endpoint(step);
    this.channelTimeout = option.connectTimeout ?? 15_000;
    this.descriptorLimit = route[route.length - 1].limitOpenFilesOnRemote ?? option.limitOpenFilesOnRemote;
    let sock = option.sock;
    let remaining = this.channelTimeout || Infinity;
    try {
      for (const [index, step] of route.entries()) {
        if (index > 0) {
          if (remaining <= 0) throw connectionTimeout();
          const started = performance.now();
          const via = this.transports[index - 1];
          sock = await this.open('forwarding', cb => via.forwardOut(
            '127.0.0.1', 0, step.host, step.port ?? 22, cb
          ), Number.isFinite(remaining) ? remaining : 0);
          remaining -= performance.now() - started;
        }
        if (sock !== undefined && !(sock instanceof Duplex)) {
          throw new TypedFailure('configuration.invalid', 'Invalid SSH forwarding channel.');
        }
        const transport = index === route.length - 1 ? this._client : this._initClient();
        this.transports.push(transport);
        let ready = false;
        const lost = (reason: string) => { if (ready) this.shutdown(reason); };
        transport.once('ready', () => { ready = true; })
          .on('error', () => lost('error'))
          .once('end', () => lost('end'))
          .once('close', () => lost('close'));
        if (remaining <= 0) throw connectionTimeout();
        const budget = Math.min(remaining, step.connectTimeout || Infinity);
        const settings = {...step, sock, workspace: option.workspace, connectTimeout: Number.isFinite(budget) ? budget : 0};
        remaining -= await this.interruptible(this._connectSSHClient(
          transport, settings, config, route.length > 1 ? index : undefined
        ));
        if (this.closing.signal.aborted || !this.routeAvailable()) throw disconnected();
      }
      this.connected = true;
      this.lastTick = this.lastUse = Date.now();
      this.heartbeat = setInterval(() => {
        if (!this.isClosed()) this.lastTick = Date.now();
      }, 10_000);
      this.heartbeat.unref();
    } catch (error) {
      this.end();
      throw error;
    }
  }

  private async _connectSSHClient(client: any, option: ConnectOption, config: Config, index?: number) {
    let localAddress: string | undefined;
    if (option.networkInterface && !option.sock) {
      localAddress = resolveNetworkInterface(option.networkInterface);
      this.networkBinding = {name: option.networkInterface, address: localAddress};
    }
    return authenticate(client, option, config, this.closing.signal, localAddress, index);
  }

  private interruptible<T>(work: Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pending.add(reject);
      work.then(resolve, reject).finally(() => this.pending.delete(reject));
    });
  }

  private ensureLive(guard?: Guard) {
    guard?.();
    if (this.isClosed()) throw disconnected();
    this.lastUse = Date.now();
  }

  async ensureSftp(guard?: Guard): Promise<any> {
    const idle = Date.now() - this.lastUse;
    this.ensureLive(guard);
    if (this.sftp && !this.sftp.isClosed) {
      const channel = this.sftp;
      if (idle >= 15_000 && !channel.inUse && !this.reuseProbe) {
        this.reuseProbe = this.probe(channel.api).finally(() => { this.reuseProbe = undefined; });
      }
      if (this.reuseProbe) await this.reuseProbe;
      this.ensureLive(guard);
      if (channel.isClosed) throw disconnected();
      return channel.api;
    }
    if (!this.openingSftp) {
      this.openingSftp = this.session('SFTP', cb => this._client.sftp(cb), guard).then(raw => {
        if (this.isClosed()) {
          raw.end();
          throw disconnected();
        }
        this.sftp = new SftpSession(raw, this.descriptorLimit, () => !this.isClosed());
        return this.sftp.api;
      }).finally(() => { this.openingSftp = undefined; });
    }
    const result = await this.openingSftp;
    this.ensureLive(guard);
    return result;
  }

  getFsClient() {
    if (this.isClosed() || !this.sftp || this.sftp.isClosed) throw disconnected();
    return this.sftp.api;
  }

  get hasSftp() {
    return !!this.sftp && !this.sftp.isClosed;
  }

  /** For the legacy filesystem cache. Never reconnect a closed transport here. */
  async checkReuse(): Promise<void> {
    await this.ensureSftp();
  }

  private async probe(api: any) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await this.interruptible(new Promise<void>((resolve, reject) => {
        timer = setTimeout(() => this.shutdown('probe timeout'), this.channelTimeout || 15_000);
        api.realpath('.', (error: any) => {
          // A protocol-level refusal is still proof the server answered.
          if (error && typeof error.code !== 'number') reject(error);
          else resolve();
        });
      }));
    } finally { clearTimeout(timer); }
  }

  /** Explicit diagnostics may yield an unused channel without dropping SSH. */
  releaseIdleSftp(): boolean {
    const idle = this.sftp;
    if (!idle || idle.isClosed || idle.inUse || this.openingSftp || this.reuseProbe) return false;
    this.sftp = undefined;
    this.lastSessionClose = Date.now();
    idle.end();
    return true;
  }

  exec(command: string, guard?: Guard): Promise<any> {
    return this.session('command', cb => this._client.exec(command, cb), guard);
  }

  shell(cols: number, rows: number, guard?: Guard): Promise<any> {
    return this.session('terminal', cb => this._client.shell(
      {term:'xterm-256color', cols, rows}, cb
    ), guard);
  }

  async forward(host: string, port: number, guard?: Guard): Promise<any> {
    this.ensureLive(guard);
    if (!host || /\p{Cc}/u.test(host) || !Number.isInteger(port) || port < 1 || port > 65535) {
      throw new TypedFailure('configuration.invalid', 'Specify a valid SSH forwarding destination.');
    }
    return this.open('forwarding', cb => this._client.forwardOut('127.0.0.1', 0, host, port, cb));
  }

  private async session(type: Service, create: OpenChannel, guard?: Guard) {
    this.ensureLive(guard);
    try {
      return await this.open(type, create);
    } catch (error) {
      // Only a refused CHANNEL_OPEN proves no program was sent. OpenSSH can
      // need one scheduling turn to release the previous MaxSessions slot.
      if (!(error as any).openRefused ||
          !((type !== 'SFTP' && this.releaseIdleSftp()) || Date.now() - this.lastSessionClose < 100)) {
        throw error;
      }
      await delay(30, undefined, {signal: this.closing.signal});
      this.ensureLive(guard);
      return this.open(type, create);
    }
  }

  private open(type: Service, create: OpenChannel, timeout = this.channelTimeout): Promise<any> {
    return new Promise((resolve, reject) => {
      if (this.closing.signal.aborted) return reject(disconnected());
      let done = false;
      let timer: NodeJS.Timeout | undefined;
      const finish = (error?: Error, value?: any) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        this.pending.delete(finish);
        if (error) reject(error);
        else resolve(value);
      };
      this.pending.add(finish);
      if (timeout > 0) timer = setTimeout(() => finish(Object.assign(
        new Error('SSH channel did not respond. Verify the operation before retrying.'),
        {code: 'ssh_timeout'}
      )), timeout);
      try {
        create((error, channel) => {
          if (error) {
            const busy = [...new Set(this.channels.values())].filter(x => x !== 'forwarding');
            const detail = busy.length ? ' Active channels: ' + busy.join(', ') + '.' : '';
            return finish(Object.assign(new Error(
              'Cannot open SSH ' + type + '. Check server permissions and MaxSessions.' +
              detail + ' Close an unused channel and try again.'
            ), {code:'ssh_channel_unavailable', openRefused: !!error.reason}));
          }
          channel.on('error', () => {});
          if (done || this.closing.signal.aborted) {
            if (type === 'SFTP') channel.end();
            else closeChannel(channel);
            return finish(disconnected());
          }
          this.channels.set(channel, type);
          channel.once('close', () => {
            this.channels.delete(channel);
            if (type !== 'forwarding') this.lastSessionClose = Date.now();
          });
          finish(undefined, channel);
        });
      } catch {
        finish(disconnected());
      }
    });
  }

  end() { this.shutdown('disposed'); }

  private shutdown(reason: string) {
    if (this.closing.signal.aborted) return;
    this.connected = false;
    this.closing.abort();
    clearInterval(this.heartbeat);
    for (const cancel of this.pending) cancel(disconnected());
    this.pending.clear();
    this.sftp?.dispose();
    this.sftp = undefined;
    for (const [channel, kind] of this.channels) {
      try {
        if (kind === 'SFTP') channel.end();
        else closeChannel(channel);
      } catch { /* The owning transport may already be gone. Close the rest. */ }
    }
    this.channels.clear();
    for (const transport of this.transports.reverse()) {
      try { transport.destroy?.(); } catch { /* Continue through the jump chain. */ }
    }
    this.transports.length = 0;
    this._client = undefined;
    this._option = {host:this._option.host, port:this._option.port, debug() {}};
    if (reason !== 'disposed') this.onLost?.(reason);
    this.onLost = undefined;
  }
}
