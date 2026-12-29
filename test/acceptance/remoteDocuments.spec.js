const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
jest.mock('vscode', () => require('./remoteDocuments.editor')());
jest.mock('../../src/remote/files', () => ({ remoteFiles: jest.fn() }));

const ui = require('vscode');
const { remoteFiles } = require('../../src/remote/files');
const { RemoteDocuments } = require('../../src/remote/documents');
const { codeError, digest } = require('../../src/access/storage');
const { encodeText, textEncoding } = require('../../src/remote/text');

const file = 'source/Альфа.php';
const original = 'first\r\nвторой\nthird\r\nlast';
const error = code => expect.objectContaining({ code });
function deferred() {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
}

describe('Remote document state and controlled provider races', () => {
  let root, project, registry, docs, files, service, writes;

  const snapshot = name => {
    const bytes = files.get(name);
    if (!bytes) throw codeError('not_found', 'Missing');
    return { bytes, sha256: digest(bytes), revision: project.generation + ':' + digest(bytes), size: bytes.length, mtime: 1 };
  };
  async function start() {
    registry = ui.registry(project, root);
    docs = new RemoteDocuments(registry);
    await docs.initialize();
  }
  async function restart() {
    await ui.settle();
    await docs.dispose();
    ui.initialize();
    project.filesConnected = false;
    project.generation++;
    await start();
  }
  beforeEach(async () => {
    ui.initialize();
    root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'remote-model-'));
    project = {
      active: true, isRemote: true, label: 'Site · DEV', generation: 1, connectionId: randomUUID(),
      profile: 'DEV', targetId: digest('DEV'), filesConnected: true, blocked: false, service: { id: 17 },
      saved: { label: 'Site', saveBehavior: 'local', encoding: 'utf-8', encodings: {} },
      config: { protocol: 'sftp' }, folder: { bucket: digest(root), save: jest.fn() },
      guard() {
        const generation = this.generation;
        return () => { if (!this.active || generation !== this.generation) throw codeError('session_revoked', 'Stale'); };
      },
      run: jest.fn(async (_config, _name, _file, run, finish) => {
        if (!project.filesConnected || (project.switching && !finish)) throw codeError('session_required', 'No login');
        return run();
      }),
    };
    files = new Map([[file, Buffer.from(original)]]);
    writes = [];
    service = {
      read: jest.fn(async name => snapshot(name)),
      stat: jest.fn(async name => files.has(name) ? snapshot(name) : undefined),
      write: jest.fn(async (name, bytes, options) => {
        if (options.mode !== 'replace' || options.expectedRevision !== snapshot(name).revision) {
          throw codeError('stale_revision', 'Changed');
        }
        writes.push(name);
        files.set(name, bytes);
        return snapshot(name);
      }),
    };
    remoteFiles.mockImplementation(() => service);
    await start();
  });
  afterEach(async () => {
    await ui.settle();
    await docs.dispose();
    await fs.rm(root, { force: true, recursive: true });
    jest.clearAllMocks();
  });

  test('T09/T17: exact URI and syntax suffix, no other project path or hidden network open', async () => {
    expect(project.run).not.toHaveBeenCalled();
    await docs.open(project, file);
    const uri = ui.current().uri;
    expect(uri.scheme).toBe('sftp-sync-remote');
    expect(uri.path).toBe('/' + file);
    expect(uri.authority).toMatch(/^[a-f0-9]{64}$/);
    expect(ui.current().text).toBe(original.replace(/\r\n/g, '\n'));
    expect(service.read).toHaveBeenCalledTimes(1);
    expect(docs.activeProject()).toBe(project);
    expect(ui.status.text).toContain('Site / DEV');
    const wrong = ui.Uri.from({ ...uri, path: '/source/other.php' });
    await expect(ui.provider.readFile(wrong)).rejects.toThrow();
    await ui.call('saveToServer', wrong);
    expect(writes).toEqual([]);
    ui.workspace.isTrusted = false;
    await expect(ui.provider.readFile(uri)).rejects.toThrow();
    expect(docs.activeProject()).toBeUndefined();
  });

  test('T48: local saves, Auto Save and programmatic saves never invoke publication', async () => {
    await docs.open(project, file);
    const changed = original.replace('второй', 'новый');
    ui.replace(changed);
    expect(() => docs.assertClean(project, file)).toThrow(error('dirty_remote_buffer'));
    await ui.call('remoteSave');
    expect(ui.current().isDirty).toBe(false);
    expect(docs.list(project)).toEqual([{ path: file, status: 'modified', profile: 'DEV', targetId: project.targetId }]);
    expect(() => docs.assertClean(project, file)).toThrow(error('dirty_remote_buffer'));
    project.saved.saveBehavior = 'server';
    ui.replace(changed + '!');
    await ui.current().save();
    expect(writes).toEqual([]);
    await ui.call('remoteSave');
    expect(writes).toEqual([file]);
    expect(files.get(file).equals(Buffer.from(changed + '!'))).toBe(true);
    expect(docs.list(project)).toEqual([]);
    expect(() => docs.assertClean(project, file)).not.toThrow();
  });

  test('T48: preserve a new save while an earlier explicit revision is in flight', async () => {
    await docs.open(project, file);
    ui.replace('accepted');
    const started = deferred(), waiting = deferred();
    const write = service.write.getMockImplementation();
    service.write.mockImplementationOnce(async (...args) => { started.release(); await waiting.promise; return write(...args); });
    const sending = ui.call('saveToServer');
    try {
      await started.promise;
      ui.replace('later');
      expect(await ui.current().save()).toBe(true);
      expect(() => docs.assertClean(project, file)).toThrow(error('dirty_remote_buffer'));
    } finally { waiting.release(); }
    await sending;
    expect(files.get(file).toString()).toBe('accepted');
    expect(ui.current().getText()).toBe('later');
    expect(docs.list(project)[0].status).toBe('modified');
    await ui.call('saveToServer');
    expect(files.get(file).toString()).toBe('later');
    expect(docs.list(project)).toEqual([]);
  });

  test('T21: conflict preserves unpublished bytes and no unsaved input is exposed by savedConflict', async () => {
    await docs.open(project, file);
    ui.replace('saved draft');
    files.set(file, Buffer.from(original.replace('first', 'other')));
    await ui.call('saveToServer');
    expect(writes).toHaveLength(0);
    expect(docs.list(project)[0].status).toBe('conflict');
    ui.replace('not saved');
    expect((await docs.savedConflict(project, file)).toString()).toBe('saved draft');
    expect(await docs.savedConflict({ ...project, targetId: digest('PROD') }, file)).toBeUndefined();
    await ui.call('compareWithServer');
    expect(ui.diffs[0]).toBe(files.get(file).toString());
    expect(writes).toHaveLength(0);
    expect(ui.current().text).toBe('not saved');
    ui.info = 'Use Current Server as Base';
    ui.answers.push('Use Server Version as Base');
    await ui.call('compareWithServer');
    expect(writes).toHaveLength(0);
    await ui.call('saveToServer');
    expect(files.get(file).toString()).toBe('not saved');
  });

  test('T25/T56: response loss persists verification across restart and never replays automatically', async () => {
    await docs.open(project, file);
    ui.replace('unconfirmed');
    service.write.mockImplementationOnce(async (name, bytes) => {
      files.set(name, bytes);
      throw codeError('outcome_unknown', 'No confirmation');
    });
    await ui.call('saveToServer');
    expect(docs.list(project)[0].status).toBe('verify');
    await restart();
    expect(docs.list(project)[0].status).toBe('verify');
    await docs.open(project, file);
    expect(service.read).toHaveBeenCalledTimes(1);
    expect(ui.status.text).toContain('Offline');
    project.filesConnected = true;
    await ui.call('saveToServer');
    expect(service.write).toHaveBeenCalledTimes(1);
    expect(docs.list(project)[0].status).toBe('verify');
    await ui.call('compareWithServer');
    expect(docs.list(project)).toHaveLength(0);
    expect(service.write).toHaveBeenCalledTimes(1);
  });

  test('T48: a reload racing newer keyboard input never replaces that input', async () => {
    await docs.open(project, file);
    const started = deferred(), gate = deferred();
    service.read.mockImplementationOnce(async name => { started.release(); await gate.promise; return snapshot(name); });
    files.set(file, Buffer.from('new server version'));
    const reading = ui.call('reloadFromServer');
    try { await started.promise; ui.replace('new keystroke'); }
    finally { gate.release(); }
    await reading;
    expect(ui.current().text).toBe('new keystroke');
    expect(ui.current().isDirty).toBe(true);
    expect(writes).toEqual([]);
    expect(ui.failures.at(-1)).toMatch(/changed/);
  });

  test('T20: an unrepresentable Auto Save preserves the last valid bytes and the input in the editor', async () => {
    project.saved.encoding = 'windows-1251';
    files.set(file, encodeText(original, 'windows-1251'));
    await docs.open(project, file);
    ui.replace(original + '😍');
    expect(await ui.current().save()).toBe(false);
    expect(ui.current().isDirty).toBe(true);
    expect(ui.current().getText()).toContain('😍');
    expect(ui.lastError).toContain('encoding_unrepresentable');
    expect(files.get(file).equals(encodeText(original, 'windows-1251'))).toBe(true);
    ui.replace('текст');
    await ui.call('saveToServer');
    expect(files.get(file).equals(encodeText('текст', 'windows-1251'))).toBe(true);
  });

  test('T20: explicitly reinterpret original bytes without conversion, and preserve the override on restart', async () => {
    files.set(file, encodeText(original, 'windows-1251'));
    ui.decisions.push('Windows-1251');
    await docs.open(project, file);
    expect(textEncoding(project, file)).toBe('windows-1251');
    expect(ui.current().getText()).toBe(original.replace(/\r\n/g, '\n'));
    expect(writes).toEqual([]);
    await restart();
    await docs.open(project, file);
    expect(ui.current().getText()).toBe(original.replace(/\r\n/g, '\n'));
    expect(service.read).toHaveBeenCalledTimes(1);
  });

  test('T25: known clean files update, but agent notifications cannot overwrite local changes', async () => {
    await docs.open(project, file);
    const published = Buffer.from('confirmed text');
    await docs.changed(project, file, published);
    await ui.settle();
    expect(ui.current().text).toBe('confirmed text');
    ui.replace('local text');
    await docs.changed(project, file, Buffer.from('agent'));
    expect(ui.current().text).toBe('local text');
    expect(docs.list(project)[0].status).toBe('conflict');
    expect(() => docs.assertClean(project, file)).toThrow(error('dirty_remote_buffer'));
  });

  test('T25: clear excludes open files and backups, and closed edits need a deliberate second decision', async () => {
    await docs.open(project, file);
    ui.replace('unpublished');
    await ui.current().save();
    ui.close();
    files.set('other.php', Buffer.from('other'));
    await docs.open(project, 'other.php');
    const backup = path.join(root, 'backup');
    await fs.writeFile(backup, 'separate');
    const context = { resource: { remoteId: 17 }, explorerContext: { fileService: project.service } };
    const decide = name => ui.decisions.push(project.label, name);
    decide('Closed, Unchanged Files');
    await ui.call('clearRemoteCache', context);
    expect(docs.list(project)).toHaveLength(1);
    decide('Include Closed Unpublished Changes');
    await ui.call('clearRemoteCache', context);
    expect(docs.list(project)).toHaveLength(1);
    decide('Include Closed Unpublished Changes');
    ui.answers.push('Clear Cache');
    await ui.call('clearRemoteCache', context);
    expect(docs.list(project)).toHaveLength(0);
    expect(ui.current().getText()).toBe('other');
    expect(await fs.readFile(backup, 'utf8')).toBe('separate');
    expect((await fs.readdir(path.join(root, 'remote-cache', project.connectionId))).length).toBe(1);
  });

  test('T41/T48: changing a profile leaves the old tab bound to its own saved copy', async () => {
    await docs.open(project, file);
    ui.replace('unpublished DEV');
    ui.answers.push('Keep Locally');
    await docs.beforeClose(project);
    project.targetId = digest('other');
    project.profile = 'PROD';
    project.generation++;
    registry.changed(project, 'profile');
    expect(docs.activeProject()).toBeUndefined();
    expect(docs.list(project)[0]).toMatchObject({ profile: 'DEV', status: 'modified' });
    await ui.call('saveToServer');
    expect(writes).toEqual([]);
    expect(ui.failures.at(-1)).toMatch(/another destination/);
    await ui.call('unpublishedChanges', 'unknown');
    expect(ui.failures.at(-1)).toMatch(/another destination/);
    await ui.call('clearRemoteCache', { resource: { remoteId: 61 } });
    expect(ui.failures.at(-1)).toMatch(/another destination/);
  });

  test('T41/T48: only a final, explicit publication may run while the project is switching', async () => {
    await docs.open(project, file);
    ui.replace('last save');
    project.switching = true;
    await expect(docs.beforeClose(project)).rejects.toThrow();
    expect(writes).toEqual([]);
    ui.answers.push('Save to Server');
    await docs.beforeClose(project);
    expect(writes).toEqual([file]);
    expect(project.run.mock.calls.at(-1)[4]).toBe(true);
  });

  test('T48: a discard decision does not cover text typed after disconnect review began', async () => {
    await docs.open(project, file);
    ui.replace('original edit');
    const choice = deferred();
    const prompt = jest.spyOn(ui.window, 'showWarningMessage').mockImplementationOnce(() => choice.promise);
    try {
      const closing = docs.beforeClose(project);
      ui.replace('more recent edit');
      ui.answers.push('Discard Changes');
      choice.release('Discard Local Changes');
      await expect(closing).rejects.toMatchObject({ code: 'local_changed' });
      expect(ui.current().text).toBe('more recent edit');
      expect(ui.current().isDirty).toBe(true);
      expect(writes).toEqual([]);
    } finally { prompt.mockRestore(); }
  });
});
