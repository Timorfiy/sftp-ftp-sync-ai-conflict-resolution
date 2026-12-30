import * as vscode from 'vscode';
import type { Project } from '../access/project';
import type { Projects } from '../access/registry';
import { choose, confirm, Dismissed } from '../access/choices';
import { protectedPath, requireTrust, validRelative } from '../access/guards';
import { codeError } from '../access/storage';
import { compactName } from '../access/presentation';
import { binding, Binding, cacheId, Contents, Copy, diskBytes, editorLimit, Metadata, WorkingCopies } from './cache';
import { RemoteRead, remoteFiles } from './files';
import { WorkingFileProvider } from './provider';
import { decodeText, Encoding, encodingKey, textEncoding } from './text';

type State = Exclude<Metadata['status'], 'clean'>;
const labels: Record<State, string> = { modified: 'Local changes', conflict: 'Conflict', verify: 'Needs verification' };
const failure = {
  dirty_remote_buffer: 'Unpublished edits are protected. Review Unpublished Changes before replacing this file.',
  stale_revision: 'The server version changed. Your working copy is still available.',
  target_changed: 'This document belongs to another destination. Select its original connection and profile.',
  local_changed: 'The working copy changed during this action. Review it before continuing.',
  cache_invalid: 'The working copy could not be verified. Preserve the private cache and check file permissions.',
  storage_full: 'Keep the document open and free some disk space. Your previous working copy has not been removed.',
  file_too_large: 'Use Download As and Replace from Local File for files larger than 8 MiB.',
  binary_unsupported: 'Use Download As or Replace from Local File for a binary file.',
  encoding_unsupported: 'These bytes cannot be decoded reliably. Choose the file encoding or download the original.',
  encoding_unrepresentable: 'Correct unsupported characters in the editor. The original bytes were kept.',
  encoding_changed: 'The preferred encoding changed. Use Choose Remote File Encoding before publishing.',
  safe_commit_unsupported: 'Safe replacement is unavailable. Check the private staging directory and advanced save settings.',
  backup_unavailable: 'The required backup could not be verified. Check backup storage before trying again.',
  verification_failed: 'The written bytes did not match the saved text. Compare with the server before continuing.',
  outcome_unknown: 'The server did not confirm the change. Compare the file before any further save.',
  session_required: 'Connect the original project to use the server. Your local edits have not been sent.',
  session_revoked: 'The connection changed. Check the file on the original server before continuing.',
  snapshot_limit: 'Close another comparison before opening a new snapshot.',
  not_found: 'The file is no longer available at its original path. Check the server directory.',
  path_busy: 'Another operation is changing the same path. Wait for it to finish.',
  workspace_untrusted: 'Enable Workspace Trust and trust this folder to access its Remote files.',
};
const fail = (code: keyof typeof failure): never => { throw codeError(code, failure[code]); };
const shortcut = process.platform === 'darwin' ? 'Cmd+S' : 'Ctrl+S';
const identity = (b: Binding) => (b.profile || 'Base') + ' · ' + b.path;
const sizeLabel = (n: number) => n < 1024 ? n + ' B' : (n / 1024 / 1024).toFixed(2) + ' MiB';

function existing(copy?: Copy): Copy {
  if (!copy) throw codeError('cache_invalid', failure.cache_invalid);
  return copy;
}

interface Version {
  project: Project;
  generation: number;
  encoding: Encoding;
  sha256: string;
  revision: string;
}

/** A document never follows the active profile. Only an explicit publication
 * command can leave the working-copy provider and enter the file service. */
export class RemoteDocuments implements vscode.Disposable {
  private readonly cache: WorkingCopies;
  private readonly provider: WorkingFileProvider;
  private readonly subscriptions: vscode.Disposable[] = [];
  private readonly status = vscode.window.createStatusBarItem('sftpSyncAI.remoteDocument', vscode.StatusBarAlignment.Left, 100);
  private readonly sessions = new WeakMap<Project, number>();
  private readonly versions = new Map<string, Version>();
  private readonly publishing = new Set<string>();
  private readonly opening = new Set<string>();
  private readonly scanned = new WeakSet<Project>();
  private disposed = false;

  constructor(private registry: Projects) {
    this.cache = new WorkingCopies(registry.root);
    this.provider = new WorkingFileProvider(this.cache, meta => !!this.owner(meta), meta => this.notify(meta));
    this.status.name = 'Remote working copy';
    this.status.command = 'sftpSyncAI.unpublishedChanges';
  }

