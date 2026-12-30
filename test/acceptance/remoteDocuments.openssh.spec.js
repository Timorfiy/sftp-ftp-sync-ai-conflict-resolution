'use strict';
// The UI is controlled. The cache, SFTP session, private staging directory,
// source bytes and backup verification use the production implementations.
jest.mock('vscode', () => require('./remoteDocuments.editor')());
jest.mock('../../src/modules/serviceManager', () => ({ getAllFileService: () => [] }));
jest.mock('../../src/logger', () => ({ __esModule: true, default: { debug() {}, info() {}, warn() {}, error() {}, trace() {} } }));
const ui = require('vscode');
const { connectedFixture } = require('./remoteTransfers.fixture');
const { RemoteDocuments } = require('../../src/remote/documents');
const { encodeText } = require('../../src/remote/text');
const { digest } = require('../../src/access/storage');
const { remoteFiles } = require('../../src/remote/files');
const { removeRemoteFile, renameRemoteFile } = require('../../src/remote/fileActions');
const { listManagedBackups } = require('../../src/core/backup');
const suite = process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;

suite('editor provider with real OpenSSH storage', () => {
  let fx, project, docs;
  beforeAll(async () => {
    ui.initialize();
    fx = await connectedFixture(ui);
    project = fx.project;
    project.folder.bucket = digest(fx.root);
    project.active = true;
    project.saved.label = 'Editor';
    project.saved.saveBehavior = 'server';
    docs = new RemoteDocuments(ui.registry(project, fx.storage));
    await docs.initialize();
  }, 20000);
  afterAll(async () => {
    await ui.settle();
    await docs?.dispose();
    await fx?.dispose();
  }, 20000);

  test.each([['utf-8', false], ['utf-8', true], ['windows-1251', false]])(
    'T20: a formatter shifts mixed separators in %s BOM %s, verifying the published and backup bytes',
    async (encoding,bom) => {
      project.saved.encoding=encoding;
      const file='formatter-'+encoding+'-'+bom+'.php';
      const source='<?php\r\n// Первая\n// Вторая\r\necho 41;';
      const bytes=text=>encodeText(text,encoding,bom);
      const files=remoteFiles(project);
      await files.write(file,bytes(source),{mode:'create'});
      await docs.open(project,file);
      await docs.provider.opened.get(ui.current().uri.authority).ready;
      ui.replace('line\n'+ui.current().getText());
      expect(await ui.current().save()).toBe(true);
      expect((await files.read(file,512)).bytes).toEqual(bytes(source));
      await ui.call('saveToServer');
      expect((await files.read(file,512)).bytes).toEqual(bytes('line\n'+source));
      const [copy]=await listManagedBackups(fx.backupContext,fx.publicDir+'/'+file);
      expect(copy.sha256).toBe(digest(bytes(source)));
      ui.close();
    },25000
  );

  test.each(['delete','move'])('T22: %s retires a clean open model and the name can be reused',async action=>{
    project.saved.encoding='utf-8';
    const file=action+'.txt',to='renamed.txt';
    const files=remoteFiles(project);
    await files.write(file,Buffer.from('initial'),{mode:'create'});
    await docs.open(project,file);
    project.refresh=jest.fn();
    const oldInput=ui.window.showInputBox;
    try {
      if(action==='move'){
        ui.window.showInputBox=async()=>to;
        ui.answers.push('Move File');
        await renameRemoteFile(project,docs,file);
        expect((await files.read(to,512)).bytes.toString()).toBe('initial');
      }else{
        ui.answers.push('Delete File');
        await removeRemoteFile(project,docs,file);
      }
    } finally {ui.window.showInputBox=oldInput;}
    expect(await files.stat(file)).toBeUndefined();
    expect(docs.list(project).some(row=>row.path===file)).toBe(false);
    expect(()=>docs.assertClean(project,file)).not.toThrow();
    await files.write(file,Buffer.from('new owner version'),{mode:'create'});
    await docs.open(project,file);
    await ui.settle();
    expect(ui.current().getText()).toBe('new owner version');
    ui.close();
  },25000);

  test.each([['utf-8', false], ['utf-8', true], ['windows-1251', false]])(
    'T20/T21/T48: %s with BOM %s preserves mixed EOLs, native backup and parallel edits',
    async (encoding, bom) => {
      project.saved.encoding = encoding;
      const file = 'folder/' + encoding + (bom ? '-bom' : '') + '.php';
      const source = '<?php\r\n// Первая\n// Вторая\r\necho 11;';
      const edited = source.replace('11', '12');
      const foreign = source.replace('11', '13');
      const bytes = text => encodeText(text, encoding, bom);
      const files = remoteFiles(project);
      await files.write(file, bytes(source), { mode: 'create', createParents: true });
      await docs.open(project, file);
      ui.replace('editor-only draft');
      ui.answers.push('Reload from Server');
      await ui.call('reloadFromServer');
      expect(ui.current().isDirty).toBe(false);
      expect(ui.current().text).toBe(source.replace(/\r\n/g,'\n'));
      expect((await files.read(file,512)).bytes.equals(bytes(source))).toBe(true);
      ui.replace(edited);
      expect(await ui.current().save()).toBe(true);
      expect((await files.read(file, 512)).bytes.equals(bytes(source))).toBe(true);
      expect(() => docs.assertClean(project, file)).toThrow(expect.objectContaining({ code: 'dirty_remote_buffer' }));
      await ui.call('remoteSave');
      const published = await files.read(file, 512);
      expect(published.bytes.equals(bytes(edited))).toBe(true);
      expect(docs.list(project).some(item => item.path === file)).toBe(false);
      const [copy] = await listManagedBackups(fx.backupContext, fx.publicDir + '/' + file);
      expect(copy.sha256).toBe(digest(bytes(source)));
      ui.replace(edited.replace('12', '14'));
      await files.write(file, bytes(foreign), { mode: 'replace', expectedRevision: published.revision });
      await ui.call('saveToServer');
      expect((await files.read(file, 512)).bytes.equals(bytes(foreign))).toBe(true);
      expect((await docs.savedConflict(project, file)).equals(bytes(edited.replace('12', '14')))).toBe(true);
      expect(docs.list(project)).toEqual(expect.arrayContaining([expect.objectContaining({ path: file, status: 'conflict' })]));
      ui.close();
    }, 25000
  );
});
