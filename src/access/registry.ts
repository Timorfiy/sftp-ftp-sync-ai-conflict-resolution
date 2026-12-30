import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { randomUUID } from 'crypto';
import { getConfigPath, loadConfigEntries, previewConfigEntries } from '../modules/config';
import { createFileService, disposeFileService, getBasePath, migrateLoadedServiceCredentials, setInvalidContexts } from '../modules/serviceManager';
import { setConfigurationReload } from '../modules/fileActivityMonitor';
import { localPathContains, localPathKey, registerLocalPathRoot } from '../helper/localPaths';
import { setContextValue } from '../host';
import { SETTING_KEY_REMOTE } from '../constants';
import { activityStore } from '../modules/activity';
import type FileService from '../core/fileService';
import type { ServiceConfig } from '../core/fileService';
import { workspaceBucketId } from '../fileHandlers/transfer/conflictStateStore';
import { FolderStore, localIdentity, newConnection, SavedConnection, RemoteBinding } from './state';
import { Project, ProjectChange, ProjectHost } from './project';
import { codeError, digest, privateDirectory, SerialWrites } from './storage';
import { requireTrust, trusted } from './guards';
import app from '../app';

function sameLocation(a: ServiceConfig, b: ServiceConfig) {
  return a.host?.toLowerCase() === b.host?.toLowerCase() && a.username === b.username &&
    a.port === b.port && a.protocol === b.protocol && a.secure === b.secure;
}
function exists(pid: number) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; }
}