  async initialize() {
    await this.scan();
    this.provider.install();
    const register = (name: string, handler: (arg?: unknown) => Promise<unknown>) => {
      this.subscriptions.push(vscode.commands.registerCommand('sftpSyncAI.' + name, async arg => {
        try {
          requireTrust();
          return await handler(arg);
        } catch (error) {
          if (!(error instanceof Dismissed)) this.report(error);
        }
      }));
    };
    register('remoteSave', arg => this.saveActive(this.active(arg), false));
    register('saveToServer', arg => this.saveActive(this.active(arg), true));
    register('reloadFromServer', arg => this.reload(this.active(arg)));
    register('compareWithServer', arg => this.compare(this.active(arg)));
    register('discardLocalChanges', arg => this.discard(this.active(arg)));
    register('documentEncoding', arg => this.changeEncoding(this.active(arg)));
    register('clearRemoteCache', arg => this.clear(arg));
    register('unpublishedChanges', async arg => this.showChanges(await this.selected(arg)));
    this.subscriptions.push(
      this.registry.onChange(event => {
        if (event.event === 'roots') void this.scan();
        if (event.project) this.connectionChanged(event.project);
        this.render();
      }),
      vscode.window.onDidChangeActiveTextEditor(() => {
        const p = this.activeProject();
        if (p && p !== this.registry.selection) this.registry.select(p);
        this.render();
      })
    );
    this.render();
  }

  async dispose() {
    this.disposed = true;
    for (const subscription of this.subscriptions.splice(0)) subscription.dispose();
    this.status.dispose();
    this.provider.dispose();
    this.versions.clear();
    await this.cache.flush();
  }

  private async scan() {
    for (const p of this.registry.all) {
      if (!p.isRemote || this.scanned.has(p)) continue;
      this.scanned.add(p);
      try {
        const failed = await this.cache.scan(p);
        if (failed) this.report(codeError('cache_invalid', failure.cache_invalid));
        if (!this.disposed && p.active) this.registry.changed(p, 'state');
      } catch { this.report(codeError('cache_invalid', failure.cache_invalid)); }
    }
  }

  private owner(meta: Binding) {
    return this.registry.all.find(p => p.active && p.isRemote && p.connectionId === meta.connectionId &&
      p.folder.bucket === meta.bucket);
  }
  private target(meta: Binding) {
    const p = this.owner(meta);
    return p && p.targetId === meta.targetId && p.profile === meta.profile ? p : undefined;
  }
  private online(meta: Binding) {
    const p = this.target(meta);
    return p && !p.blocked && p.filesConnected ? p : undefined;
  }
  private active(arg?: unknown) {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (arg !== undefined && (!(arg instanceof vscode.Uri) || arg.toString() !== uri?.toString())) fail('target_changed');
    const meta = this.provider.find(uri);
    if (!meta) throw codeError('target_changed', failure.target_changed);
    return meta;
  }
  activeFile() {
    const meta = this.provider.find(vscode.window.activeTextEditor?.document.uri);
    if (!meta) return;
    const project = this.target(meta);
    if (!project) fail('target_changed');
    return {project,file:meta.path};
  }
  activeProject(): Project | undefined {
    const meta = this.provider.find(vscode.window.activeTextEditor?.document.uri);
    return meta && this.target(meta);
  }
  private async selected(arg?: unknown) {
    const candidates = this.registry.all.filter(p => p.active && p.isRemote);
    if (arg !== undefined) {
      const item = arg as any;
      const meta = arg instanceof vscode.Uri ? this.provider.find(arg) : undefined;
      const matches = candidates.filter(p => p === arg || p.connectionId === arg || (meta && this.target(meta) === p) ||
        (item?.resource?.remoteId === p.service.id && (item.explorerContext?.fileService === p.service ||
          (item.managed?.project === p && item.managed.generation === p.generation))));
      if (matches.length !== 1) fail('target_changed');
      return matches[0];
    }
    const exact = this.activeProject();
    if (exact) return exact;
    if (candidates.length === 1) return candidates[0];
    const item = await vscode.window.showQuickPick(candidates.map(p => ({ label: p.label, project: p })),
      { title: 'Choose a Remote connection' });
    if (!item) throw new Dismissed();
    return item.project;
  }
  private notify(meta: Binding) {
    if (this.disposed) return;
    const project = this.owner(meta);
    if (project) this.registry.changed(project, 'state');
    this.render();
  }
  private report(error: any) {
    if (this.disposed || error instanceof Dismissed) return;
    const message = Object.prototype.hasOwnProperty.call(failure, error?.code) ? failure[error.code] :
      error?.code === 'ENOSPC' ? failure.storage_full : 'Check the destination, file permissions and private cache. Keep unsaved documents open.';
    void vscode.window.showErrorMessage('SFTP · ' + message);
  }

