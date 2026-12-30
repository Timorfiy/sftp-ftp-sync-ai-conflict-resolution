import { randomUUID } from 'crypto';
import { posix } from 'path';
import * as vscode from 'vscode';
import { codeError, digest } from '../access/storage';
import { trusted } from '../access/guards';
import { Binding, cacheId, Metadata, WorkingCopies } from './cache';
import { LineEndings, normalizedLines } from './endings';
import { decodeText, encodeText, Encoding } from './text';

export const scheme = 'sftp-sync-remote';
const comparison = 'sftp-sync-comparison';
const snapshotLimit = 32 * 1024 * 1024;
const bom = Buffer.from([0xef, 0xbb, 0xbf]);
const missing = () => vscode.FileSystemError.FileNotFound('Reopen the working copy from the original connection.');
const changed = () => codeError('local_changed', 'The document changed. Review the current version and try again.');
const modelHash = (text: string) => digest(normalizedLines(text));

export function documentUri(meta: Metadata) {
  // The opaque authority isolates profiles and byte-distinct POSIX names.
  // Keep the actual relative directory structure in editor breadcrumbs.
  return vscode.Uri.from({ scheme, authority: cacheId(meta), path: '/' + meta.path });
}

interface OpenDocument {
  document: vscode.TextDocument;
  ready: Promise<void>;
  endings?: LineEndings;
  replacement?: { hash: string; endings: LineEndings };
  saveError?: Error;
  dirty: boolean;
}
interface Snapshot { meta: Metadata; bytes: Buffer; encoding: Encoding }

/** A provider write is strictly local. The only paths to publication are
 * explicit editor commands in RemoteDocuments. No save-reason heuristics. */
export class WorkingFileProvider implements vscode.FileSystemProvider, vscode.Disposable {
  private changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changes.event;
  private opened = new Map<string, OpenDocument>();
  private comparisons = new Map<string, Snapshot>();
  private subscriptions: vscode.Disposable[] = [];

  constructor(private store: WorkingCopies, private authorized: (meta: Metadata) => boolean,
    private notify: (meta: Metadata) => void) {}

  install() {
    this.subscriptions.push(
      vscode.workspace.registerFileSystemProvider(scheme, this, { isCaseSensitive: true }),
      vscode.workspace.registerTextDocumentContentProvider(comparison, {
        provideTextDocumentContent: uri => {
          const snap = this.comparisons.get(uri.toString());
          if (!snap || !trusted() || !this.authorized(snap.meta)) throw missing();
          return decodeText(snap.bytes, snap.encoding).text;
        },
      }),
      vscode.workspace.onDidOpenTextDocument(doc => this.track(doc)),
      vscode.workspace.onDidCloseTextDocument(doc => {
        if (doc.uri.scheme === comparison) this.comparisons.delete(doc.uri.toString());
        if (doc.uri.scheme !== scheme) return;
        const id = doc.uri.authority;
        if (this.opened.get(id)?.document === doc) this.opened.delete(id);
        const meta = this.find(doc.uri);
        if (meta) this.notify(meta);
      }),
      vscode.workspace.onDidSaveTextDocument(doc => {
        const meta = this.find(doc.uri);
        if (meta) this.notify(meta);
      }),
      vscode.workspace.onDidChangeTextDocument(event => this.change(event))
    );
    for (const doc of vscode.workspace.textDocuments) this.track(doc);
  }

  dispose() {
    for (const item of this.subscriptions.splice(0)) item.dispose();
    this.opened.clear();
    this.comparisons.clear();
    this.changes.dispose();
  }

  find(uri?: vscode.Uri): Metadata | undefined {
    if (uri?.scheme !== scheme || !trusted()) return;
    try {
      const meta = this.store.get(uri.authority);
      if (meta && uri.toString() === documentUri(meta).toString() && this.authorized(meta)) return meta;
    } catch { /* An unverifiable cache entry is not a document. */ }
  }

  private require(uri: vscode.Uri) {
    const meta = this.find(uri);
    if (!meta) throw missing();
    return meta;
  }

