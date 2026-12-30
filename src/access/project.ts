import { randomUUID } from 'crypto';
import * as vscode from 'vscode';
import type FileService from '../core/fileService';
import type { ServiceAccess, ServiceConfig } from '../core/fileService';
import type { FileSystem } from '../core/fs';
import type { SSHClient } from '../core/remote-client';
import { currentActivity } from '../modules/activity';
import { getHostInfo, resolveSsh } from './configuration';
import { activeScope, checkLocal, inScope, requireTrust, trusted } from './guards';
import { defaultPolicy, FolderStore, Policy, SavedConnection, targetKey } from './state';
import { codeError } from './storage';
import { reserveDiagnostic } from './locks';
import { currentTrace, Journal, Source, Trace, withTrace } from './trace';
import { Transport } from './transport';

export type ProjectChange = 'state' | 'profile' | 'lost' | 'revoked' | 'closed' | 'activity' | 'files';
export interface ProjectHost {
  secrets: vscode.SecretStorage;
  changed(project: Project, event: ProjectChange): void;
  legacyCredential(project: Project, config: ServiceConfig): boolean;
  canUse(project: Project): boolean;
}
type Family = 'files' | 'ssh';

function origin(): Source {
  const sources: Record<string, Source> = { save: 'Save', open: 'Open', watcher: 'Watcher', ai: 'AI' };
  return sources[currentActivity()?.origin || 'manual'] || 'User';
}

/** The unit of trust is a binding in one live window, never a hostname or active tab. */
export class Project implements ServiceAccess {
  generation = 1;
  private disposed = false;
  private transports = new Map<string, Transport>();
  private lifetime = new AbortController();
  private fileTasks = new AbortController();
  private agents = new AbortController();
  private compatibility = new AbortController();
  private services = new Map<string,AbortController>();
  private accessId: string = randomUUID();
  private granted = false;
  private pause = false;
  private draining = false;
  private stopSwitch?: () => void;
  private pending = new Set<Promise<unknown>>();
  private resources = new Set<{ close(): void; ai: boolean; service: Family }>();
  readonly terminals = new Map<vscode.Terminal, string | undefined>();
  readonly journal: Journal;
  readonly policies = new Map<string, Policy>();
  private currentKey: string;
  private initialProfile: string | null;
  missingProfile = false;

  constructor(readonly service: FileService, readonly folder: FolderStore, readonly saved: SavedConnection,
    private host: ProjectHost, pauseAutomation: boolean) {
    this.initialProfile = saved.profile;
    this.journal = new Journal(folder.root, saved.id, entry =>
      host.changed(this, entry?.ended && !/^(?:db_|ssh_)/.test(entry.action) ? 'files' : 'activity'));
    const profiles = service.getAvailableProfiles();
    this.missingProfile = !!saved.profile && !profiles.includes(saved.profile);
    if (this.missingProfile) this.initialProfile = null;
    for (const profile of [null, ...profiles]) {
      const config = service.getConfig(profile,true);
      const key = this.identity(config, profile);
      const label = JSON.stringify(profile);
      let policy = saved.targets[key];
      if (!policy) {
        policy = defaultPolicy(this.isRemote, pauseAutomation && this.automaticEvents(config));
        if (saved.lastTarget[label] && saved.lastTarget[label] !== key) {
          policy.targetConfirmed = false;
          policy.automationConfirmed = false;
        }
        saved.targets[key] = policy;
      }
      if (!saved.lastTarget[label]) saved.lastTarget[label] = key;
      if (this.isRemote) policy.connectionMode = 'manual';
      this.policies.set(key, policy);
    }
    this.currentKey = this.identity(service.getConfig(this.initialProfile), this.initialProfile);
    service.access = this;
  }