/** Only one extension host in the same editor data directory can own an open root. */
async function claimWindow(root: string, bucket: string) {
  const parent = path.join(root, 'owners');
  await privateDirectory(parent);
  const filename = path.join(parent, bucket + '.owner');
  const token = randomUUID();
  const marker = process.pid + ' ' + token;
  try {
    await fs.promises.writeFile(filename, marker, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const stat = await fs.promises.lstat(filename);
    if (!stat.isFile() || stat.size > 100) throw codeError('state_invalid', 'Check the private window record.');
    const previous = await fs.promises.readFile(filename, 'utf8');
    const pid = Number(previous.split(' ')[0]);
    if (!pid || exists(pid)) throw codeError('ambiguous_workspace', 'This folder is already open in another SFTP window. Close it and reload.');
    const recovery = filename + '.recovery';
    await fs.promises.writeFile(recovery, marker, { mode: 0o600, flag: 'wx' });
    try {
      if (await fs.promises.readFile(filename, 'utf8') !== previous) throw codeError('ambiguous_workspace', 'Reload the workspace.');
      await fs.promises.unlink(filename);
      await fs.promises.writeFile(filename, marker, { mode: 0o600, flag: 'wx' });
    } finally { await fs.promises.unlink(recovery); }
  }
  return async () => {
    if (await fs.promises.readFile(filename, 'utf8').catch(() => '') === marker) {
      await fs.promises.unlink(filename);
    }
  };
}

/** A 0.10 process knows the v2 path and can read a new local file through it even without an editor. */
async function isolateLegacy(storage: string, workspace: string, root: string) {
  const bucket = workspaceBucketId(workspace);
  const source = path.join(storage, 'conflict-state-v2', 'workspaces', bucket);
  const stat = await fs.promises.lstat(source).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  if (!stat) return false;
  if (!stat.isDirectory() || stat.isSymbolicLink()) throw codeError('state_invalid', 'The old conflict directory cannot be verified.');
  const parent = path.join(root, 'legacy', bucket);
  await privateDirectory(parent);
  await fs.promises.rename(source, path.join(parent, randomUUID()));
  return true;
}

function remoteConfig(saved: SavedConnection) {
  const data = saved.remote;
  if (!data) throw codeError('binding_unavailable', 'Restore the private Remote binding.');
  const project = (binding:RemoteBinding) => {
    const { workingDirectory, ...files } = binding;
    return { ...files, protocol: 'sftp', connectTimeout: files.connectTimeout ?? 15000, name: saved.label,
      ssh: workingDirectory ? { workingDirectory } : undefined,
      remoteExplorer: { order: 0, enableDragAndDrop: true }, uploadOnSave: false, downloadOnOpen: false };
  };
  const profiles = Object.fromEntries(Object.entries(saved.remoteProfiles || {}).map(([name,value])=>[name,project(value)]));
  return { ...project(data), profiles };
}
interface Folder {
  store: FolderStore;
  release?: () => Promise<void>;
  releasePath: () => void;
  ready: boolean;
  reloading?: { count: number; unchanged: Set<Project> };
  watchers: vscode.Disposable[];
  queue: SerialWrites;
  services: Map<string, { project: Project; signature: string }>;
  configurations: any[];
  failed?: string;
}

/** A changed child can take ownership from a parent, and a removed child
 * must not fall through to its parent while routing is being rebuilt. */
function unchangedLocals(folder: Folder, loaded?: ReturnType<typeof previewConfigEntries>): Set<Project> {
  const keep = new Set<Project>();
  const pending = folder.reloading;
  if (!folder.ready || (pending && !pending.unchanged.size)) return keep;
  const locals = [...folder.services.values()].filter(({project}) => !project.isRemote && !project.retired);
  if (locals.length < 2 || locals.some(({project}) => !project.saved.localKey || !project.service.baseDir)) return keep;
  const workspace = folder.store.workspace;
  const next = loaded ?? previewConfigEntries(workspace);
  if (!next || next.errors.some(error => !error.context)) return keep;
  const previous = new Map(locals.map(item => [item.project.saved.localKey, item]));
  const changed = new Set(next.errors.map(error => getBasePath(error.context!, workspace)));
  for (const raw of next.configs) {
    const prior = previous.get(localIdentity(raw));
    if (prior && !keep.has(prior.project) && prior.signature === digest(JSON.stringify(raw))) {
      keep.add(prior.project);
    } else changed.add(getBasePath(raw.context, workspace));
  }
  for (const {project} of locals) if (!keep.has(project)) changed.add(project.service.baseDir);
  for (const root of changed) {
    if (!localPathContains(workspace, root)) return new Set();
    for (const project of keep) {
      const base = project.service.baseDir;
      if (localPathContains(base, root) || localPathContains(root, base)) keep.delete(project);
    }
  }
  // Never expand access in response to a queued notification or a later
  // read. All snapshots must agree on the same live Project object.
  if (pending) for (const project of keep) if (!pending.unchanged.has(project)) keep.delete(project);
  return keep;
}

export class Projects implements ProjectHost {
  private folders = new Map<string, Folder>();
  private listeners = new vscode.EventEmitter<{ project?: Project; event: ProjectChange | 'roots' }>();
  readonly onChange = this.listeners.event;
  readonly root: string;
  readonly secrets: vscode.SecretStorage;
  private refreshTimer?: ReturnType<typeof setTimeout>;
  private reloadTree = false;
  private disposed = false;
  private diagnostics = vscode.languages.createDiagnosticCollection('sftp-sync-ai');
  private selected?: Project;
  private subscriptions: vscode.Disposable[] = [];

  constructor(readonly context: vscode.ExtensionContext) {
    this.root = path.join(context.globalStorageUri.fsPath, 'access-v1');
    this.secrets = context.secrets;
  }
  get all() { return [...this.folders.values()].flatMap(folder => [...folder.services.values()].map(item => item.project)); }
  get stores() { return [...this.folders.values()].map(f => f.store); }
  get selection() { return this.selected && this.all.includes(this.selected) ? this.selected : undefined; }
  select(project: Project) {
    if (this.selected === project) return;
    this.selected = project;
    this.listeners.fire({project,event:'state'});
  }
  find(service?: FileService) { return this.all.find(p => p.service === service); }
  localConfigs(store: FolderStore) { return this.folders.get(localPathKey(store.workspace))?.configurations || []; }

  canUse(project: Project) {
    const folder = this.folders.get(localPathKey(project.service.workspace));
    return !this.disposed && !!folder?.ready && !!folder.release &&
      (!folder.reloading || project.isRemote || folder.reloading.unchanged.has(project)) &&
      folder.services.get(project.connectionId)?.project === project;
  }
  legacyCredential(project: Project, config: ServiceConfig): boolean {
    if (project.isRemote || config.hop) return false;
    const matches = this.all.filter(p => !p.isRemote).flatMap(p =>
      [null, ...p.service.getAvailableProfiles()].map(profile => ({ p, config: p.service.getConfig(profile) })))
      .filter(item => sameLocation(item.config, config));
    // The v2 tuple has no route or profile. Never guess across different logical bindings.
    return matches.every(item => item.p === project && !item.config.hop && item.config.remotePath === config.remotePath);
  }

  changed(project: Project, event: ProjectChange) {
    if (this.disposed) return;
    if (event === 'activity') { activityStore.changed(); return; }
    this.listeners.fire({ project, event });
    if (event === 'lost') {
      void vscode.window.showWarningMessage(project.label + ' · Connection lost. Check Activity before retrying.', 'View Activity')
        .then(choice => choice ? vscode.commands.executeCommand('sftpSyncAI.activity.open') : undefined);
    }
    this.refresh(event !== 'state' && event !== 'revoked');
  }
  private refresh(structure = true) {
    this.reloadTree ||= structure;
    if (this.refreshTimer || this.disposed) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = undefined;
      setContextValue('hasConfig', this.all.length > 0);
      activityStore.changed();
      if (this.reloadTree) void app.remoteExplorer?.refresh();
      else app.remoteExplorer?.refreshStatus();
      this.reloadTree = false;
    }, 100);
  }

  async start() {
    if (!trusted()) return;
    await privateDirectory(this.root);
    setConfigurationReload(workspace => this.reload(workspace));
    for (const folder of vscode.workspace.workspaceFolders || []) await this.add(folder);
    await this.migrate();
    this.subscriptions.push(
      vscode.workspace.onDidChangeWorkspaceFolders(event => {
        for (const folder of event.removed) void this.remove(folder.uri.fsPath);
        void Promise.all(event.added.map(folder => this.add(folder))).then(() => this.migrate());
        this.listeners.fire({event: 'roots'});
      }),
      vscode.workspace.onDidChangeConfiguration(event => {
        if (!trusted()) {
          for (const p of this.all) p.dispose();
          this.listeners.fire({event: 'roots'});
        } else if (event.affectsConfiguration(SETTING_KEY_REMOTE)) {
          for (const folder of this.folders.values()) void this.reload(folder.store.workspace, true);
        }
      }),
    );
  }
  private async migrate() {
    try { await migrateLoadedServiceCredentials(); }
    catch { void vscode.window.showWarningMessage('Saved credentials could not be verified. Check Secret Storage.'); }
  }
  private async add(folder: vscode.WorkspaceFolder) {
    if (folder.uri.scheme !== 'file' || this.disposed || !trusted()) return;
    const workspace = folder.uri.fsPath;
    const key = localPathKey(workspace);
    if (this.folders.has(key)) return;
    const releasePath = registerLocalPathRoot(workspace);
    try {
      const store = new FolderStore(this.root, workspace, this.context.globalState);
      const entry: Folder = { store, releasePath, ready: false, watchers: [], queue: new SerialWrites(),
        services: new Map(), configurations: [] };
      this.folders.set(key, entry);
      entry.release = await claimWindow(this.root, store.bucket);
      if (await isolateLegacy(this.context.globalStorageUri.fsPath, workspace, this.root)) {
        void vscode.window.showInformationMessage('SFTP Sync AI has been updated. Restart your MCP connection to continue.', 'View Instructions')
          .then(choice => choice ? vscode.commands.executeCommand('sftpSyncAI.projectHelp') : undefined);
      }
      await store.load();
      await this.reload(workspace);
    } catch (error) {
      const current = this.folders.get(key);
      if (!current) releasePath();
      else current.failed = error.code || 'state_invalid';
      void vscode.window.showErrorMessage('SFTP · ' + folder.name + ' · ' +
        (error.code === 'ambiguous_workspace' ? 'Already in use by another window. Close it and reload.'
          : 'Private settings could not be verified. Use Set Up Project Access to recover the binding.'));
    } finally { this.listeners.fire({event: 'roots'}); }
  }
  private async remove(workspace: string) {
    const key = localPathKey(workspace);
    const folder = this.folders.get(key);
    if (!folder) return;
    folder.ready = false;
    this.folders.delete(key);
    for (const {project} of folder.services.values()) disposeFileService(project.service);
    folder.watchers.forEach(w => w.dispose());
    setInvalidContexts(workspace, []);
    folder.releasePath();
    this.diagnostics.delete(vscode.Uri.file(getConfigPath(workspace)));
    await folder.queue.flush();
    await folder.store.flush();
    await Promise.all([...folder.services.values()].map(item => item.project.journal.flush()));
    await folder.release?.();
    this.refresh();
    this.listeners.fire({event:'roots'});
  }
  reload(workspace: string, dependency: string | boolean = false) {
    const folder = this.folders.get(localPathKey(workspace));
    if (!folder || !folder.release || this.disposed || folder.store.failed) return Promise.resolve();
    // A changed input is invalid immediately, before the next asynchronous
    // read. It does not own the other connections in this workspace.
    if (dependency) {
      for (const {project} of folder.services.values()) {
        const service = project.service;
        const affected = dependency === true ? service.usesEditorRemote :
          [...service.dependencies].some(file=>localPathKey(file)===localPathKey(dependency));
        if (affected) project.dispose();
      }
    } else {
      folder.reloading = { count: (folder.reloading?.count || 0) + 1, unchanged: unchangedLocals(folder) };
    }
    app.fsCache.clear();
    return folder.queue.run(async () => {
      try {
        requireTrust();
        await this.load(folder);
        folder.failed = undefined;
        folder.ready = true;
      } catch {
        for (const {project} of folder.services.values()) {
          if (!project.isRemote) {
            disposeFileService(project.service);
            folder.services.delete(project.connectionId);
          }
        }
        folder.ready = !folder.store.failed;
        this.watch(folder, []);
        setInvalidContexts(workspace, ['.']);
        void vscode.window.showErrorMessage('SFTP · Local services paused. Fix the project configuration or private storage.');
      } finally {
        if (!dependency && folder.reloading && --folder.reloading.count === 0) folder.reloading = undefined;
        this.refresh();
        this.listeners.fire({event:'roots'});
      }
    });
  }

  private watch(folder: Folder, dependencies: string[]) {
    for (const old of folder.watchers) old.dispose();
    folder.watchers = [];
    const config = getConfigPath(folder.store.workspace);
    for (const file of new Set([config, ...dependencies])) {
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(path.dirname(file), path.basename(file)));
      const reload = () => { void this.reload(folder.store.workspace, file === config ? false : file); };
      folder.watchers.push(watcher, watcher.onDidChange(reload), watcher.onDidCreate(reload), watcher.onDidDelete(reload));
    }
  }

  private async load(folder: Folder) {
    const {store} = folder;
    const state = store.state;
    const workspace = store.workspace;
    const loaded = await loadConfigEntries(workspace);
    if (this.disposed || !this.folders.has(localPathKey(workspace))) return;
    // An external writer may have changed the document again since the
    // notification. Narrow access before rebuilding routes or saving state.
    if (folder.reloading) folder.reloading.unchanged = unchangedLocals(folder, loaded);
    const {configs, errors} = loaded;
    folder.configurations = configs;
    const before = JSON.stringify(state);
    const needed = new Map<string, {config: any; saved: SavedConnection; signature: string; risk: boolean}>();
    const indexes = new Set<string>();
    const invalid: string[] = errors.map(e => e.context || '.');
    const diagnostics = [...errors.map(e => new vscode.Diagnostic(new vscode.Range(e.line ?? 0, e.column ?? 0, e.line ?? 0, e.endColumn ?? 1),
      e.message, vscode.DiagnosticSeverity.Error))];
    for (const warning of loaded.warnings || []) {
      diagnostics.push(new vscode.Diagnostic(new vscode.Range(warning.line ?? 0, warning.column ?? 0, warning.line ?? 0,
        warning.endColumn ?? 1), warning.message, vscode.DiagnosticSeverity.Warning));
    }
    const defaults = new Set(configs.map(c => c.defaultProfile).filter(Boolean));
    const currentKeys = new Set(configs.map(localIdentity));
    for (const raw of configs) {
      const key = localIdentity(raw);
      if (indexes.has(key) || configs.filter(c => localIdentity(c) === key).length > 1) {
        invalid.push(raw.context || '.');
        diagnostics.push(new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1),
          'Duplicate service name and context. Use distinct connection names.', vscode.DiagnosticSeverity.Error));
        continue;
      }
      indexes.add(key);
      let saved = state.connections.find(c => c.localKey === key);
      if (!saved) {
        // A display-name edit must not turn a blocked Manual service into a
        // fresh Automatic one. Preserve the binding only for an unambiguous
        // in-place rename with every other setting unchanged.
        const previous = state.connections.filter(c=>c.localKey && !currentKeys.has(c.localKey) &&
          (localIdentity({context:raw.context,name:c.label})===c.localKey || localIdentity({context:raw.context})===c.localKey));
        const prior = previous.length===1 && previous[0].fileMode==='local' ? previous[0] : undefined;
        const oneContext = configs.filter(c=>localIdentity({context:c.context})===localIdentity({context:raw.context})).length===1;
        if (prior && oneContext && folder.services.get(prior.id)?.signature===digest(JSON.stringify({...raw,name:prior.label}))) {
          saved = prior;
          saved.label = raw.name || path.basename(workspace);
          saved.localKey = key;
        } else {
          saved = newConnection(raw.name || path.basename(workspace), key, raw.defaultProfile);
          saved.blocked = previous.length>0;
          state.connections.push(saved);
        }
      }
      if (saved.fileMode === 'remote') continue;
      const risk = [...defaults].some(other => other !== saved!.profile && raw.profiles?.[String(other)]);
      needed.set(saved.id, {config: raw, saved, signature: digest(JSON.stringify(raw)), risk});
    }
    for (const saved of state.connections.filter(c => c.fileMode === 'remote')) {
      if (!saved.remote) {
        void vscode.window.showErrorMessage('SFTP · Restore the Remote binding for ' + saved.label + ' in Set Up Project Access.');
        continue;
      }
      needed.set(saved.id, {config: remoteConfig(saved), saved, signature: digest(JSON.stringify([saved.remote,saved.remoteProfiles])), risk:false});
    }
    const order = [...needed.keys()];
    const previous = new Map<string,Project['journal']>();
    for (const [id, current] of folder.services) {
      const target = needed.get(id);
      if (target && current.signature === target.signature && !current.project.retired && target.saved.fileMode ===
          (current.project.isRemote ? 'remote' : 'local')) {
        needed.delete(id);
        continue;
      }
      if (target) previous.set(id,current.project.journal);
      disposeFileService(current.project.service);
      folder.services.delete(id);
    }
    for (const {config, saved, signature, risk} of needed.values()) {
      try {
        let project!: Project;
        const service = createFileService(config, workspace, service => {
          service.completeProfiles = saved.fileMode === 'remote';
          project = new Project(service, store, saved, this, risk);
        });
        try { await project.journal.load(previous.get(saved.id)); }
        catch (error) { disposeFileService(service); throw error; }
        folder.services.set(saved.id, {project, signature});
        if (project.missingProfile || !project.policy.targetConfirmed || !project.policy.automationConfirmed) {
          const message = project.missingProfile ? 'Choose a replacement for the missing profile.'
            : 'Automatic transfers paused. Check ' + (project.profile || 'base') + ' on ' +
              project.config.host + ':' + project.config.port + ' before sending files.';
          void vscode.window.showWarningMessage(saved.label + ' · ' + message, 'Review Destination')
            .then(choice => choice ? vscode.commands.executeCommand('sftpSyncAI.projectAccess', project.connectionId) : undefined);
        }
      } catch {
        invalid.push(config.context || '.');
        diagnostics.push(new vscode.Diagnostic(new vscode.Range(0,0,0,1),
          saved.label + ' could not be activated. Verify the profile, route, paths and private storage.', vscode.DiagnosticSeverity.Error));
      }
    }
    // Replacing a single service must not move that row below its neighbours.
    folder.services = new Map(order.filter(id=>folder.services.has(id)).map(id=>[id,folder.services.get(id)!]));
    const dependencies = [...folder.services.values()].flatMap(({project})=>[...project.service.dependencies]);
    this.watch(folder,[...(loaded.dependencies || []), ...dependencies]);
    if (before !== JSON.stringify(state)) await store.save();
    setInvalidContexts(workspace, invalid);
    this.diagnostics.set(vscode.Uri.file(getConfigPath(workspace)), diagnostics);
  }

  async emergency() {
    // All revocations in this turn, before waiting for a single persistence or transport callback.
    const writes: Promise<unknown>[] = [];
    for (const folder of this.folders.values()) {
      if (!folder.release) continue;
      folder.store.state.emergency = true;
      for (const c of folder.store.state.connections) c.blocked = true;
      for (const item of folder.services.values()) writes.push(item.project.disconnect());
      writes.push(folder.store.save());
    }
    await Promise.all(writes);
  }

  isPrivate(file: string) { return localPathContains(this.context.globalStorageUri.fsPath, file); }
  async dispose() {
    this.disposed = true;
    setConfigurationReload(undefined);
    for (const item of this.subscriptions) item.dispose();
    clearTimeout(this.refreshTimer);
    await Promise.all(this.stores.map(store => this.remove(store.workspace)));
    this.listeners.dispose();
    this.diagnostics.dispose();
  }
}