  private render() {
    if (this.disposed) return;
    const meta = this.provider.find(vscode.window.activeTextEditor?.document.uri);
    const p = meta && this.owner(meta);
    if (!meta || !p) return this.status.hide();
    const dirty = this.provider.document(meta)?.isDirty;
    const online = !!this.online(meta);
    const state = this.publishing.has(cacheId(meta)) ? 'Saving to server' : meta.status === 'clean'
      ? dirty ? 'Local changes' : this.version(p, meta) ? 'Published' : 'Cached' : labels[meta.status];
    const mode = this.target(meta) && p.saved.saveBehavior === 'server' ? 'server' : 'local';
    const name = p.saved.label + ' / ' + (meta.profile || 'Base');
    const network = online ? '' : 'Offline · Local changes only · ';
    this.status.text = (online ? '$(cloud) ' : '$(cloud-offline) ') +
      (online ? '' : 'Offline · ') + state + ' · ' + shortcut + ' ' + mode + ' · ' + meta.encoding +
      ' · ' + compactName(name);
    this.status.tooltip = name + '\n' + meta.path + '\n' + network + state + '\n' +
      'Source encoding: ' + meta.encoding + (meta.bom ? ' with BOM' : '') + '\n' +
      shortcut + (mode === 'server' ? ' saves to the server when connected.' : ' saves locally.') +
      ' Auto Save stays local.\nOpen Unpublished Changes';
    this.status.show();
  }

  private connectionChanged(p: Project) {
    if (!p.isRemote) return;
    const previous = this.sessions.get(p);
    if (!p.active || !p.filesConnected || p.blocked) {
      this.sessions.delete(p);
      for (const [id, version] of this.versions) if (version.project === p) this.versions.delete(id);
      return;
    }
    if (previous === p.generation) return;
    this.sessions.set(p, p.generation);
    // Reconnect only checks already open documents. Never walk the site, replay
    // a save or turn a cached revision into permission for the new session.
    const generation = p.generation;
    void (async () => {
      for (const meta of this.cache.all(p)) {
        if (this.disposed || !p.active || p.generation !== generation || !p.filesConnected) break;
        if (this.target(meta) !== p || !this.provider.isOpen(meta)) continue;
        try { await this.reconcile(p, meta); }
        catch { this.versions.delete(cacheId(meta)); this.render(); }
      }
    })();
  }

  private version(p: Project, meta: Metadata) {
    const known = this.versions.get(cacheId(meta));
    return known?.project === p && known.generation === p.generation && known.encoding === textEncoding(p, meta.path) &&
      known.sha256 === meta.baseHash ? known.revision : undefined;
  }
  private remember(p: Project, meta: Metadata, result: {sha256: string; revision: string}) {
    if (this.online(meta) !== p || meta.encoding !== textEncoding(p, meta.path)) return;
    this.versions.set(cacheId(meta), { project: p, generation: p.generation, encoding: meta.encoding,
      sha256: result.sha256, revision: result.revision });
  }
  private guard(p: Project, b: Binding) {
    const check = p.guard();
    const encoding = textEncoding(p, b.path);
    return () => {
      check();
      if (this.disposed || this.online(b) !== p) fail('session_revoked');
      if (textEncoding(p, b.path) !== encoding) fail('encoding_changed');
    };
  }
  private async read(p: Project, b: Binding) {
    const check = this.guard(p, b);
    check();
    const result = await p.run(p.config, 'openRemoteDocument', b.path, () =>
      remoteFiles(p, { check }).read(b.path, editorLimit));
    check();
    return result;
  }