  get secretStorage() { return this.host.secrets; }
  refresh() { if (this.active) this.changed(); }
  get connectionId() { return this.saved.id; }
  get targetId() { return this.currentKey; }
  get environment() { return this.policy.environment; }
  get profile() { return this.initialProfile; }
  get policy() { return this.policies.get(this.currentKey)!; }
  get isRemote() { return this.saved.fileMode === 'remote'; }
  get config() { return this.service.getConfig(); }
  get label() { return [this.saved.label, this.profile===this.environment ? null : this.profile, this.environment].filter(Boolean).join(' · '); }
  get blocked() { return this.saved.blocked || this.folder.state.emergency; }
  get active() { return !this.disposed && !this.folder.failed && this.host.canUse(this); }
  get retired() { return this.disposed; }
  get switching() { return this.pause || this.draining; }
  get manual() { return this.isRemote || this.policy.connectionMode === 'manual'; }
  get legacyFiles() {
    const proof = this.policy.legacyFileGrant;
    return !this.isRemote && !this.manual && !this.policy.aiAccess && !this.policy.revoked &&
      proof?.version === '0.10.0' && proof.targetId === this.targetId && proof.bucket === this.folder.bucket;
  }
  get signal() { return this.lifetime.signal; }
  get aiSignal() { return this.agents.signal; }
  get compatibilitySignal() { return this.compatibility.signal; }
  serviceSignal(service: string): AbortSignal {
    let active = this.services.get(service);
    if (!active) {
      active = new AbortController();
      this.services.set(service, active);
    }
    return active.signal;
  }
  private stopService(service: string) {
    const active = this.services.get(service);
    this.services.delete(service);
    active?.abort();
  }
  get sessionId() { return this.accessId; }
  get pendingCount() { return this.pending.size; }
  get busy() { return this.pending.size + this.resources.size + this.terminals.size; }
  get filesConnected() { return !!this.transports.get(this.targetId)?.live; }
  get sshConnected() { return !!this.sshTransport?.live; }
  get connected() { return this.filesConnected || this.sshConnected; }
  get sshOptions() { return resolveSsh(this.config); }
  get sharedSsh() { return this.sameSsh(this.config); }
  private get sshKey() {
    return this.config.protocol === 'sftp' && this.sameSsh(this.config) ? this.targetId : this.targetId + '-ssh';
  }
  private get sshTransport() { return this.transports.get(this.sshKey); }
  get sshClient() { return this.sshTransport?.ssh; }

  private automaticEvents(config: ServiceConfig) {
    const watcher = config.watcher;
    return !!(config.uploadOnSave || config.downloadOnOpen || watcher?.autoRename ||
      (watcher?.files && (watcher.autoUpload || watcher.autoDelete)));
  }
  private identity(config: ServiceConfig, profile: string | null) {
    return targetKey(this.saved, profile, config, resolveSsh(config));
  }
  private sameSsh(config: ServiceConfig) {
    if (config.protocol !== 'sftp') return false;
    const ssh = resolveSsh(config);
    if (!ssh) return false;
    const endpoint = (node: any) => [node.host?.toLowerCase(), node.port ?? 22, node.username, node.agent, node.privateKeyPath, node.networkInterface];
    const route = (node: any) => JSON.stringify([endpoint(node), ...[].concat(node.hop || []).map(endpoint)]);
    return route(ssh) === route(config);
  }
  private changed(event: ProjectChange = 'state') { this.host.changed(this, event); }
  private newAccess(reconnectingLegacyFiles = false) {
    if (!reconnectingLegacyFiles) {
      this.compatibility.abort();
      this.compatibility = new AbortController();
    }
    const previous = this.agents;
    this.agents = new AbortController();
    this.accessId = randomUUID();
    this.granted = false;
    previous.abort();
    for (const service of [...this.services.keys()]) this.stopService(service);
    for (const resource of [...this.resources]) if (resource.ai) resource.close();
  }
  private endGeneration(event: ProjectChange) {
    ++this.generation;
    this.service.renewTreeIdentity();
    const previous = this.lifetime;
    this.lifetime = new AbortController();
    this.newAccess();
    this.retireFileTasks(event);
    previous.abort(event);
    this.pause = false;
    this.cancelSwitch();
    this.service.cancelTransferTasks();
    for (const terminal of this.terminals.keys()) terminal.dispose();
    this.terminals.clear();
    for (const resource of [...this.resources]) resource.close();
    this.resources.clear();
    const transports = [...this.transports.values()];
    this.transports.clear();
    for (const transport of transports) transport.close();
    this.changed(event);
  }