  private track(document: vscode.TextDocument) {
    const meta = this.find(document.uri);
    if (!meta || document.isClosed) return;
    const id = cacheId(meta);
    if (this.opened.get(id)?.document === document) return;
    const state: OpenDocument = { document, ready: Promise.resolve(), dirty: document.isDirty };
    this.opened.set(id, state);
    state.ready = this.store.read(meta).then(copy => {
      if (!document.isClosed && state === this.opened.get(id)) {
        const original = decodeText(copy.local, meta.encoding).text;
        state.endings = new LineEndings(original, document.getText());
      }
    }).catch(() => { state.saveError = codeError('cache_invalid', 'Check the working copy before saving.'); });
    this.notify(meta);
  }

  private change(event: vscode.TextDocumentChangeEvent) {
    const doc = event.document;
    if (doc.uri.scheme !== scheme) return;
    const id = doc.uri.authority;
    const state = this.opened.get(id);
    if (!state || state.document !== doc) return;
    if (event.contentChanges.length) {
      if (state.replacement && state.replacement.hash === modelHash(doc.getText())) {
        state.endings = state.replacement.endings;
      } else {
        const reason = event.reason === vscode.TextDocumentChangeReason.Undo ? 'undo'
          : event.reason === vscode.TextDocumentChangeReason.Redo ? 'redo' : undefined;
        state.endings?.update(event.contentChanges, reason, () => doc.getText());
      }
      state.replacement = undefined;
    }
    if (state.dirty !== doc.isDirty) {
      state.dirty = doc.isDirty;
      const meta = this.find(doc.uri);
      if (meta) this.notify(meta);
    }
  }

  document(meta: Binding) {
    const doc = this.opened.get(cacheId(meta))?.document;
    return doc && !doc.isClosed ? doc : undefined;
  }
  isOpen(meta: Metadata) {
    const doc = this.document(meta);
    if (doc?.isDirty) return true;
    const target = documentUri(meta).toString();
    // Closing a tab need not dispose its underlying text model immediately.
    return vscode.window.tabGroups.all.some(group => group.tabs.some(tab => {
      const input = tab.input;
      if (input instanceof vscode.TabInputText) return input.uri.toString() === target;
      if (input instanceof vscode.TabInputTextDiff) return [input.original, input.modified].some(uri => uri.toString() === target);
      return false;
    }));
  }
  async show(meta: Metadata) {
    const uri = documentUri(meta);
    this.require(uri);
    const doc = await vscode.workspace.openTextDocument(uri, { encoding: 'utf8bom' });
    this.track(doc);
    return vscode.window.showTextDocument(doc, { preview: false });
  }
  /** Protect a pending comparison, reload or discard from a later keystroke. */
  checkpoint(meta: Metadata) {
    const id = cacheId(meta);
    const doc = this.document(meta);
    const version = doc?.version;
    return () => {
      if (!trusted() || !this.authorized(meta) || this.store.get(id) !== meta ||
        this.document(meta) !== doc || doc?.version !== version) throw changed();
    };
  }
  async save(meta: Metadata) {
    const id = cacheId(meta);
    const state = this.opened.get(id);
    if (state?.document.isDirty && !await state.document.save()) throw state.saveError ?? changed();
    const current = this.store.get(id);
    if (!current || !this.authorized(current)) throw changed();
    return current;
  }

  watch() { return new vscode.Disposable(() => undefined); }
  readDirectory(): never { throw missing(); }
  createDirectory(): never { throw missing(); }
  delete(): never { throw missing(); }
  rename(): never { throw missing(); }
  stat(uri: vscode.Uri): vscode.FileStat {
    const meta = this.require(uri);
    return { type: vscode.FileType.File, ctime: meta.mtime, mtime: meta.mtime, size: meta.editorSize };
  }

