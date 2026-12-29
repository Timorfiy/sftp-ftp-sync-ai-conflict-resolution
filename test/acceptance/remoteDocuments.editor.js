'use strict';
// Editor API fixture for deterministic races. Installed desktop tests remain
// separate. The filesystem provider, working records and commands are real.
const { makeUi } = require('./remoteTransfers.fixture');

module.exports = function editorFixture() {
  const ui = makeUi();
  class Disposable {
    constructor(dispose = () => {}) { this.dispose = dispose; }
  }
  class EventEmitter {
    constructor() {
      const callbacks = new Set();
      this.event = fn => { callbacks.add(fn); return new Disposable(() => callbacks.delete(fn)); };
      this.fire = data => { for (const fn of [...callbacks]) fn(data); };
      this.dispose = () => callbacks.clear();
    }
  }
  class Uri {
    constructor(data) { Object.assign(this, data); }
    static from(data) { return new Uri(data); }
    static file(file) { return new Uri({ scheme: 'file', fsPath: file, path: file, authority: '' }); }
    toString() { return this.scheme + '://' + (this.authority || '') + this.path; }
  }
  class TabInputText { constructor(uri) { this.uri = uri; } }
  class TabInputTextDiff { constructor(original, modified) { Object.assign(this, { original, modified }); } }
  class Range { constructor(start, end) { Object.assign(this, { start, end }); } }
  Object.assign(ui, { Uri, TabInputText, TabInputTextDiff, EventEmitter, Disposable, Range,
    StatusBarAlignment: { Left: 1 }, FileChangeType: { Changed: 1, Deleted: 3 }, FileType: { File: 1 },
    FileSystemError: { FileNotFound: message => Error(message), Unavailable: message => Error(message) },
    TextDocumentChangeReason: { Undo: 1, Redo: 2 },
  });
  const commands = new Map(), pending = new Set();
  const open = new EventEmitter(), close = new EventEmitter(), save = new EventEmitter(), change = new EventEmitter();
  const focus = new EventEmitter();
  const tabs = [];
  const find = uri => ui.workspace.textDocuments.find(doc => doc.uri.toString() === uri.toString());
  const shown = () => ui.window.activeTextEditor?.document;
  const normalize = bytes => Buffer.from(bytes).subarray(3).toString('utf8').replace(/\r\n/g, '\n');

  function replace(doc, start, end, value, dirty = true) {
    const text = value.replace(/\r\n/g, '\n');
    const before = doc.getText();
    const range = new Range(doc.positionAt(start), doc.positionAt(end));
    doc.text = before.slice(0, start) + text + before.slice(end);
    doc.isDirty = dirty;
    doc.version++;
    change.fire({ document: doc, contentChanges: [{ range, rangeOffset: start, rangeLength: end - start, text }] });
  }

  Object.assign(ui.workspace, {
    onDidOpenTextDocument: open.event, onDidCloseTextDocument: close.event,
    onDidChangeTextDocument: change.event, onDidSaveTextDocument: save.event,
    registerFileSystemProvider(_scheme, provider) {
      ui.provider = provider;
      return provider.onDidChangeFile(events => {
        for (const event of events) {
          const doc = find(event.uri);
          if (!doc || doc.isDirty || event.type !== ui.FileChangeType.Changed) continue;
          const version = doc.version;
          const task = provider.readFile(event.uri).then(bytes => {
            if (!doc.isDirty && doc.version === version) replace(doc, 0, doc.text.length, normalize(bytes), false);
          });
          pending.add(task);
          task.finally(() => pending.delete(task));
        }
      });
    },
    registerTextDocumentContentProvider(_scheme, comparison) { ui.comparison = comparison; return new Disposable(); },
    async openTextDocument(uri) {
      if (find(uri)) return find(uri);
      const text = normalize(await ui.provider.readFile(uri));
      const doc = {
        text, uri, isDirty: false, isClosed: false, version: 1, encoding: 'utf8bom',
        getText() { return this.text; },
        positionAt(offset) { return { line: this.text.slice(0, offset).split('\n').length - 1, offset }; },
        async save() {
          if (!this.isDirty) return true;
          const version = this.version;
          try { await ui.provider.writeFile(uri, Buffer.from('\ufeff' + this.text)); }
          catch (error) { ui.lastError = error.message; return false; }
          if (this.version === version) this.isDirty = false;
          change.fire({ document: doc, contentChanges: [] });
          save.fire(this);
          return true;
        },
      };
      ui.workspace.textDocuments.push(doc);
      open.fire(doc);
      return doc;
    },
  });
  Object.assign(ui.window, {
    tabGroups: { all: [{ tabs }] },
    onDidChangeActiveTextEditor: focus.event,
    createStatusBarItem() {
      return ui.status = {
        show() { this.visible = true; }, hide() { this.visible = false; }, dispose() {},
      };
    },
    async showTextDocument(doc) {
      if (!tabs.some(t => t.input.uri === doc.uri)) tabs.push({ input: new TabInputText(doc.uri) });
      const editor = { document: doc, edit: async fn => {
        fn({ replace: (range, value) => replace(doc, range.start.offset, range.end.offset, value) });
        return true;
      } };
      ui.window.activeTextEditor = editor;
      focus.fire(editor);
      return editor;
    },
    async showInformationMessage(message, ...options) {
      ui.success.push(message);
      if (options.includes(ui.info)) return ui.info;
    },
    async showWarningMessage(message, ...options) {
      ui.failures.push(message);
      const answer = ui.answers.shift();
      if (options.includes(answer)) return answer;
    },
    async showErrorMessage(message) { ui.failures.push(message); },
  });
  ui.commands = {
    registerCommand(key, fn) { commands.set(key, fn); return new Disposable(() => commands.delete(key)); },
    async executeCommand(key, ...args) {
      if (key === 'vscode.diff') {
        ui.diffs.push(await ui.comparison.provideTextDocumentContent(args[0]));
        return;
      }
      return commands.get(key)?.(...args);
    },
  };
  Object.assign(ui, {
    current: shown,
    call: (name, ...args) => ui.commands.executeCommand('sftpSyncAI.' + name, ...args),
    replace(value) { const doc = shown(); replace(doc, 0, doc.text.length, value); },
    close() {
      const doc = shown();
      if (!doc) return;
      doc.isClosed = true;
      ui.workspace.textDocuments.splice(ui.workspace.textDocuments.indexOf(doc), 1);
      const index = tabs.findIndex(t => t.input.uri === doc.uri);
      if (index >= 0) tabs.splice(index, 1);
      ui.window.activeTextEditor = undefined;
      close.fire(doc); focus.fire(undefined);
    },
    async settle() { await Promise.all([...pending]); },
    initialize() {
      ui.reset(); tabs.length = 0;
      ui.answers = []; ui.info = undefined; ui.diffs = []; ui.lastError = undefined;
      ui.workspace.isTrusted = true;
      ui.window.activeTextEditor = undefined;
    },
    registry(project, root) {
      const updates = new EventEmitter();
      return {
        all: [project], root, onChange: updates.event,
        changed(p, event) { updates.fire({ project: p, event }); },
        select(p) { this.selection = p; },
      };
    },
  });
  return ui;
};