  private retireFileTasks(reason: ProjectChange) {
    const previous = this.fileTasks;
    this.fileTasks = new AbortController();
    previous.abort(reason);
  }

  private loss(key: string, instance: Transport) {
    if (this.transports.get(key) !== instance) return;
    this.transports.delete(key);
    instance.close();
    if (key !== this.targetId && key !== this.sshKey) return;
    // An unscoped 0.10 file call can retry a read on its already approved
    // Automatic destination. Do not retain an explicit session ID or any
    // personal SSH channel across that reconnect.
    if (key === this.targetId && this.legacyFiles && !this.switching && !this.blocked) {
      ++this.generation;
      this.service.renewTreeIdentity();
      this.newAccess(true);
      if (this.sharedSsh) {
        for (const terminal of this.terminals.keys()) terminal.dispose();
        this.terminals.clear();
        for (const resource of [...this.resources]) if (resource.service === 'ssh') resource.close();
      }
      this.changed('lost');
      return;
    }
    if (!this.connected || this.isRemote) {
      this.endGeneration('lost');
      return;
    }
    // A separate FTP control connection and a console can fail independently.
    const family = key === this.targetId ? 'files' : 'ssh';
    this.stopService(family);
    if (family === 'ssh') {
      for (const service of [...this.services.keys()]) if (service.startsWith('db:')) this.stopService(service);
      for (const terminal of this.terminals.keys()) terminal.dispose();
      this.terminals.clear();
    } else {
      this.service.renewTreeIdentity();
      this.retireFileTasks('lost');
      this.service.cancelTransferTasks();
    }
    for (const resource of [...this.resources]) if (resource.service === family) resource.close();
    this.changed('lost');
  }