  private async reconcile(p: Project, meta: Metadata) {
    const id = cacheId(meta);
    if (this.publishing.has(id) || this.opening.has(id) || textEncoding(p, meta.path) !== meta.encoding) return;
    const check = this.guard(p, meta);
    const state = await p.run(p.config, 'checkRemoteDocument', meta.path,
      () => remoteFiles(p, { check }).stat(meta.path, true));
    check();
    if (this.cache.get(id) !== meta || this.publishing.has(id)) return;
    if (state?.revision && state.sha256 === meta.baseHash) {
      this.remember(p, meta, { sha256: state.sha256, revision: state.revision });
      this.render();
    } else if (meta.status !== 'clean' || this.provider.document(meta)?.isDirty) {
      await this.mark(meta, 'conflict');
    } else if (!state) await this.mark(meta, 'verify');
    else await this.changed(p, meta.path);
  }

  private async mark(meta: Metadata, status?: 'conflict' | 'verify') {
    this.versions.delete(cacheId(meta));
    const updated = await this.cache.update(meta, previous => {
      const current = existing(previous);
      return { local: current.local, base: current.base, encoding: current.meta.encoding, status };
    }, () => { if (!this.owner(meta)) fail('target_changed'); });
    this.notify(updated);
    return updated;
  }

  private async install(b: Binding, content: Contents, check: () => void, discardVersion?: number) {
    const original = this.cache.get(cacheId(b));
    const { text } = decodeText(content.local, content.encoding);
    const saved = await this.cache.update(b, () => content, check);
    // Reload and Discard can target editor-only input. Identical cached bytes
    // still require replacing the exact document version the owner approved.
    if (saved !== original || (discardVersion !== undefined && this.provider.document(saved)?.isDirty)) {
      await this.provider.refresh(saved, text, discardVersion);
    }
    return saved;
  }

  async open(p: Project, file: string): Promise<void> {
    requireTrust();
    const b = binding(p, file);
    if (!validRelative(file) || protectedPath(file) || this.target(b) !== p) fail('target_changed');
    const id = cacheId(b);
    const previous = this.cache.get(id);
    if (previous && (!this.online(b) || previous.status !== 'clean' || this.provider.document(previous)?.isDirty)) {
      await this.provider.show(previous);
      if (this.online(b) && await vscode.window.showInformationMessage('Your local changes were kept.', 'Compare with Server')) {
        await this.compare(previous);
      }
      return;
    }
    if (!this.online(b)) return this.offerConnection(b);
    if (this.opening.has(id)) return;
    this.opening.add(id);
    try {
      const check = this.guard(p, b);
      const unchanged = previous ? this.provider.checkpoint(previous) : () => {
        if (this.cache.get(id) || this.provider.document(b)?.isDirty) fail('local_changed');
      };
      const server = await this.read(p, b);
      let encoding = textEncoding(p, file);
      let interpreted = false;
      try { decodeText(server.bytes, encoding); }
      catch (error) {
        if (error.code !== 'encoding_unsupported') throw error;
        encoding = await this.pickEncoding(p, b, server.bytes, () => { check(); unchanged(); });
        interpreted = true;
      }
      const live = interpreted ? this.guard(p, b) : check;
      const meta = await this.install(b, { local: server.bytes, base: server.bytes, encoding },
        () => { live(); unchanged(); });
      live();
      if (!interpreted) this.remember(p, meta, server);
      await this.provider.show(meta);
      this.registry.select(p);
      this.render();
      void this.cache.trim(p, entry => this.inUse(entry)).catch(() => undefined);
    } finally { this.opening.delete(id); }
  }

  assertClean(p: Project, file: string) {
    const b = binding(p, file);
    const id = cacheId(b);
    const meta = this.cache.get(id);
    if (this.opening.has(id) || this.publishing.has(id) || this.cache.busy(id) ||
      (meta && meta.status !== 'clean') || this.provider.document(b)?.isDirty) fail('dirty_remote_buffer');
  }

  async savedConflict(p: Project, file: string): Promise<Buffer | undefined> {
    requireTrust();
    const meta = this.cache.get(cacheId(binding(p, file)));
    if (!meta || meta.status !== 'conflict' || this.target(meta) !== p || textEncoding(p, file) !== meta.encoding) return;
    const copy = await this.cache.read(meta);
    if (this.target(meta) === p && textEncoding(p, file) === meta.encoding) return copy.local;
  }

