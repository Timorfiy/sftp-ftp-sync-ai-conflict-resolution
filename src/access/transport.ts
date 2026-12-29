import * as vscode from 'vscode';
import { SSHClient } from '../core/remote-client';
import { ConnectOption, SecretRequest } from '../core/remote-client/remoteClient';
import { RemoteFileSystem } from '../core/fs';
import { createConnection } from '../core/remoteFs';
import { createCredentialEndpoint, getCredential, storeCredential } from '../modules/secrets';
import { RedactionScope } from '../security/redaction';
import { codeError, digest } from './storage';

type Parameters = ConnectOption & { protocol: string; remoteTimeOffsetInHours: number };
export function serviceSecretKey(target: string, purpose: string) {
  return 'sftp-sync-ai:credential:v3:' + digest(JSON.stringify([target, purpose]));
}

function routeNodes(option: Parameters): ConnectOption[] {
  return [option, ...(!option.hop ? [] : Array.isArray(option.hop) ? option.hop : [option.hop])];
}

/** Owns one real login, including in-progress authentication. A channel never creates a transport. */
export class Transport {
  private scope = new RedactionScope();
  private fs?: RemoteFileSystem;
  private disposed = false;
  private ready = false;
  private pending?: Promise<RemoteFileSystem>;
  private endpoints: ConnectOption[] = [];
  private input = new vscode.CancellationTokenSource();

  constructor(readonly key: string, private secrets: vscode.SecretStorage, private useLegacy: boolean,
    private onLoss: () => void) {}

  get live() { return this.ready && !this.disposed && !!this.fs && !this.fs.getClient().isClosed(); }
  get starting() { return !!this.pending; }
  get ssh(): SSHClient | undefined {
    if (!this.live) return;
    const client = this.fs!.getClient();
    return client instanceof SSHClient ? client : undefined;
  }
  private check(guard: () => void) {
    guard();
    if (this.disposed) throw codeError('session_revoked', 'The connection has closed. Reconnect in the editor.');
  }
  private credentialKey(index: number, kind: string) {
    const { host, port, username } = this.endpoints[index];
    return serviceSecretKey(this.key, JSON.stringify([index, host, port, username, kind]));
  }
  private async resolve(option: Parameters, guard: () => void) {
    this.endpoints = routeNodes(option).map(node => ({ ...node }));
    const nodes = this.endpoints;
    for (let i = 0; i < nodes.length; i++) {
      const node = nodes[i];
      for (const kind of ['password', 'passphrase'] as const) {
        const supplied = node[kind];
        if (typeof supplied === 'string' && supplied && supplied !== 'prompt' && supplied !== 'secretStorage') continue;
        const value = await this.secrets.get(this.credentialKey(i, kind)) ||
          (this.useLegacy && nodes.length === 1 ? await getCredential(createCredentialEndpoint(option), kind) : undefined);
        this.check(guard);
        if (value) node[kind] = value;
        else if (supplied !== true) delete node[kind];
      }
    }
    const prepared = nodes[0] as Parameters;
    if (nodes.length > 1) prepared.hop = nodes.slice(1);
    return prepared;
  }
  private async prompt(request: SecretRequest, guard: () => void) {
    this.check(guard);
    const index = request.hopIndex ?? 0;
    const node = this.endpoints[index];
    if (!node) throw codeError('credential_target_unknown', 'Review the SSH route before signing in.');
    const endpoint = createCredentialEndpoint({ ...node, protocol: this.endpoints[0]['protocol'] });
    const label = endpoint.username + '@' + endpoint.host + ':' + endpoint.port;
    const value = await vscode.window.showInputBox({
      title: 'SFTP · ' + label, prompt: request.prompt.replace(/[\p{Cc}]/gu, ' ').slice(0, 500),
      ignoreFocusOut: true, password: true,
    }, this.input.token);
    this.check(guard);
    if (value === undefined) return;
    this.scope.register(value);
    if (request.persist && request.kind !== 'interactive-answer') {
      const choice = await vscode.window.showQuickPick(['Use Once', 'Save in Secret Storage'], {
        title: 'Use this ' + request.kind + ' for ' + label + '?', ignoreFocusOut: true,
      }, this.input.token);
      this.check(guard);
      if (!choice) return;
      if (choice === 'Save in Secret Storage') {
        if (this.useLegacy && this.endpoints.length === 1) await storeCredential(endpoint, request.kind, value);
        else await this.secrets.store(this.credentialKey(index, request.kind), value);
      }
    }
    this.check(guard);
    return value;
  }

  async connect(option: Parameters, guard: () => void, unattended: boolean): Promise<RemoteFileSystem> {
    this.check(guard);
    if (this.pending) {
      const result = await this.pending;
      this.check(guard);
      return result;
    }
    if (this.ready) return this.reuse(guard);
    this.pending = this.open(option, guard, unattended);
    try { return await this.pending; }
    finally { this.pending = undefined; }
  }

  private async open(option: Parameters, guard: () => void, unattended: boolean) {
    const prepared = await this.resolve(option, guard);
    this.check(guard);
    const connection = createConnection(prepared, this.scope, unattended);
    this.fs = connection.fs;
    connection.fs.onDisconnected(() => {
      if (!this.disposed && this.ready) this.onLoss();
    });
    const callbacks = {
      requestSecret: async (request: SecretRequest) => {
        if (unattended) throw codeError('authentication_required', 'Sign in interactively in the editor.');
        return this.prompt(request, guard);
      },
      verifyHostKey: async (fingerprint: string, host: string, port: number) => {
        this.check(guard);
        const accepted = await connection.callbacks.verifyHostKey(fingerprint, host, port);
        this.check(guard);
        return accepted;
      },
    };
    const client = connection.fs.getClient();
    try {
      if (client instanceof SSHClient) await client.connectTransport(connection.connectOption, callbacks);
      else await connection.fs.connect(connection.connectOption, callbacks);
      this.check(guard);
      this.ready = true;
      if (!this.live) throw codeError('disconnected', 'The server closed the connection during sign-in.');
      return connection.fs;
    } catch (error) {
      this.close();
      throw error;
    } finally {
      this.endpoints = [];
    }
  }

  async reuse(guard: () => void): Promise<RemoteFileSystem> {
    this.check(guard);
    if (!this.live) throw codeError('session_required', 'Connect the project in the editor.');
    const client = this.fs!.getClient();
    if (!(client instanceof SSHClient)) {
      try { await client.checkReuse?.(); }
      catch (error) { if (!this.disposed) this.onLoss(); throw error; }
    }
    this.check(guard);
    return this.fs!;
  }

  close() {
    if (this.disposed) return;
    this.disposed = true;
    this.ready = false;
    this.input.cancel();
    this.input.dispose();
    this.fs?.end();
    this.fs = undefined;
    this.scope.dispose();
    this.endpoints = [];
  }
}