  register(service: Family, ai: boolean, close: () => void): () => void {
    const resource = { service, ai, close: () => { if (this.resources.delete(resource)) close(); } };
    this.resources.add(resource);
    return () => { this.resources.delete(resource); };
  }
  track<T>(task: Promise<T>): Promise<T> {
    this.pending.add(task);
    const release = () => { this.pending.delete(task); };
    task.then(release, release);
    return task;
  }
  canAutomate(): boolean {
    return this.active && trusted() && !this.blocked && !this.switching && !this.missingProfile &&
      !this.isRemote && this.policy.targetConfirmed && this.policy.automationConfirmed &&
      (!this.manual || this.filesConnected);
  }
  state(): string {
    if (!trusted()) return 'untrusted';
    if (!this.active || this.blocked || this.missingProfile || !this.policy.targetConfirmed) return 'blocked';
    if (this.policy.aiAccess === 'disabled') return 'disabled';
    if (this.policy.revoked) return 'revoked';
    if (this.legacyFiles) return this.connected ? 'granted' : 'readyToConnect';
    if (!this.policy.aiAccess) return 'policyRequired';
    if (!this.connected) return !this.manual && this.policy.aiAccess === 'onConnect' ? 'readyToConnect' : 'disconnected';
    if (this.policy.aiAccess === 'manual' && !this.granted) return 'awaitingGrant';
    return 'granted';
  }
  assertLive(generation: number, continuation = false) {
    requireTrust();
    if (this.disposed || generation !== this.generation) throw codeError('session_revoked', 'The selected connection has changed.');
    if (!this.active) throw codeError('binding_unavailable', 'Check the private binding and other windows using this folder.');
    const scope = activeScope();
    const resuming = scope?.resuming && !scope.ai && scope.service === this.service;
    if (this.blocked && (!resuming || this.folder.state.emergency)) throw codeError('disconnected', 'Connect the project explicitly to resume.');
    if (this.missingProfile || !this.policy.targetConfirmed) throw codeError('target_required', 'Confirm the destination in Set Up Project Access.');
    if (this.switching && !continuation) throw codeError('switch_pending', 'Finish or cancel the profile change first.');
  }
  bind(config: ServiceConfig, profile: string | null) {
    const generation = this.generation;
    const binding = this.signal;
    const id = this.identity(config, profile);
    const rules = this.policies.get(id);
    if (!rules) throw codeError('target_changed', 'The destination changed. Reload the configuration and confirm it.');
    config.targetId = id;
    config.targetProfile = profile;
    config.privateBackupConfirmed = rules.privateBackupConfirmed && rules.privateBackupFolder === config.backup.folder;
    config.requireManualConnection = this.isRemote || rules.connectionMode === 'manual';
    config.remoteMode = this.isRemote;
    config.privateStageDirectory = rules.privateDirectory;
    config.assertCurrent = (file?: string) => {
      const scope = activeScope();
      const implicit = scope?.implicitLocal && this.legacyFiles && binding === this.signal;
      this.assertLive(implicit ? this.generation : generation, scope?.service === this.service);
      scope?.check();
      if (!rules.targetConfirmed) throw codeError('target_required', 'Confirm this profile before use.');
      if (scope && this.service !== scope.service) throw codeError('wrong_connection', 'The operation belongs to a different connection.');
      if (id !== this.currentKey && (scope?.ai || config.requireManualConnection || this.isRemote)) {
        throw codeError('session_required', 'Select and connect this profile in the editor.');
      }
      if (file && !this.isRemote) checkLocal(this.service, config, file, this.folder.root, !!scope?.ai);
    };
  }
  guard(generation = this.generation, ai = false, session = this.accessId, implicit = false): () => void {
    const binding = this.signal;
    return () => {
      if (implicit && this.legacyFiles && binding === this.signal) {
        this.assertLive(this.generation,true);
        return;
      }
      this.assertLive(generation, true);
      if (ai && (this.accessId !== session || !['granted', 'readyToConnect'].includes(this.state()))) {
        throw codeError('session_revoked', 'Access has changed. Check project capabilities again.');
      }
    };
  }

  async connect(family: Family, interactive: boolean, config = this.config, silent = false) {
    const target = config.targetId!;
    const ssh = family === 'ssh';
    const key = ssh ? this.sshKey : target;
    const rules = this.policies.get(target)!;
    const guard = config.assertCurrent!;
    guard();
    const separate = ssh && key !== this.targetId;
    const options = separate || this.sameSsh(config) ? resolveSsh(config) : getHostInfo(config);
    if (!options) throw codeError('ssh_unavailable', 'Configure a separate SSH connection first.');
    const existing = this.transports.get(key);
    if (existing && !existing.live && !existing.starting) {
      this.loss(key, existing);
      guard();
    }
    let instance = this.transports.get(key);
    if (!instance) {
      if (!interactive && (this.isRemote || rules.connectionMode === 'manual')) {
        throw codeError('session_required', 'Use SFTP: Connect Project first.');
      }
      if (!interactive && ssh && !(rules.autoServices && rules.aiAccess === 'onConnect' && !rules.revoked)) {
        throw codeError('session_required', 'Open SSH in the editor or allow automatic server actions.');
      }
      const legacy = !this.isRemote && !separate && this.host.legacyCredential(this, config);
      const created = new Transport(key, this.host.secrets, legacy, () => this.loss(key, created));
      this.transports.set(key, created);
      instance = created;
    } else if (!interactive && !instance.live && (this.isRemote || rules.connectionMode === 'manual')) {
      throw codeError('session_required', 'Wait for manual sign-in to complete.');
    }
    const isNew = !instance.live;
    const unattended = !interactive && (silent || !!activeScope()?.ai || ssh);
    try {
      const result = await instance.connect({
        ...options, debug: () => undefined, protocol: ssh ? 'sftp' : config.protocol, workspace: this.service.workspace,
        remoteTimeOffsetInHours: config.remoteTimeOffsetInHours || 0,
      }, guard, unattended);
      guard();
      if (isNew) this.changed();
      return result;
    } catch (error) {
      if (!instance.live && this.transports.get(key) === instance) {
        this.transports.delete(key);
        instance.close();
        this.changed();
      }
      throw error;
    }
  }

