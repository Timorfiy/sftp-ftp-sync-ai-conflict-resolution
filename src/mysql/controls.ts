import { randomUUID } from 'crypto';
import { isIP } from 'net';
import * as path from 'path';
import * as vscode from 'vscode';
import { ask, choose, confirm, Dismissed, endpoint, pickPort } from '../access/choices';
import { requireTrust } from '../access/guards';
import type { Project } from '../access/project';
import { activeScope } from '../access/scope';
import type { Database, Policy, Tunnel } from '../access/state';
import { codeError } from '../access/storage';
import { validTunnelHost, type ActiveTunnel, type Tunnels } from '../ssh/tunnels';
import type { MysqlAdapter } from './adapter';
import { databaseLoopback, databaseSecret } from './settings';

const policies = {
  disabled: 'Disabled', readOnly: 'Read Only', askEveryTime: 'Ask Every Time', fullAccess: 'Full Access',
};
const address = (host: string, port: number) => (isIP(host) === 6 ? '[' + host + ']' : host) + ':' + port;
const name = (value: string) => !!value && value.length <= 512 && !/[\p{Cc}\p{Cf}]/u.test(value);
const unique = (value: string, used: string[]) => name(value) &&
  !used.some(item => item.toLowerCase() === value.toLowerCase());

function localCA(value: string) {
  if (!value) return true;
  return name(value) && path.isAbsolute(value) && !/^(?:\\\\|\/\/)|\$\{|%[A-Za-z_]\w*%/.test(value) &&
    (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(value));
}
function stale(): never {
  throw codeError('session_revoked', 'The project, access or destination changed. Review the current profile and start again.');
}

/** A decision is for one project and one immutable policy snapshot. An
 * explicit login and our own policy commit are the only expected transitions. */
class Review {
  private policy: Policy;
  private generation: number;
  private target: string;
  private session: string;
  constructor(readonly project: Project) {
    this.policy = project.policy;
    this.generation = project.generation;
    this.target = project.targetId;
    this.session = project.sessionId;
    this.check();
    if (!project.sshOptions) throw codeError('ssh_unavailable', 'Configure SSH for this connection first.');
  }
  check() {
    const p = this.project;
    requireTrust();
    if (activeScope()?.ai) throw codeError('user_required', 'Only a person in the editor can manage database settings and tunnels.');
    if (!p.active || p.generation !== this.generation || p.targetId !== this.target || p.policy !== this.policy ||
      p.sessionId !== this.session || p.switching || p.missingProfile || !p.policy.targetConfirmed) stale();
  }
  async wait<T>(choice: PromiseLike<T>): Promise<T> {
    const value = await choice;
    this.check();
    return value;
  }
  async save(change: Pick<Policy, 'databases'> | Pick<Policy, 'tunnels'>) {
    this.check();
    const next = { ...this.policy, ...change };
    await this.project.changePolicy(next);
    this.policy = next;
    this.check();
  }
  async ssh() {
    this.check();
    const p = this.project;
    if (p.sshConnected) return;
    if (p.folder.state.emergency) {
      throw codeError('disconnected', 'Clear the workspace emergency block before connecting SSH.');
    }
    const resume = p.policy.revoked || p.saved.blocked;
    const warning = p.policy.aiAccess === 'onConnect'
      ? (resume ? 'Successful sign-in restores previously stopped On Connect access for all approved agents.'
        : 'On Connect permits all approved agents to use the configured services after sign-in.')
      : 'This opens the main SSH connection. AI access still follows the selected policy.';
    await this.wait(confirm(p.label + ' · Connect SSH?', 'Connect SSH', endpoint(p, true) + '\n' + warning));
    await p.explicit('ssh');
    if (resume && !p.policy.revoked && !p.saved.blocked) this.session = p.sessionId;
    this.check();
    if (!p.sshConnected) throw codeError('session_required', 'Open SSH for the selected project and try again.');
  }
}

function databaseDetails(p: Project, db: Database) {
  const security = db.tls ? 'Verified TLS · ' + (db.caPath || 'Default trusted CAs')
    : 'SSH to loopback · The final local MySQL connection trusts the SSH host and does not use TLS.';
  const scope = {
    disabled: 'Agents cannot use this adapter connection.',
    readOnly: 'Use a separate restricted account. MySQL privileges and available roles must prove read isolation.',
    askEveryTime: 'Each statement and transaction action requires review. A transaction can hold locks while you decide.',
    fullAccess: 'All authorized agents can run arbitrary SQL and DDL without another prompt. Changes may be irreversible. ' +
      'The default schema does not limit the privileges of this MySQL user.',
  }[db.policy];
  return [
    'SSH · ' + endpoint(p, true),
    'MySQL · ' + db.username + '@' + address(db.host, db.port) + ' · Schema ' + db.schema,
    security, 'Adapter · ' + policies[db.policy] + ' · ' + scope,
    p.policy.sshCommands === 'fullAccess'
      ? 'SSH Commands has separate Full Access and may reach other database credentials.'
      : 'The adapter policy does not restrict personal clients or separately authorized shell commands.',
  ].join('\n');
}

function choosePolicy(title: string) {
  return choose<Database['policy']>(title + ' · AI Access Policy', [
    ['disabled', 'Disabled', 'No agent SQL'],
    ['readOnly', 'Read Only', 'Requires verified MySQL read privileges'],
    ['askEveryTime', 'Ask Every Time', 'Review each statement and transaction action'],
    ['fullAccess', 'Full Access', 'Arbitrary SQL and DDL with this account'],
  ]);
}

const failures: Record<string, string> = {
  busy: 'Wait for or cancel an active diagnostic before testing this database.',
  db_transport_unavailable: 'This adapter needs TCP forwarding. For a Unix socket, use the server CLI separately if available.',
  db_tls_required: 'Enable verified TLS for the database connection beyond the SSH host.',
  db_tls_name_required: 'Use the database DNS name matching its certificate for verified TLS.',
  db_tls_failed: 'Verify the database certificate, its DNS name and the trusted CA.',
  db_ca_unavailable: 'Select a readable absolute local PEM certificate path.',
  db_credentials_required: 'Set the database password in Manage Database Connections.',
  db_authentication_failed: 'Check the MySQL username, password and schema for this destination.',
  db_connection_failed: 'Check the server-side database host, port and SSH forwarding policy.',
  db_session_limit: 'Finish an active database session before testing another connection.',
  db_test_failed: 'The database did not confirm the test query. Check the selected account and schema.',
  read_only_unverified: 'Read Only could not be verified. Choose a separate restricted MySQL account or explicitly change the policy.',
  session_required: 'Connect SSH for the selected project before testing.',
};

export class DatabaseControls {
  private readonly starting = new Set<string>();
  constructor(private tunnels: Tunnels, private database: MysqlAdapter) {}

  async manage(p: Project): Promise<void> {
    const review = new Review(p);
    const rows = p.policy.databases.map(db => ({
      label: db.alias, description: policies[db.policy], detail: address(db.host, db.port) + ' · ' + db.schema, db,
    }));
    const entry = await review.wait(vscode.window.showQuickPick([
      { label: 'New Database Connection', description: 'MySQL over SSH' }, ...rows,
    ], { title: p.label + ' · Manage Database Connections', ignoreFocusOut: true }));
    if (!entry) throw new Dismissed();
    if (!('db' in entry)) return this.editDatabase(review);
    const db = entry.db;
    const title = p.label + ' · ' + db.alias;
    const selection = await review.wait(choose(title, [
      ['test', 'Test Connection', 'Check sign-in and the selected role'],
      ['policy', 'AI Access Policy', policies[db.policy]],
      ['edit', 'Edit Connection', address(db.host, db.port)],
      ['password', 'Change Password', db.username],
      ['delete', 'Delete Connection'],
    ]));
    if (selection === 'edit' || selection === 'password') return this.editDatabase(review, db, selection === 'password');
    if (selection === 'test') {
      await review.wait(confirm(title + ' · Test MySQL?', 'Test Database',
        databaseDetails(p, db) + '\nChecks sign-in and a simple read. No local listening port is opened.'));
      await review.ssh();
      try { await review.wait(p.track(this.database.test(p, db))); }
      catch (error) {
        review.check();
        const code = Object.prototype.hasOwnProperty.call(failures, error?.code) ? error.code : 'db_connection_failed';
        throw codeError(code, title + ' · ' + failures[code]);
      }
      if (vscode.workspace.getConfiguration('sftp').get<boolean>('notifications.showSuccess', true)) {
        void vscode.window.showInformationMessage(title + ' · MySQL connection test passed.');
      }
      return;
    }
    if (selection === 'policy') {
      const updated = { ...db, policy: await review.wait(choosePolicy(title)) };
      if (updated.policy === db.policy) return;
      await review.wait(confirm(title + ' · Apply AI access?', 'Apply Policy',
        databaseDetails(p, updated) + '\nActive work on this database will stop. Check outstanding transactions.'));
      await review.save({ databases: p.policy.databases.map(row => row === db ? updated : row) });
      return;
    }
    await review.wait(confirm(title + ' · Delete this connection?', 'Delete Connection',
      'Remove the saved description and password and stop adapter work. The server database will not be deleted.'));
    const oldKey = databaseSecret(p, db);
    await review.save({ databases: p.policy.databases.filter(row => row !== db) });
    await this.removeSecret(p, oldKey);
  }

  private async editDatabase(review: Review, old?: Database, passwordOnly = false) {
    const p = review.project;
    const title = p.label + ' · MySQL';
    const used = p.policy.databases.filter(row => row !== old).map(row => row.alias);
    used.push('New Database Connection');
    const alias = passwordOnly ? old!.alias : await review.wait(ask(title, 'Database alias', old?.alias, v => unique(v, used)));
    let fields: Pick<Database, 'host' | 'port' | 'schema' | 'username' | 'tls' | 'caPath'>;
    if (passwordOnly) {
      const { host, port, schema, username, tls, caPath } = old!;
      fields = { host, port, schema, username, tls, caPath };
    } else {
      const target = await review.wait(ask(title,
        'MySQL host as seen by SSH. Use a DNS name for verified TLS or a loopback address.',
        old?.host || '127.0.0.1', v => validTunnelHost(v) && (!isIP(v) || databaseLoopback(v))));
      const port = await review.wait(pickPort(title, old?.port || 3306));
      const schema = await review.wait(ask(title, 'Default schema', old?.schema, name));
      const username = await review.wait(ask(title, 'MySQL username', old?.username, name));
      const tls = !databaseLoopback(target) || await review.wait(choose(title + ' · MySQL TLS', [
        ['local', 'SSH to Loopback', 'Trust the final local connection without MySQL TLS'],
        ['verify', 'Verify TLS', 'Check server identity and CA using a DNS name'],
      ])) === 'verify';
      if (tls && isIP(target)) throw codeError('db_tls_name_required', failures.db_tls_name_required);
      const caPath = tls ? await review.wait(ask(title,
        'CA certificate path · absolute local PEM path or empty for default trusted CAs',
        old?.host === target ? old.caPath : '', localCA)) || undefined : undefined;
      fields = { host: target, port, schema, username, tls, caPath };
    }
    const replace = !old || passwordOnly || (Object.keys(fields) as (keyof typeof fields)[]).some(k => old[k] !== fields[k]);
    let password: string | undefined;
    if (replace) {
      password = await review.wait(vscode.window.showInputBox({
        title: p.label + ' · ' + alias, prompt: 'Database password', password: true, ignoreFocusOut: true,
      }));
      if (password === undefined) throw new Dismissed();
    }
    const policy = replace ? await review.wait(choosePolicy(title + ' · ' + alias)) : old!.policy;
    const db: Database = { alias, databaseId: replace ? randomUUID() : old!.databaseId, ...fields, policy };
    await review.wait(confirm(p.label + ' · Save ' + alias + '?', 'Save Database', [
      databaseDetails(p, db), password === '' ? 'This account will use an empty password.' : '',
      old ? 'Active adapter work on this database will stop. Check outstanding transactions.' : '',
    ].filter(Boolean).join('\n')));
    const previousKey = old && replace ? databaseSecret(p, old) : undefined;
    const key = databaseSecret(p, db);
    const storage = p.secretStorage;
    const originalPolicy = p.policy;
    // Store first under a new ID. Never invalidate the existing credential on
    // cancelled setup, a stale decision or an unsuccessful policy update.
    if (password !== undefined) {
      try { await storage.store(key, password); }
      catch { throw codeError('secret_storage_failed', 'The database password could not be saved. Check Secret Storage.'); }
    }
    let submitted = false;
    try {
      review.check();
      const databases = old ? p.policy.databases.map(row => row === old ? db : row) : [...p.policy.databases, db];
      submitted = true;
      await review.save({ databases });
    } catch (error) {
      // The profile can change after a successful disk commit. Its new key
      // must survive even if the caller can no longer inspect that policy.
      if (replace && (!submitted || p.policy === originalPolicy)) await this.removeSecret(p, key);
      throw error;
    }
    if (previousKey) await this.removeSecret(p, previousKey);
  }

  private async removeSecret(p: Project, key: string) {
    try { await p.secretStorage.delete(key); }
    catch {
      void vscode.window.showWarningMessage('A database credential could not be removed from Secret Storage. Review the editor profile.');
    }
  }

  async start(p: Project): Promise<void> {
    const review = new Review(p);
    const active = this.tunnels.list(p);
    const saved = p.policy.tunnels.map(tunnel => ({
      label: tunnel.name, description: active.find(row => row.id === tunnel.id)?.address || 'Saved',
      detail: address(tunnel.host, tunnel.port), tunnel,
    }));
    const choice = await review.wait(vscode.window.showQuickPick([{ label: 'New Tunnel' }, ...saved], {
      title: p.label + ' · Start SSH Tunnel', ignoreFocusOut: true,
    }));
    if (!choice) throw new Dismissed();
    if (!('tunnel' in choice)) return this.editTunnel(review);
    const tunnel = choice.tunnel;
    const live = this.tunnels.list(p).find(item => item.id === tunnel.id);
    if (live) {
      const action = await review.wait(choose(p.label + ' · ' + live.name, [
        ['copy', 'Copy Address', live.address], ['stop', 'Stop Tunnel', live.clients + ' clients'],
      ]));
      if (action === 'copy') await this.copy(p, live);
      else await this.close(review, live);
      return;
    }
    const action = await review.wait(choose(p.label + ' · ' + tunnel.name, [
      ['start', 'Start Tunnel'], ['edit', 'Edit Description'], ['delete', 'Delete Description'],
    ]));
    if (action === 'edit') return this.editTunnel(review, tunnel);
    if (action === 'delete') {
      await review.wait(confirm(tunnel.name + ' · Delete this saved tunnel?', 'Delete Description', address(tunnel.host, tunnel.port)));
      this.ensureStopped(p, tunnel.id);
      return review.save({ tunnels: p.policy.tunnels.filter(item => item !== tunnel) });
    }
    await review.wait(confirm(p.label + ' · ' + tunnel.name, 'Start Tunnel', this.details(p, tunnel)));
    await this.open(review, tunnel);
  }

  private details(p: Project, tunnel: Tunnel) {
    const bind = address(tunnel.bind, tunnel.localPort);
    return [
      'SSH · ' + endpoint(p, true),
      'Local · ' + bind + (tunnel.localPort === 0 ? ' (automatic port)' : '') + ' → ' + address(tunnel.host, tunnel.port),
      'Other processes on this computer may use the listener. Your client can retain credentials and results.',
      'SSH protects the route to the SSH host. For another database host, verify the server certificate in your client.',
    ].join('\n');
  }

  private ensureStopped(p: Project, id: string) {
    if (this.starting.has(id) || this.tunnels.list(p).some(row => row.id === id)) {
      throw codeError('tunnel_running', 'Stop the active tunnel before changing its description.');
    }
  }

  private async editTunnel(review: Review, old?: Tunnel) {
    const p = review.project;
    const title = p.label + ' · SSH tunnel';
    const used = [...p.policy.tunnels, ...this.tunnels.list(p)].filter(row => row.id !== old?.id).map(row => row.name);
    used.push('New Tunnel');
    const tunnel: Tunnel = {
      id: old?.id ?? randomUUID(),
      name: await review.wait(ask(title, 'Tunnel name', old?.name, v => unique(v, used))),
      host: await review.wait(ask(title, 'Destination host as seen by SSH', old?.host || '127.0.0.1', validTunnelHost)),
      port: await review.wait(pickPort(title + ' · Destination port', old?.port || 3306)),
      bind: await review.wait(choose<Tunnel['bind']>(title + ' · Local listener', [
        ['127.0.0.1', '127.0.0.1', 'IPv4 loopback'], ['::1', '::1', 'IPv6 loopback only'],
      ])),
      localPort: await review.wait(pickPort(title + ' · Local port · 0 selects a free port', old?.localPort ?? 0, 0)),
    };
    const choices = old ? ['Save Description', 'Save and Start'] : ['Start Once', 'Save and Start', 'Save Description'];
    const action = await review.wait(vscode.window.showWarningMessage(
      p.label + ' · ' + tunnel.name, { modal: true, detail: this.details(p, tunnel) }, ...choices));
    if (!action || !choices.includes(action)) throw new Dismissed();
    if (action !== 'Save Description') await review.ssh();
    this.ensureStopped(p, tunnel.id);
    if (action !== 'Start Once') {
      const tunnels = old ? p.policy.tunnels.map(row => row === old ? tunnel : row) : [...p.policy.tunnels, tunnel];
      await review.save({ tunnels });
    }
    if (action !== 'Save Description') await this.open(review, tunnel);
  }

  private async open(review: Review, tunnel: Tunnel) {
    const p = review.project;
    await review.ssh();
    this.ensureStopped(p, tunnel.id);
    this.starting.add(tunnel.id);
    try {
      const live = await this.tunnels.start(p, tunnel);
      try { review.check(); }
      catch (error) {
        if (this.running(p, live)) await this.tunnels.stop(p, live.id);
        throw error;
      }
      void vscode.window.showInformationMessage(
        p.label + ' · ' + live.name + ' · Listening on ' + live.address, 'Copy Address'
      ).then(choice => {
        if (choice === 'Copy Address') {
          return this.copy(p, live).catch(() => {
            void vscode.window.showWarningMessage('Check the current tunnel address in Project Access.');
          });
        }
      });
    } finally { this.starting.delete(tunnel.id); }
  }

  async stop(p: Project): Promise<void> {
    const review = new Review(p);
    const active = this.tunnels.list(p);
    if (!active.length) {
      void vscode.window.showInformationMessage(p.label + ' · No active SSH tunnels.');
      return;
    }
    const selected = active.length === 1 ? active[0] : await review.wait(vscode.window.showQuickPick(
      active.map(t => ({ ...t, label: t.name, description: t.address, detail: t.clients + ' clients' })),
      { title: p.label + ' · Stop SSH Tunnel', ignoreFocusOut: true }));
    if (!selected) throw new Dismissed();
    await this.close(review, selected);
  }

  private running(p: Project, selected: ActiveTunnel) {
    return this.tunnels.list(p).some(row => row.id === selected.id && row.address === selected.address);
  }
  private async copy(p: Project, selected: ActiveTunnel) {
    requireTrust();
    if (activeScope()?.ai || !p.active || !this.running(p, selected)) stale();
    try { await vscode.env.clipboard.writeText(selected.address); }
    catch { throw codeError('clipboard_unavailable', 'Copy the current address from Project Access.'); }
  }
  private async close(review: Review, selected: ActiveTunnel) {
    const p = review.project;
    await review.wait(confirm(p.label + ' · Stop ' + selected.name + '?', 'Stop Tunnel',
      selected.address + ' · ' + selected.clients + ' connected clients\n' +
      'Open client connections will close. Verify interrupted requests in your database client.'));
    if (!this.running(p, selected)) throw codeError('tunnel_closed', 'This tunnel has stopped. Review the active listeners.');
    await this.tunnels.stop(p, selected.id);
  }
}
