import * as net from 'net';
import type { Duplex } from 'stream';
import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { activeScope } from '../access/scope';
import { policySchema, Tunnel } from '../access/state';
import { codeError } from '../access/storage';
import { redactText } from '../security/redaction';

const CLIENT_LIMIT = 8;
type Forward = Duplex & { close(): void };
export interface ActiveTunnel {
  id: string;
  name: string;
  address: string;
  bind: Tunnel['bind'];
  localPort: number;
  clients: number;
}

interface Listener {
  project: Project;
  generation: number;
  target: string;
  description: Tunnel;
  active?: ActiveTunnel;
  stop(): Promise<void>;
}

function personal() {
  if (activeScope()?.ai) throw codeError('user_required', 'Only a person in the editor can manage private tunnels.');
}

/** A server-side name or bare IP address, without credentials or a port. */
export function validTunnelHost(value: string): boolean {
  if (!value || value.length > 512 || /[\s\\/@?#%*[\]\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) return false;
  return net.isIP(value) !== 0 || (!value.includes(':') && !/^[0-9.]+$/.test(value));
}

function destination(input: Tunnel): Tunnel {
  const result = policySchema.shape.tunnels.element.safeParse(input);
  if (!result.success || !validTunnelHost(result.data.host)) {
    throw codeError('invalid_tunnel', 'Choose a TCP destination and an IPv4 or IPv6 loopback listener.');
  }
  // An in-flight operation must not observe edits to a saved description.
  return Object.freeze(result.data);
}

function discard(channel: Forward) {
  // ssh2 can defer close while the readable side is paused by backpressure.
  try { channel.resume(); channel.close(); } catch { /* the transport already closed */ }
}

function listenError(error: NodeJS.ErrnoException) {
  if (error.code === 'EADDRINUSE') {
    return codeError('port_in_use', 'The local port is already in use. Choose another port or select 0 for automatic assignment.');
  }
  return codeError('tunnel_unavailable', 'Cannot open this loopback address. Check the local port and IP family.');
}

/** No saved tunnel starts automatically. Each instance owns only the sockets
 * it accepted and one direct-tcpip channel per local client. */
export class Tunnels {
  private listeners = new Set<Listener>();
  private disposed = false;

  list(project: Project): ActiveTunnel[] {
    if (activeScope()?.ai) return [];
    return [...this.listeners].filter(row => row.project === project &&
      row.generation === project.generation && row.target === project.targetId && row.active)
      .map(row => ({ ...row.active! }));
  }

  async start(project: Project, input: Tunnel): Promise<ActiveTunnel> {
    personal();
    const description = destination(input);
    const generation = project.generation;
    const target = project.targetId;
    project.assertLive(generation);
    const client = project.sshClient;
    if (this.disposed || !project.sshConnected || !client || client.isClosed()) {
      throw codeError('session_required', 'Connect SSH in the editor before starting this tunnel.');
    }
    if ([...this.listeners].some(row => row.project === project && row.description.id === description.id)) {
      throw codeError('tunnel_running', 'This tunnel is already starting or running. Stop it before changing its settings.');
    }

    const server = net.createServer({ pauseOnConnect: true, allowHalfOpen: true });
    const closeClients = new Set<() => void>();
    const warned = new Set<string>();
    const label = project.label + ' · ' + description.name;
    let stopped = false;
    let starting = true;
    let finish!: () => void;
    const done = new Promise<void>(resolve => { finish = resolve; });
    const guard = () => {
      project.assertLive(generation);
      if (stopped || target !== project.targetId || project.sshClient !== client || client.isClosed()) {
        throw codeError('session_revoked', 'The SSH connection changed. Review the project before restarting this tunnel.');
      }
    };
    const warn = (message: string) => {
      if (stopped || warned.has(message)) return;
      warned.add(message);
      const clean = redactText(label).replace(/[\p{Cc}\p{Cf}]/gu, ' ').slice(0, 250);
      void vscode.window.showWarningMessage(clean + ' · ' + message);
    };
    const refresh = () => {
      if (entry.active) entry.active.clients = closeClients.size;
      try { project.refresh(); } catch { /* UI disposal cannot keep a listener open */ }
    };
    const stop = (): Promise<void> => {
      if (!stopped) {
        stopped = true;
        entry.active = undefined;
        this.listeners.delete(entry);
        release();
        if (server.listening) server.close();
        else if (!starting) finish();
        for (const close of [...closeClients]) close();
        refresh();
      }
      return done;
    };
    const entry: Listener = { project, generation, target, description, stop };
    this.listeners.add(entry);
    const release = project.register('ssh', false, () => { void stop(); });
    server.once('close', finish);
    server.on('connection', socket => {
      let channel: Forward | undefined;
      const close = () => {
        if (!closeClients.delete(close)) return;
        if (channel) {
          socket.unpipe(channel);
          channel.unpipe(socket);
          discard(channel);
        }
        // A FIN alone leaves some TLS clients waiting for a query result.
        // Stop and failed channels must interrupt both halves of a connection.
        if (!socket.destroyed) {
          try { socket.resetAndDestroy(); } catch { socket.destroy(); }
        }
        if (!stopped) refresh();
      };
      socket.on('error', close).once('close', close);
      if (!entry.active || socket.localAddress !== description.bind ||
          !(socket.remoteAddress === '::1' || socket.remoteAddress?.startsWith('127.'))) {
        socket.destroy();
        return;
      }
      if (closeClients.size >= CLIENT_LIMIT) {
        socket.destroy();
        warn('Eight local clients are already using this tunnel. Close an unused connection first.');
        return;
      }
      closeClients.add(close);
      refresh();
      const attach = async () => {
        guard();
        const opened: Forward = await client.forward(description.host, description.port, guard);
        if (!closeClients.has(close)) return discard(opened);
        channel = opened;
        guard();
        const flush = () => {
          // A normal remote close must flush the last bytes, even if the
          // client has already closed its write side.
          if (!socket.destroyed) socket.destroySoon();
        };
        channel.once('error', () => {
          close();
          warn('A forwarded connection failed. Check its outcome in the external client.');
        }).once('end', flush).once('close', flush);
        socket.setNoDelay(true);
        // Both pipes propagate backpressure and EOF, without a second buffer.
        socket.pipe(channel);
        channel.pipe(socket);
      };
      void attach().catch(() => {
        if (!closeClients.has(close)) return;
        close();
        warn('SSH forwarding failed for this client. Check the destination and TCP forwarding permissions on the SSH server.');
      });
    });

    try {
      await new Promise<void>((resolve, reject) => {
        server.on('error', (error: NodeJS.ErrnoException) => {
          if (starting) reject(listenError(error));
          else {
            warn('The listener failed. Review the local address and restart the tunnel.');
            void stop();
          }
        });
        // Do not let a user-supplied host name or wildcard reach listen().
        server.listen({
          host: description.bind, port: description.localPort, exclusive: true,
          ipv6Only: description.bind === '::1',
        }, resolve);
      });
      starting = false;
      // A disconnect can arrive while the OS is assigning an ephemeral port.
      if (stopped && server.listening) server.close();
      guard();
      const bound = server.address();
      if (!bound || typeof bound === 'string' || bound.address !== description.bind ||
          (description.localPort && bound.port !== description.localPort)) {
        throw codeError('tunnel_unavailable', 'The requested loopback listener could not be verified.');
      }
      const address = (bound.family === 'IPv6' ? '[::1]' : '127.0.0.1') + ':' + bound.port;
      entry.active = { id: description.id, name: description.name, bind: description.bind,
        address, localPort: bound.port, clients: 0 };
      refresh();
      return { ...entry.active };
    } catch (error) {
      starting = false;
      if (stopped && !server.listening) finish();
      await stop();
      if (typeof error?.code === 'string' && /^[a-z_]+$/.test(error.code)) throw error;
      throw listenError(error);
    }
  }

  async stop(project: Project, id: string): Promise<void> {
    personal();
    const entry = [...this.listeners].find(row => row.project === project && row.description.id === id);
    if (entry) await entry.stop();
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of [...this.listeners]) void entry.stop();
  }
}