  async openFiles(config: ServiceConfig, unattended: boolean): Promise<FileSystem> {
    const guard = config.assertCurrent;
    if (!guard) throw codeError('session_revoked', 'This service reference is no longer valid.');
    guard();
    if (this.isRemote && !activeScope()) throw codeError('remote_workspace_required', 'Use the Remote file commands.');
    const cached = this.transports.get(config.targetId!);
    const reused = cached?.live;
    let fs;
    try { fs = await this.connect('files', false, config, unattended); }
    catch (error) {
      // Only a failed idle probe: the caller has not received a writable handle.
      if (!reused || !activeScope()?.implicitLocal || !this.legacyFiles || cached?.live) throw error;
      guard();
      fs = await this.connect('files', false, config, unattended);
    }
    if (config.protocol === 'sftp') await (fs.getClient() as SSHClient).ensureSftp(guard);
    guard();
    return fs;
  }

  async diagnostic<T>(family: Family, task: (fs: import('../core/fs').RemoteFileSystem) => Promise<T>) {
    const release = reserveDiagnostic(this);
    if (!release) throw codeError('busy','Wait for an active diagnostic or cancel it before starting another test.');
    try { return await this.track(this.testTransport(family,task)); }
    finally { release(); }
  }

  private async testTransport<T>(family: Family, task: (fs: import('../core/fs').RemoteFileSystem) => Promise<T>) {
    const config = this.config;
    const generation = this.generation;
    this.assertLive(generation);
    const guard = this.guard(generation);
    const key = family === 'ssh' ? this.sshKey : this.targetId;
    const existing = this.transports.get(key);
    if (existing?.starting) throw codeError('busy', 'Wait for sign-in to finish.');
    if (existing?.live) {
      const connection = await existing.reuse(guard);
      guard();
      const result = await task(connection);
      guard();
      return result;
    }
    const option = family === 'ssh' || this.sameSsh(config) ? resolveSsh(config) : getHostInfo(config);
    if (!option) throw codeError('ssh_unavailable', 'Configure SSH before testing this service.');
    const legacy = !this.isRemote && key === this.targetId && this.host.legacyCredential(this, config);
    const transport = new Transport(key, this.host.secrets, legacy, () => transport.close());
    const release = this.register(family, false, () => transport.close());
    try {
      const connection = await transport.connect({ ...option, debug: () => undefined,
        workspace: this.service.workspace, remoteTimeOffsetInHours: config.remoteTimeOffsetInHours || 0 }, guard, false);
      guard();
      const result = await task(connection);
      guard();
      return result;
    } finally { transport.close(); release(); }
  }