  private async forgetRemoved(p: Project, meta: Metadata) {
    const id = cacheId(meta);
    // Keep the clean base just until unlink completes. An editor event can
    // arrive after the last synchronous check but before the filesystem reply.
    const copy = this.provider.document(meta) && await this.cache.read(meta);
    await this.cache.remove(meta, () => {
      requireTrust();
      if (this.target(meta) !== p || this.provider.document(meta)?.isDirty ||
        this.opening.has(id) || this.publishing.has(id)) fail('local_changed');
    });
    if (copy && this.provider.document(meta)?.isDirty) {
      const restored = await this.cache.update(meta, () => ({
        local: copy.local, base: copy.base, encoding: meta.encoding, status: 'conflict',
      }),
        () => { if (this.cache.get(id) || !this.owner(meta)) fail('local_changed'); });
      this.notify(restored);
    } else this.provider.removed(meta);
  }

  /** null is a confirmed removal. An omitted payload requests a normal refresh. */
  async changed(p: Project, file: string, bytes?: Buffer | null): Promise<void> {
    const id = cacheId(binding(p, file));
    this.versions.delete(id);
    let meta: Metadata | undefined;
    try {
      meta = this.cache.get(id);
      if (!meta || this.target(meta) !== p || this.publishing.has(id)) return;
      if (meta.status !== 'clean' || this.provider.document(meta)?.isDirty) {
        await this.mark(meta, 'conflict');
        return;
      }
      if (bytes === null) return await this.forgetRemoved(p, meta);
      const current = meta;
      if (!this.provider.isOpen(meta)) {
        await this.cache.remove(meta, () => { if (this.inUse(current)) fail('local_changed'); });
        this.provider.removed(meta);
        return;
      }
      const check = this.guard(p, meta);
      const unchanged = this.provider.checkpoint(meta);
      let local = bytes;
      if (!local) {
        try { local = (await this.read(p, meta)).bytes; }
        catch (error) {
          if (error.code !== 'not_found') throw error;
          check();
          unchanged();
          return await this.forgetRemoved(p, meta);
        }
      }
      await this.install(meta, { local, base: local, encoding: textEncoding(p, file) }, () => { check(); unchanged(); });
    } catch (error) {
      if (meta && this.owner(meta) && (bytes !== null || error.code === 'local_changed')) {
        await this.mark(meta, error.code === 'local_changed' ? 'conflict' : 'verify').catch(() => undefined);
      }
      if (!this.disposed) void vscode.window.showWarningMessage(bytes === null ?
        'The server file was removed. Keep new edits and review the cached document.' :
        'The server changed. Review the cached document before saving.');
    }
  }

  private async offerConnection(meta: Binding) {
    const p = this.target(meta);
    if (!p) fail('target_changed');
    const accepted = await vscode.window.showInformationMessage(
      'Offline · Local changes only. Connect and use Save to Server separately to publish.', 'Connect Project');
    if (accepted && p && this.target(meta) === p) await vscode.commands.executeCommand('sftpSyncAI.connectProject', p.connectionId);
  }

  private async saveActive(meta: Metadata, explicit: boolean) {
    const p = this.online(meta);
    if (!explicit && (!p || p.saved.saveBehavior !== 'server')) {
      await this.provider.save(meta);
      this.render();
      return;
    }
    if (!p) {
      await this.provider.save(meta);
      return this.offerConnection(meta);
    }
    await this.publish(p, meta);
  }