  async readFile(uri: vscode.Uri) {
    const meta = this.require(uri);
    try {
      const { local } = await this.store.read(meta);
      if (this.find(uri) !== meta) throw missing();
      const { text } = decodeText(local, meta.encoding);
      const state = this.opened.get(cacheId(meta));
      if (state && !state.document.isDirty) this.expectText(state, text);
      // The internal wire encoding is always UTF-8 with a signature to avoid
      // editor autodetection. The working file remains in its source encoding.
      return Buffer.concat([bom, Buffer.from(text)]);
    } catch {
      throw vscode.FileSystemError.Unavailable('The working copy could not be read. Check the private cache.');
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array) {
    const meta = this.require(uri);
    const id = cacheId(meta);
    const state = this.opened.get(id);
    if (!state) throw missing();
    try {
      await state.ready;
      const doc = state.document;
      const version = doc.version;
      const check = () => {
        if (!this.find(uri) || doc.isClosed || doc.version !== version || this.opened.get(id) !== state) throw changed();
      };
      check();
      if (!state.endings) throw state.saveError ?? changed();
      const visible = doc.getText();
      const bytes = Buffer.from(content.buffer, content.byteOffset, content.byteLength);
      const expected = Buffer.from(visible);
      if (!bytes.equals(expected) && !(bytes.subarray(0, 3).equals(bom) && bytes.subarray(3).equals(expected))) throw changed();
      const local = encodeText(state.endings.restore(visible), meta.encoding, meta.bom);
      const saved = await this.store.update(meta, previous => {
        if (!previous || previous.meta.encoding !== meta.encoding || previous.meta.bom !== meta.bom) throw changed();
        const status = previous.meta.status;
        return { local, base: previous.base, encoding: meta.encoding,
          status: status === 'conflict' || status === 'verify' ? status : undefined };
      }, check);
      state.saveError = undefined;
      this.notify(saved);
    } catch (error) {
      const message = error.code === 'encoding_unrepresentable'
        ? 'encoding_unrepresentable · Correct characters unavailable in this encoding. The previous working copy is intact.'
        : error.code === 'local_changed' ? 'The buffer changed during save. Save the current version again.'
          : 'Local save failed. Keep this editor open and check available space, encoding and cache permissions.';
      state.saveError = codeError(error.code ?? 'cache_error', message);
      throw vscode.FileSystemError.Unavailable(message);
    }
  }

  private expectText(state: OpenDocument, text: string) {
    const endings = new LineEndings(text);
    const hash = modelHash(text);
    if (modelHash(state.document.getText()) === hash) {
      state.endings = endings;
      state.replacement = undefined;
    } else state.replacement = { hash, endings };
  }

  /** Refresh clean models through the provider. Only an explicit, confirmed
   * discard may replace a dirty editor. TextEditor.edit is version-checked. */
  async refresh(meta: Metadata, text: string, discardVersion?: number) {
    const state = this.opened.get(cacheId(meta));
    const document = state?.document;
    if (state && document && !document.isClosed) {
      if (document.isDirty) {
        if (discardVersion === undefined || document.version !== discardVersion) throw changed();
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        if (document.version !== discardVersion || this.find(document.uri) !== meta) throw changed();
        this.expectText(state, text);
        const range = new vscode.Range(document.positionAt(0), document.positionAt(document.getText().length));
        if (!await editor.edit(builder => builder.replace(range, text))) throw changed();
        await this.save(meta);
      } else this.expectText(state, text);
    }
    this.changes.fire([{ type: vscode.FileChangeType.Changed, uri: documentUri(meta) }]);
    this.notify(meta);
  }

  removed(meta: Metadata) {
    this.changes.fire([{ type: vscode.FileChangeType.Deleted, uri: documentUri(meta) }]);
    this.notify(meta);
  }

  async compare(meta: Metadata, bytes: Buffer, encoding: Encoding, title: string) {
    const uri = vscode.Uri.from({ scheme: comparison, path: '/' + randomUUID() + '/' + posix.basename(meta.path) });
    const retained = [...this.comparisons.values()].reduce((total, item) => total + item.bytes.length, 0);
    if (this.comparisons.size >= 128 || retained + bytes.length > snapshotLimit) {
      throw codeError('snapshot_limit', 'Close a comparison before opening another snapshot.');
    }
    this.comparisons.set(uri.toString(), { meta, bytes, encoding });
    try { await vscode.commands.executeCommand('vscode.diff', uri, documentUri(meta), title, { preview: false }); }
    catch (error) { this.comparisons.delete(uri.toString()); throw error; }
  }
}