  async openSsh(interactive: boolean) {
    await this.connect('ssh', interactive);
    const client = this.sshClient;
    if (!client) throw codeError('ssh_unavailable', 'SSH is not connected.');
    return client;
  }
  async explicit(family: Family) {
    requireTrust();
    if (this.folder.state.emergency) throw codeError('disconnected', 'Clear the workspace emergency block first.');
    const epoch = this.generation;
    if (!this.saved.blocked && !this.policy.revoked) return this.connect(family, true);
    // Keep an explicit block in place until the requested login succeeds.
    // Failed or cancelled authentication cannot re-enable background work.
    const prior = this.accessId;
    return inScope({service:this.service,ai:false,resuming:true,signal:this.signal,
      check:()=>{ if (this.generation !== epoch || this.accessId !== prior) throw codeError('session_revoked','Sign-in cancelled.'); },
      approveLocal:async()=>false},async()=>{
      const connection = await this.connect(family,true);
      this.assertLive(epoch);
      if (this.accessId !== prior) throw codeError('session_revoked','Sign-in cancelled.');
      this.saved.blocked = false;
      this.policy.revoked = false;
      this.newAccess();
      await this.folder.save();
      this.changed();
      return connection;
    });
  }
  async grant() {
    const generation = this.generation;
    this.assertLive(generation);
    if (!this.connected || !this.policy.aiAccess || this.policy.aiAccess === 'disabled') {
      throw codeError('grant_required', 'Select an access policy and connect the project first.');
    }
    this.newAccess();
    const session = this.accessId;
    const policy = this.policy;
    this.policy.revoked = false;
    await this.folder.save();
    this.assertLive(generation);
    if (this.accessId !== session || this.policy !== policy || !this.connected) {
      throw codeError('session_revoked', 'The session changed. Check the destination before granting access again.');
    }
    this.granted = true;
    this.changed();
  }
  async revoke() {
    this.cancelSwitch();
    // Invalidate pending editors of the old policy as well as running jobs.
    this.setPolicy({ ...this.policy, revoked: true });
    this.newAccess();
    this.changed('revoked');
    await this.folder.save();
  }
  private setPolicy(next: Policy) {
    this.saved.targets[this.currentKey] = next;
    this.policies.set(this.currentKey, next);
  }
  async changePolicy(next: Policy) {
    requireTrust();
    if (!this.active || this.switching || this.missingProfile || !this.policy.targetConfirmed) {
      throw codeError('target_required','Choose and confirm the current profile first.');
    }
    const prior = this.policy;
    // Only a new explicit sign-in or a grant may lift a previous revocation.
    if (prior.revoked !== next.revoked) next = { ...next, revoked: prior.revoked };
    const modeChanged = prior.connectionMode !== next.connectionMode;
    if (this.isRemote && next.connectionMode !== 'manual') throw codeError('manual_required', 'Remote requires a manual connection.');
    if (modeChanged) this.endGeneration('closed');
    else if (prior.aiAccess !== next.aiAccess || prior.environment !== next.environment) this.newAccess();
    else {
      const changed = (...keys: (keyof Policy)[]) => keys.some(key => JSON.stringify(prior[key]) !== JSON.stringify(next[key]));
      if (changed('files','askChanges','directOverwrite','privateDirectory','privateBackupConfirmed','privateBackupFolder')) {
        this.stopService('files');
      }
      if (changed('sshCommands','actions','actionPins','customActions','errorLog','workingDirectory','directoryConfirmed','autoServices')) {
        this.stopService('ssh');
      }
      for (const db of prior.databases) {
        const replacement = next.databases.find(row => row.databaseId === db.databaseId);
        if (JSON.stringify(db) !== JSON.stringify(replacement) || changed('autoServices')) this.stopService('db:' + db.databaseId);
      }
    }
    this.setPolicy(next);
    await this.folder.save();
    this.changed('revoked');
  }
  async confirmTarget() {
    requireTrust();
    this.policy.targetConfirmed = true;
    this.policy.automationConfirmed = true;
    this.saved.lastTarget[JSON.stringify(this.profile)] = this.targetId;
    await this.folder.save();
    this.changed();
  }
  async switchProfile(profile: string | null, finish: boolean) {
    if (profile !== null && !this.service.getAvailableProfiles().includes(profile)) {
      throw codeError('profile_missing', 'Choose an existing profile.');
    }
    const generation = this.generation;
    if (finish) {
      this.draining = true;
      const cancelled = new Promise<void>(resolve => { this.stopSwitch = resolve; });
      while (this.pending.size && this.draining && generation === this.generation) {
        await Promise.race([Promise.allSettled([...this.pending]), cancelled]);
      }
      if (!this.draining || generation !== this.generation) return false;
    }
    this.endGeneration('closed');
    this.initialProfile = profile;
    this.saved.profile = profile;
    this.missingProfile = false;
    this.currentKey = this.identity(this.service.getConfig(profile), profile);
    await this.folder.save();
    this.service.reloadWatcher();
    this.changed('profile');
    return true;
  }
  cancelSwitch() { this.draining = false; this.stopSwitch?.(); this.stopSwitch = undefined; }
  setPaused(value: boolean) { this.pause = value; this.changed(); }
  get finishing() { return this.draining; }
  closeFiles() {
    const active = this.transports.get(this.targetId);
    if (active) this.loss(this.targetId, active);
  }
  disconnect() {
    this.saved.blocked = true;
    this.endGeneration('closed');
    return this.folder.save();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.journal.retainUntilSettled(this.pending);
    this.endGeneration('closed');
  }