  private async publish(p: Project, entry: Metadata, finalSave = false) {
    const id = cacheId(entry);
    if (this.publishing.has(id)) fail('path_busy');
    this.publishing.add(id);
    const check = this.guard(p, entry);
    let started = false, confirmed = false;
    try {
      const meta = await this.provider.save(entry);
      check();
      if (meta.encoding !== textEncoding(p, meta.path)) fail('encoding_changed');
      if (meta.status === 'conflict' || meta.status === 'verify') {
        if (finalSave) fail('stale_revision');
        const message = meta.status === 'verify' ? failure.outcome_unknown : failure.stale_revision;
        if (await vscode.window.showWarningMessage(message, 'Compare with Server')) await this.compare(meta);
        return;
      }
      const snapshot = await this.cache.read(meta);
      check();
      this.render();
      const result = await p.run(p.config, 'uploadRemoteDocument', meta.path, async () => {
        const files = remoteFiles(p, { check });
        let expected = this.version(p, meta);
        if (!expected) {
          const actual = await files.stat(meta.path, true);
          if (!actual?.revision || actual.sha256 !== meta.baseHash) fail('stale_revision');
          expected = actual!.revision;
        }
        check();
        // A crash from this point onwards must never enable a blind retry.
        await this.mark(meta, 'verify');
        check();
        started = true;
        const saved = await files.write(meta.path, snapshot.local, { mode: 'replace', expectedRevision: expected });
        if (saved.sha256 !== meta.localHash) fail('verification_failed');
        return saved;
      }, finalSave);
      confirmed = true;
      check();
      const updated = await this.cache.update(meta, current => {
        const copy = existing(current);
        // Keep newer input and any Auto Save that completed during this upload.
        return { base: snapshot.local, local: copy.local, encoding: copy.meta.encoding };
      }, check);
      this.remember(p, updated, result);
      this.notify(updated);
    } catch (error) {
      if (confirmed) {
        void vscode.window.showWarningMessage('Server save confirmed. Compare the working copy before the next save.');
        return;
      }
      const conflict = ['stale_revision', 'not_found', 'target_exists'].includes(error.code);
      if (conflict || started) {
        const verify = ['outcome_unknown', 'verification_failed', 'session_revoked', 'disconnected'].includes(error.code);
        await this.mark(entry, conflict ? 'conflict' : verify ? 'verify' : undefined).catch(() => undefined);
      }
      if (conflict && !finalSave) {
        const choice = await vscode.window.showWarningMessage(failure.stale_revision, 'Compare with Server');
        if (choice) await this.compare(this.cache.get(id) ?? entry);
        return;
      }
      if (error.code === 'safe_commit_unsupported' && !finalSave) {
        const choice = await vscode.window.showWarningMessage(failure.safe_commit_unsupported, 'Project Settings');
        if (choice && this.target(entry) === p) await vscode.commands.executeCommand('sftpSyncAI.projectSettings', p.connectionId);
        return;
      }
      throw error;
    } finally {
      this.publishing.delete(id);
      this.render();
    }
  }

  private async pickEncoding(p: Project, b: Binding, bytes: Buffer, check: () => void): Promise<Encoding> {
    const selected = await choose<Encoding | 'inherit'>('Reopen saved bytes · ' + b.path, [
      ['utf-8', 'UTF-8'], ['windows-1251', 'Windows-1251'], ['inherit', 'Use Connection Setting', p.saved.encoding],
    ]);
    check();
    const encoding = selected === 'inherit' ? p.saved.encoding : selected;
    decodeText(bytes, encoding);
    const key = encodingKey(p, b.path);
    const previous = p.saved.encodings[key];
    if (selected === 'inherit') delete p.saved.encodings[key];
    else p.saved.encodings[key] = selected;
    try { await p.folder.save(); }
    catch (error) {
      if (previous) p.saved.encodings[key] = previous;
      else delete p.saved.encodings[key];
      throw error;
    }
    this.versions.delete(cacheId(b));
    this.notify(b);
    return encoding;
  }

  private async changeEncoding(entry: Metadata) {
    const p = this.target(entry);
    if (!p) return fail('target_changed');
    if (this.publishing.has(cacheId(entry))) fail('path_busy');
    const generation = p.generation;
    if (this.provider.document(entry)?.isDirty) {
      await confirm('Save local edits before reopening?', 'Save Locally',
        'The current text will be kept in its original encoding. No bytes will be published.');
    }
    const meta = await this.provider.save(entry);
    const unchanged = this.provider.checkpoint(meta);
    const check = () => {
      unchanged();
      if (this.target(meta) !== p || p.generation !== generation) fail('target_changed');
    };
    check();
    const copy = await this.cache.read(meta);
    const encoding = await this.pickEncoding(p, meta, copy.local, check);
    check();
    const status = meta.status;
    await this.install(meta, { local: copy.local, base: copy.base, encoding,
      status: status === 'conflict' || status === 'verify' ? status : undefined }, check);
  }

  private async compare(meta: Metadata) {
    const p = this.online(meta);
    if (!p) {
      const copy = await this.cache.read(meta);
      return this.provider.compare(meta, copy.base, meta.encoding, identity(meta) + ' · Original ↔ Working copy');
    }
    const check = this.guard(p, meta);
    const server = await this.read(p, meta);
    check();
    const id = cacheId(meta);
    const current = this.cache.get(id);
    if (!current) return fail('local_changed');
    const encoding = textEncoding(p, current.path);
    if (encoding !== current.encoding) return fail('encoding_changed');
    decodeText(server.bytes, encoding);
    let next: Metadata;
    // Comparing a confirmed, identical version is sufficient to reconcile a
    // lost response. No operation is resubmitted.
    if (server.sha256 === current.localHash) {
      next = await this.cache.update(current, previous => {
        const copy = existing(previous);
        if (copy.meta !== current) fail('local_changed');
        return { base: server.bytes, local: copy.local, encoding };
      }, check);
      this.remember(p, next, server);
      this.notify(next);
    } else if (server.sha256 !== current.baseHash) {
      next = await this.mark(current, 'conflict');
    } else {
      next = await this.mark(current);
      this.remember(p, next, server);
    }
    check();
    await this.provider.compare(next, server.bytes, encoding, identity(next) + ' · Server ↔ Working copy');
    if (next.status !== 'conflict') return;
    const choice = await vscode.window.showInformationMessage(
      'The original changed. Merge the changes in the working copy before selecting a new base.',
      'Compare with Original', 'Use Current Server as Base');
    if (!choice) return;
    check();
    if (choice === 'Compare with Original') {
      const copy = await this.cache.read(this.cache.get(id) ?? next);
      return this.provider.compare(next, copy.base, next.encoding, identity(next) + ' · Original ↔ Working copy');
    }
    await this.rebase(p, next, server, check);
  }

  private async rebase(p: Project, meta: Metadata, server: RemoteRead, check: () => void) {
    await confirm('Use the compared version as the new base?', 'Use Server Version as Base',
      identity(meta) + '\nYour working text stays intact. A later Save to Server will replace the compared version after another check.');
    check();
    const actual = await p.run(p.config, 'checkRemoteDocument', meta.path,
      () => remoteFiles(p, { check }).stat(meta.path, true));
    if (actual?.sha256 !== server.sha256) fail('stale_revision');
    const next = await this.cache.update(meta, previous => {
      const copy = existing(previous);
      if (copy.meta.baseHash !== meta.baseHash || copy.meta.status !== 'conflict') fail('local_changed');
      return { local: copy.local, base: server.bytes, encoding: meta.encoding };
    }, check);
    this.remember(p, next, server);
    this.notify(next);
  }

  private async reload(meta: Metadata) {
    const p = this.online(meta);
    if (!p) return this.offerConnection(meta);
    const check = this.guard(p, meta);
    const unchanged = this.provider.checkpoint(meta);
    const doc = this.provider.document(meta);
    const version = doc?.version;
    if (meta.status !== 'clean' || doc?.isDirty) {
      await confirm('Replace local changes with the current server version?', 'Reload from Server',
        identity(meta) + '\nUnpublished text may be your only copy. It will be lost.');
    }
    check();
    unchanged();
    const server = await this.read(p, meta);
    const next = await this.install(meta,
      { local: server.bytes, base: server.bytes, encoding: textEncoding(p, meta.path) },
      () => { check(); unchanged(); }, version);
    this.remember(p, next, server);
    this.render();
  }

  private async discard(meta: Metadata, confirmed = false) {
    const check = this.provider.checkpoint(meta);
    const version = this.provider.document(meta)?.version;
    if (!confirmed) await confirm('Discard local changes?', 'Discard Local Changes',
      identity(meta) + '\nRestore the original cached bytes. Unpublished edits may be lost. This does not change the server.');
    check();
    const { base } = await this.cache.read(meta);
    this.versions.delete(cacheId(meta));
    await this.install(meta, { base, local: base, encoding: meta.encoding }, check, version);
  }

  private state(meta: Metadata): State | undefined {
    if (meta.status !== 'clean') return meta.status;
    if (this.provider.document(meta)?.isDirty) return 'modified';
  }

  list(p: Project) {
    return this.cache.all(p).flatMap(meta => {
      const status = this.state(meta);
      return status ? [{ path: meta.path, profile: meta.profile, targetId: meta.targetId, status,
          ...(status==='conflict' ? {stamp:meta.mtime} : {}) }] : [];
    });
  }