  async approveLocal(kind: string, command: string, signature: string, stable: boolean) {
    const check = this.guard();
    check();
    if (stable && this.policy.approvedHooks[kind] === signature) return true;
    const approve = stable ? 'Trust This Action' : 'Run Once';
    const result = await vscode.window.showWarningMessage(this.label + ' · Run a local ' + kind + '?', {
      modal: true, detail: 'Runs on this computer in ' + this.service.workspace + '\n' + JSON.stringify(command),
    }, approve);
    check();
    if (result !== approve) return false;
    if (stable) {
      this.policy.approvedHooks[kind] = signature;
      await this.folder.save();
    }
    return true;
  }

  run<T>(config: ServiceConfig, action: string, file: string, fn: () => Promise<T>, finalSave = false): Promise<T> {
    const inherited = activeScope();
    if (inherited) {
      config.assertCurrent?.();
      return fn();
    }
    const source = origin();
    if (source !== 'User' && !this.canAutomate()) throw codeError('automation_paused', 'Automatic transfers are paused.');
    if (!finalSave) config.assertCurrent?.();
    if (config.requireManualConnection && !this.filesConnected) throw codeError('session_required', 'Connect the project first.');
    const guard = this.guard();
    const signal = this.fileTasks.signal;
    const check = () => {
      guard();
      if (signal.aborted) throw codeError('session_revoked','The file connection has closed. Review the current destination.');
    };
    const scope = { service: this.service, ai: false, signal, check, approveLocal: this.approveLocal.bind(this) };
    return this.track(inScope(scope, async () => {
      config.assertCurrent?.();
      if (currentTrace() || !/^(?:upload|sync|removeRemote|rename|move|create|download|restore)/.test(action)) return fn();
      const target = { ...this.traceTarget(), targetId:config.targetId!, profile:config.targetProfile ?? null,
        environment:this.policies.get(config.targetId!)!.environment };
      // One editor selection may fan out across files, profiles and services.
      // Reuse a durable record within one destination. Its owner finishes it
      // after all selected files settle, including rejected items.
      const invocation = currentActivity();
      const parts = !this.isRemote && invocation?.parts;
      const key = target.targetId + ':' + this.generation + ':' + action;
      const part = (parts && parts.get(key)) || {
        trace:new Trace(this.journal, target, source, action, check), outcome:'completed' as const,
      };
      if (parts) parts.set(key, part);
      const trace = part.trace;
      trace.entry.batchId = invocation?.batchId;
      return withTrace(trace, async () => {
        try {
          if (parts && (action==='upload file' || action==='download file')) await trace.plan([{path:file}]);
          const result = await fn();
          if (!parts) await trace.finish('completed');
          return result;
        } catch (error) {
          const stopped = scope.signal.reason === 'closed' &&
            trace.entry.items.every(item => ['not_sent', 'refused', 'skipped'].includes(item.state));
          const outcome = stopped ? 'cancelled' : 'failed';
          if (parts) part.outcome = outcome;
          else await trace.finish(outcome);
          throw error;
        }
      });
    }));
  }
  traceTarget() {
    return { connectionId: this.connectionId, targetId: this.targetId, profile: this.profile, environment: this.environment };
  }
}