  async showChanges(p: Project): Promise<void> {
    requireTrust();
    if (!p.active || !p.isRemote || !this.registry.all.includes(p)) return fail('target_changed');
    const generation = p.generation;
    const items = this.cache.all(p).flatMap(meta => {
      const state = this.state(meta);
      return state ? [{ label: meta.path, description: (meta.profile || 'Base') + ' · ' + labels[state],
        detail: this.online(meta) ? p.label : 'Offline · Local changes only', meta }] : [];
    });
    if (!items.length) {
      void vscode.window.showInformationMessage(p.label + ' · No unpublished changes.');
      return;
    }
    const selected = await vscode.window.showQuickPick(items, { title: p.label + ' · Unpublished Changes', ignoreFocusOut: true });
    if (!selected) return;
    if (!p.active || p.generation !== generation) fail('session_revoked');
    const meta = selected.meta;
    const check = this.provider.checkpoint(meta);
    const action = await choose(identity(meta), [
      ['open', 'Open Working Copy'], ['compare', this.online(meta) ? 'Compare with Server' : 'Compare with Original'],
      ...(this.target(meta) ? [['publish', 'Save to Server'] as const] : []),
      ['discard', 'Discard Local Changes'],
    ]);
    check();
    if (!p.active || p.generation !== generation) fail('session_revoked');
    if (action === 'open') await this.provider.show(meta);
    else if (action === 'compare') await this.compare(meta);
    else if (action === 'discard') await this.discard(meta);
    else if (this.online(meta) !== p) await this.offerConnection(meta);
    else await this.publish(p, meta);
  }

  async beforeClose(p: Project): Promise<void> {
    const changes = () => this.cache.all(p).filter(meta => this.target(meta) === p && !!this.state(meta));
    const entries = changes();
    if (!entries.length) return;
    const generation = p.generation;
    const review = entries.map(meta => this.provider.checkpoint(meta));
    const answer = await vscode.window.showWarningMessage(p.label + ' · Keep unpublished work?', {
      modal: true, detail: entries.length + ' working copies. Keeping them does not publish on the next connection.',
    }, 'Keep Locally', ...(p.filesConnected ? ['Save to Server'] : []), 'Discard Local Changes');
    if (!answer) throw new Dismissed();
    if (answer === 'Discard Local Changes') {
      await confirm('Discard all selected working changes?', 'Discard Changes',
        entries.map(meta => meta.path).slice(0, 10).join('\n') + '\nUnpublished edits may be your only copy.');
    }
    for (const [index, meta] of entries.entries()) {
      if (!p.active || p.generation !== generation || this.target(meta) !== p) fail('session_revoked');
      review[index]();
      if (answer === 'Save to Server') await this.publish(p, meta, true);
      else if (answer === 'Discard Local Changes') await this.discard(meta, true);
      else await this.provider.save(meta);
    }
    if (changes().some(meta => answer !== 'Keep Locally' || this.provider.document(meta)?.isDirty)) fail('local_changed');
  }

  private inUse(meta: Metadata) {
    const id = cacheId(meta);
    return this.provider.isOpen(meta) || this.opening.has(id) || this.publishing.has(id);
  }

  private async clear(arg?: unknown) {
    const scopes = arg === undefined ? this.registry.all.filter(p => p.active && p.isRemote) : [await this.selected(arg)];
    const rows = scopes.map(p => {
      const entries = this.cache.all(p);
      const bytes = entries.reduce((n, item) => n + diskBytes(item), 0);
      return { label: p.label, description: entries.length + ' files · ' + sizeLabel(bytes), entries };
    });
    const selection = await vscode.window.showQuickPick(rows, { title: 'Clear Remote Cache · Choose a connection' });
    if (!selection) return;
    const closed = selection.entries.filter(meta => !this.inUse(meta) && !this.cache.busy(cacheId(meta)));
    const clean = closed.filter(meta => meta.status === 'clean');
    const size = (entries: Metadata[]) => entries.length + ' files · ' + sizeLabel(entries.reduce((n, m) => n + diskBytes(m), 0));
    const scope = await choose('Clear Remote Cache · Open files and backups stay intact', [
      ['clean', 'Closed, Unchanged Files', size(clean)],
      ...(closed.length !== clean.length ? [['all', 'Include Closed Unpublished Changes', size(closed)] as const] : []),
    ]);
    const entries = scope === 'all' ? closed : clean;
    if (!entries.length) {
      void vscode.window.showInformationMessage('No closed working copies can be cleared.');
      return;
    }
    await confirm('Clear ' + size(entries) + '?', 'Clear Cache',
      (scope === 'all' ? 'This may delete the only copy of unpublished changes, conflicts and unverified files.\n' : '') +
      'This does not remove server files, backups, editor history or copies retained by other tools.');
    for (const meta of entries) {
      await this.cache.remove(meta, () => {
        requireTrust();
        if (this.inUse(meta) || !this.owner(meta)) fail('local_changed');
      });
      this.versions.delete(cacheId(meta));
      this.provider.removed(meta);
    }
    void vscode.window.showInformationMessage('Cleared ' + size(entries) + ' from the Remote cache.');
  }
}
