// Real loopback FTP, explicit/implicit FTPS and SFTP. Only the editor is simulated.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID, generateKeyPairSync } = require('node:crypto');
const { utils } = require('ssh2');
const docs = [];
let service;
jest.mock('vscode', () => ({
  Uri: class Uri { static from(fields) { return Object.assign(new this(), fields); } },
  EventEmitter: class EventEmitter { event = jest.fn(); fire = jest.fn(); },
  ThemeIcon: class ThemeIcon {},
  TreeItemCollapsibleState: { None: 0 },
  commands: { executeCommand: jest.fn() },
  window: { createOutputChannel: () => ({ appendLine: jest.fn(), show: jest.fn() }),
    showWarningMessage: jest.fn(async (_message, _opts, action) => action), showQuickPick: jest.fn(async rows => rows[0]) },
}));
jest.mock('../../src/logger', () => ({ __esModule: true, default: {
  info: jest.fn(), trace: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn(),
} }));
jest.mock('../../src/modules/serviceManager', () => ({ getAllFileService: () => [service] }));
jest.mock('../../src/commands/abstract/createCommand', () => ({ checkCommand: option => option }));
jest.mock('../../src/fileHandlers/shared', () => ({ refreshRemoteExplorer: jest.fn(), purgeRemoteExplorerCache: jest.fn(), refreshRemoteParent: jest.fn() }));
jest.mock('../../src/fileHandlers/transfer/conflictBridge', () => ({ isConflictPathActive: () => false }));
jest.mock('../../src/host', () => ({ getOpenTextDocuments: () => docs, showInformationMessage: jest.fn(), getUserSetting: jest.fn() }));
jest.mock('../../src/app', () => ({ __esModule: true, default: { state: {}, fsCache: new Map() } }));
const vscode = require('vscode');
const ftp = require('../fixtures/ftpServer');
const sftp = require('../fixtures/sftpServer');
const { digest } = require('../../src/access/storage');
const { Journal, Trace, withTrace } = require('../../src/access/trace');
const { FTPFileSystem, SFTPFileSystem, FileType } = require('../../src/core/fs');
const { default: TransferTask, TransferDirection } = require('../../src/core/transferTask');
const { removeRemote } = require('../../src/fileHandlers/remove');
const { renameRemote } = require('../../src/fileHandlers/rename');
const { transfer } = require('../../src/fileHandlers/transfer/transfer');
const { remoteBackupsProvider, resolveBackup, backupContentProvider } = require('../../src/modules/remoteBackups');
const restore = require('../../src/commands/commandRemoteBackupsRestore').default.handleCommand;
const localFs = require('../../src/core/localFs').default;
const upath = require('../../src/core/upath').default;
const {
  initBackupCatalog, listManagedBackups, prepareBackup, backupHistories, recordBackupChange,
  recordBackupCreation, deleteManagedBackup, releaseReviewedBackup, requireManagedBackup,
} = require('../../src/core/backup');

const modes = ['ftp', 'explicit', 'implicit', 'control', 'sftp'];
const file = '/site/document.txt';
const original = Buffer.from('A previous version');
const changed = Buffer.from('A modified version');
const binary = Buffer.from([255, 0, 13, 10, 4, 8, 24]);
const sleep = n => new Promise(resolve => setTimeout(resolve, n));

jest.setTimeout(15000);
afterEach(() => {
  docs.length = 0;
  jest.restoreAllMocks();
  remoteBackupsProvider.clearSelectedFile();
});

async function fixture(mode, work, options = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'managed-files-'));
  const root = path.join(temp, 'workspace');
  const storage = path.join(temp, 'private');
  await fs.mkdir(root);
  initBackupCatalog(storage);
  const local = path.join(root, 'document.txt');
  await fs.writeFile(local, changed);
  const secure = mode === 'explicit' ? true : mode === 'ftp' || mode === 'sftp' ? false : mode;
  const hostKey = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1', privateKeyEncoding: { type: 'sec1', format: 'pem' },
  }).privateKey;
  const hostPin = digest(utils.parseKey(hostKey).getPublicSSH());
  const server = mode === 'sftp' ? await sftp({ hostKey }) : await ftp({ secure, ...options });
  const sandbox = server.sandbox;
  const tls = options.untrusted ? {} : { ca: await fs.readFile(require.resolve('../fixtures/ftp-test-cert.pem')) };
  const config = {
    host: options.wrongIdentity ? '127.0.0.2' : '127.0.0.1', port: server.port,
    username: sandbox.credentials.username, password: sandbox.credentials.password,
    debug: jest.fn(), connectTimeout: 2500, keepalive: 0, secure, secureOptions: tls, remotePath: '/site',
    limitOpenFilesOnRemote: options.limit,
    targetId: digest('dev'), protocol: mode === 'sftp' ? 'sftp' : 'ftp', assertCurrent: jest.fn(),
    backup: { enabled: false, location: 'local', folder: '.vscode/sftp-backup', versions: 2, onDelete: true },
  };
  const remote = new (mode === 'sftp' ? SFTPFileSystem : FTPFileSystem)(upath, { clientOption: config });
  const connect = () => remote.connect(config, { requestSecret: async () => undefined, verifyHostKey: async pin => pin === hostPin });
  await sandbox.seed(file, original);
  service = {
    id: 8, baseDir: root, workspace: root, getConfig: () => config, getConnectionLabel: () => 'Synthetic DEV',
    getRemoteFileSystem: async () => remote, getLocalFileSystem: () => localFs,
  };
  const context = (name = file) => ({
    fileService: service, config, connectionLabel: 'DEV',
    target: { remoteFsPath: name, localFsPath: path.join(root, path.posix.relative(config.remotePath, name)) },
  });
  const ctx = { config, remoteFs: remote, localBasePath: root };
  const task = extra => new TransferTask(
    { fsPath: local, fileSystem: localFs }, { fsPath: file, fileSystem: remote },
    { fileType: FileType.File, transferDirection: TransferDirection.LOCAL_TO_REMOTE, transferOption: {
      serviceConfig: config, localBasePath: root, remotePath: config.remotePath, backup: config.backup,
      perserveTargetMode: true, atime: 0, mtime: 0, ...extra,
    } }
  );
  const count = (...names) => sandbox.operations.filter(op => names.includes(op.operation)).length;
  try {
    if (!options.defer) await connect();
    await work({ sandbox, config, remote, ctx, storage, local, root, count, task, connect, server, context });
  } finally {
    remote.end();
    await server.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

test.each(modes)('T02 T24 %s: a source lost after preflight never opens a destination', mode =>
  fixture(mode, async ({ local, task, count, sandbox }) => {
    await fs.access(local);
    await fs.unlink(local);
    for (const perserveTargetMode of [true, false]) await expect(task({ perserveTargetMode }).run()).rejects.toBeDefined();
    expect(count('STOR', 'OPEN_WRITE')).toBe(0);
    expect(await sandbox.read(file)).toEqual(original);
  }));

test.each(['explicit', 'implicit', 'control'])('T02 %s: authenticated control, refused PROT P, no data commands', mode =>
  fixture(mode, async ({ connect, count, server }) => {
    await expect(connect()).rejects.toThrow('FTPS data protection');
    expect(count('PROT')).toBe(1);
    expect(count('EPSV', 'PASV', 'LIST', 'RETR', 'STOR')).toBe(0);
    expect(server.peers.some(p => p.kind === 'data')).toBe(false);
  }, { defer: true, denyProtP: true }));

test.each(['explicit','implicit','control'])('T02 %s: authenticated control and every data channel use TLS',mode=>
  fixture(mode,async ({remote,task,server,sandbox})=>{
    await task().run();
    expect(await remote.readFile(file)).toEqual(changed);
    expect(await sandbox.read(file)).toEqual(changed);
    expect(sandbox.operations.filter(row=>row.operation==='PROT').map(row=>row.target)).toEqual(['P']);
    const control=server.peers.filter(peer=>peer.kind==='control');
    const data=server.peers.filter(peer=>peer.kind==='data');
    expect(control).toMatchObject([{tls:true}]);
    expect(data.length).toBeGreaterThanOrEqual(2);
    expect(data.every(peer=>peer.tls)).toBe(true);
  }));

test.each(['explicit', 'implicit'])('T02 %s: reject an unknown CA and wrong server name', async mode => {
  for (const subject of ['wrongIdentity', 'untrusted']) {
    await fixture(mode, async ({ connect, count }) => {
      await expect(connect()).rejects.toMatchObject({
        code: subject === 'wrongIdentity' ? 'ERR_TLS_CERT_ALTNAME_INVALID' : 'DEPTH_ZERO_SELF_SIGNED_CERT',
      });
      expect(count('USER', 'PASS', 'STOR')).toBe(0);
    }, { defer: true, [subject]: true });
  }
});

test('T11 FTP shutdown interrupts the current command and rejects queued work', () =>
  fixture('ftp', async ({ remote, count, task }) => {
    const stalled = remote.ftp.pwd();
    const queued = task().run();
    const settled = Promise.allSettled([stalled, queued]);
    for (let n = 0; count('PWD') === 0 && n < 100; ++n) await sleep(5);
    expect(count('PWD')).toBe(1);
    const start = Date.now();
    remote.end();
    expect((await settled).map(r => r.status)).toEqual(['rejected', 'rejected']);
    expect(Date.now() - start).toBeLessThan(1500);
    expect(count('STOR')).toBe(0);
  }, { stallCommand: 'PWD' }));

test.each(modes)('T24 %s: binary delete, limit one, restore actual bytes, no overwrite after recreation', mode =>
  fixture(mode, async ({ sandbox, config, ctx, context, storage }) => {
    config.backup.enabled = true;
    config.backup.versions = 1;
    const A = await prepareBackup(ctx, file);
    await A.finish('confirmed');
    await sandbox.seed(file, binary);
    await removeRemote(context());
    expect(await sandbox.exists(file)).toBe(false);
    initBackupCatalog(storage);
    const deleted = await backupHistories(config);
    expect(deleted).toMatchObject([{ originalPath: file, deleted: true }]);
    await remoteBackupsProvider.showDeleted();
    const versions = await remoteBackupsProvider.getChildren();
    expect(versions).toHaveLength(1);
    expect(await fs.readFile(versions[0].backupPath)).toEqual(binary);
    await restore(versions[0]);
    expect(await sandbox.read(file)).toEqual(binary);
    await sandbox.seed(file, changed);
    await expect(restore(versions[0])).rejects.toThrow('new file');
    expect(await sandbox.read(file)).toEqual(changed);
  }));

test('T24 restore B over C with limit two, unknown hold survives restart and blocks deletion', () =>
  fixture('sftp', async ({ sandbox, config, ctx, storage }) => {
    config.backup.enabled = true;
    const A = await prepareBackup(ctx, file);
    await A.finish('confirmed');
    await sandbox.seed(file, 'B');
    const B = await prepareBackup(ctx, file);
    await B.finish('confirmed');
    await sandbox.seed(file, 'C');
    remoteBackupsProvider.setSelectedFile(service.id, file);
    const copies = await remoteBackupsProvider.getChildren();
    const selected = copies.find(item => item.id === B.id);
    await restore(selected);
    expect((await sandbox.read(file)).toString()).toBe('B');
    const both = await listManagedBackups(ctx, file);
    expect(both).toHaveLength(2);
    expect(both.map(v => v.sha256).sort()).toEqual([digest('B'), digest('C')].sort());
    const held = await prepareBackup(ctx, file, { restoreId: B.id });
    await held.finish('unknown');
    initBackupCatalog(storage);
    expect(await listManagedBackups(ctx, file)).toHaveLength(3);
    await expect(deleteManagedBackup(ctx, file, B.id)).rejects.toMatchObject({ code: 'backup_protected' });
    await releaseReviewedBackup(config, file, held.id, ctx);
    expect(await listManagedBackups(ctx, file)).toHaveLength(2);
    await deleteManagedBackup(ctx, file, held.id);
    expect(await listManagedBackups(ctx, file)).toHaveLength(1);
  }));

test('T24 disabled and zero keep nothing, ordinary backup error warns, mandatory copy blocks deletion', () =>
  fixture('sftp', async ({ sandbox, local, task, config, context, ctx, root }) => {
    config.backup.enabled = true;
    config.backup.versions = 0;
    expect(await prepareBackup(ctx, file)).toBeUndefined();
    await fs.writeFile(path.join(root, '.vscode'), 'occupied');
    config.backup.versions = 1;
    const attempt = task();
    await attempt.run();
    expect(attempt.getWarnings()).toMatchObject([{ failureId: 'backup.overwrite-failed' }]);
    expect(await sandbox.read(file)).toEqual(await fs.readFile(local));
    await expect(removeRemote(context())).rejects.toMatchObject({ failureId: 'backup.delete-preflight-failed' });
    expect(await sandbox.read(file)).toEqual(changed);
  }));

test.each([false, true])('T24 folder membership changes after preparation, fail copy = %s', fail =>
  fixture('sftp', async ({ sandbox, ctx, config, context }) => {
    config.backup.enabled = true;
    const root = '/site/folder';
    await sandbox.seed(root + '/first', 'A');
    const write = localFs.put.bind(localFs);
    let writes = 0;
    jest.spyOn(localFs, 'put').mockImplementation(async (...args) => {
      if (++writes === 1) await sandbox.seed(root + '/second', binary);
      else if (fail) throw Object.assign(new Error('quota'), { code: 'ENOSPC' });
      await write(...args);
    });
    const remove = removeRemote(context(root));
    if (fail) {
      await expect(remove).rejects.toMatchObject({ failureId: 'backup.delete-preflight-failed' });
      expect(await sandbox.exists(root + '/first')).toBe(true);
      expect(await sandbox.read(root + '/second')).toEqual(binary);
    } else {
      await remove;
      expect(await sandbox.exists(root)).toBe(false);
      expect((await listManagedBackups(ctx, root + '/second'))[0].sha256).toBe(digest(binary));
    }
  }));

test('T24 isolation, move, recreation, profile switch, corrupt backup and forged preview', () =>
  fixture('sftp', async ({ config, ctx, sandbox, storage }) => {
    config.backup.enabled = true;
    const dev = config.targetId;
    const copy = await prepareBackup(ctx, file);
    await copy.finish('confirmed');
    remoteBackupsProvider.setSelectedFile(service.id, file);
    const [item] = await remoteBackupsProvider.getChildren();
    config.targetId = digest('prod');
    expect(() => resolveBackup(item)).toThrow('profile');
    expect(await listManagedBackups(ctx, file)).toHaveLength(0);
    const prod = await prepareBackup(ctx, file);
    await prod.finish('confirmed');
    config.targetId = dev;
    const next = '/site/renamed.txt';
    await recordBackupChange(config, file, next);
    initBackupCatalog(storage);
    expect((await listManagedBackups(ctx, next)).map(row => row.id)).toEqual([copy.id]);
    await recordBackupChange(config, next);
    await recordBackupCreation(config, next);
    await sandbox.seed(next, 'Fresh');
    const fresh = await prepareBackup(ctx, next);
    await fresh.finish('confirmed');
    const versions = await listManagedBackups(ctx, next);
    expect(versions.find(v => v.id === fresh.id).history.deleted).toBe(false);
    expect(versions.find(v => v.id === copy.id).history.deleted).toBe(true);
    await fs.writeFile(item.backupPath, Buffer.alloc(original.length));
    await expect(requireManagedBackup(ctx, next, copy.id)).rejects.toMatchObject({ code: 'backup_unavailable' });
    await expect(backupContentProvider.provideTextDocumentContent({ path: item.backupPath })).rejects.toThrow('Backups');
  }));

test.each(['ftp','explicit'])('T22 %s case-only destination hidden by LIST needs independent absence',mode=>
  fixture(mode,async({remote,context,sandbox,count})=>{
    const dest='/site/DOCUMENT.txt';
    // On a case-sensitive filesystem create the distinct hidden name, too.
    // A case-insensitive server resolving the alias is equally ambiguous.
    if(!await sandbox.exists(dest))await sandbox.seed(dest,binary);
    const prior=await sandbox.read(dest);
    const {inspectRemote}=require('../../src/mcp/filePaths');
    await expect(inspectRemote(remote,'/site',dest,file)).rejects.toBeDefined();
    await expect(renameRemote(context(),{newRemotePath:dest})).rejects.toBeDefined();
    expect(count('SIZE')).toBeGreaterThanOrEqual(2);
    expect(count('RNTO','STOR')).toBe(0);
    expect(await sandbox.read(file)).toEqual(original);
    expect(await sandbox.read(dest)).toEqual(prior);
  },{omittedName:'DOCUMENT.txt'}));

test.each(['ftp','sftp'])('T42 %s recheck disappearance after watcher delete preflight',mode=>
  fixture(mode,async({remote,context,sandbox,count,local})=>{
    const {withActivityOrigin}=require('../../src/modules/activity');
    await fs.unlink(local);
    let restored=false;
    const stat=remote.lstat.bind(remote);
    remote.lstat=async name=>{
      const state=await stat(name);
      if(name===file&&!restored){
        restored=true;
        await fs.writeFile(local,changed);
      }
      return state;
    };
    await expect(withActivityOrigin('watcher',()=>removeRemote(context()))).rejects.toMatchObject({code:'local_changed'});
    expect(restored).toBe(true);
    expect(count('DELE','UNLINK','REMOVE')).toBe(0);
    expect(await sandbox.read(file)).toEqual(original);
    expect(await fs.readFile(local)).toEqual(changed);
  }));

test('T22 hidden destination and ambiguous FTP 550 cannot become a safe missing name', async () => {
  for (const option of [{ hideDotFiles: true }, { ambiguousMissing: true }]) {
    await fixture('ftp', async ({ count, context, sandbox }) => {
      const dest = '/site/.hidden';
      if (option.hideDotFiles) await sandbox.seed(dest, binary);
      await expect(renameRemote(context(), { newRemotePath: dest })).rejects.toBeDefined();
      expect(count('RNTO', 'STOR')).toBe(0);
      expect(await sandbox.read(file)).toEqual(original);
      if (option.hideDotFiles) expect(await sandbox.read(dest)).toEqual(binary);
    }, option);
  }
});

test.each(['ftp', 'sftp'])('T22 %s: only an absent source AND free destination may trigger a later upload', mode =>
  fixture(mode, async ({ sandbox, count, context }) => {
    const from = '/site/missing';
    await expect(renameRemote(context(from), { newRemotePath: file })).rejects.toMatchObject({ code: 'target_exists' });
    await expect(renameRemote(context(from), { newRemotePath: '/site/free' }))
      .rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND_TARGET_FREE' });
    sandbox.denyWrite(file);
    await expect(renameRemote(context(), { newRemotePath: '/site/refused' })).rejects.toBeDefined();
    sandbox.allowWrite(file);
    sandbox.disconnect(mode === 'ftp' ? 'after-RNTO' : 'after-RENAME');
    await expect(renameRemote(context(), { newRemotePath: '/site/moved' })).rejects.toMatchObject({ code: 'outcome_unknown' });
    expect(count('STOR', 'OPEN_WRITE')).toBe(0);
    expect(await sandbox.read('/site/moved')).toEqual(original);
  }));

test('T48 an unsaved edit after preflight must not auto-save, upload or truncate', () =>
  fixture('sftp', async ({ sandbox, remote, local, config, count, root }) => {
    const save = jest.fn();
    const args = { srcFs: localFs, srcFsPath: local, targetFs: remote, targetFsPath: file,
      transferDirection: TransferDirection.LOCAL_TO_REMOTE,
      transferOption: { serviceConfig: config, localBasePath: root, agentUpload: true, perserveTargetMode: true } };
    docs.push({ isDirty: true, fileName: local, save });
    await expect(transfer(args, () => {})).rejects.toMatchObject({ code: 'dirty_local_buffer' });
    docs.length = 0;
    const queue = [];
    await transfer(args, task => queue.push(task));
    config.assertCurrent = () => { throw Object.assign(new Error('dirty'), { code: 'dirty_local_buffer' }); };
    await expect(queue[0].run()).rejects.toMatchObject({ code: 'dirty_local_buffer' });
    expect(save).not.toHaveBeenCalled();
    expect(count('OPEN_WRITE')).toBe(0);
    expect(await sandbox.read(file)).toEqual(original);
  }));

test('T11 T56 one interrupted upload leaves unknown with a durable rollback reference and no retry', () =>
  fixture('sftp', async ({ config, ctx, task, sandbox, storage, count }) => {
    config.backup.enabled = true;
    const id = randomUUID();
    const journal = new Journal(storage, id);
    const trace = new Trace(journal, { targetId: config.targetId, profile: 'dev', connectionId: id, environment: 'development' },
      'AI', 'upload', () => {});
    sandbox.disconnect('upload');
    await expect(withTrace(trace, () => task().run())).rejects.toMatchObject({ code: 'outcome_unknown' });
    const recovered = new Journal(storage, id);
    await recovered.load();
    const [entry] = recovered.entries();
    const [copy] = await listManagedBackups(ctx, file);
    expect(entry.status).toBe('unknown');
    expect(entry.items).toMatchObject([{ state: 'unknown', path: file, backupId: copy.id }]);
    expect(copy.protected).toBe(true);
    expect(count('OPEN_WRITE')).toBe(1);
    expect(await sandbox.read(file)).toEqual(changed.subarray(0, 4));
  }));

test('T24 T41 profile change during a restore dialog refuses the stale selection', () =>
  fixture('sftp', async ({ config, ctx, sandbox }) => {
    config.backup.enabled = true;
    const copy = await prepareBackup(ctx, file);
    await copy.finish('confirmed');
    await sandbox.seed(file, changed);
    remoteBackupsProvider.setSelectedFile(service.id, file);
    const [item] = await remoteBackupsProvider.getChildren();
    vscode.window.showWarningMessage.mockImplementationOnce(async () => { config.targetId = digest('other'); return 'Restore'; });
    await expect(restore(item)).rejects.toThrow('profile');
    expect(await sandbox.read(file)).toEqual(changed);
  }));

test('T48 an edit while FTP is preparing a passive data socket is rejected before STOR', () =>
  fixture('ftp', async ({ sandbox, config, remote, task, count }) => {
    const put = remote.put.bind(remote);
    const dirty = Object.assign(new Error('Unsaved buffer.'), { code: 'dirty_local_buffer' });
    jest.spyOn(remote, 'put').mockImplementation((...args) => {
      const transfer = put(...args);
      config.assertCurrent = () => { throw dirty; };
      return transfer;
    });
    await expect(task().run()).rejects.toMatchObject({ code: 'dirty_local_buffer' });
    expect(count('STOR')).toBe(0);
    expect(await sandbox.read(file)).toEqual(original);
  }));

test('T02 T48 queued SFTP descriptor rechecks dirty state on release', () =>
  fixture('sftp', async ({ sandbox, remote, config, task, count }) => {
    const held = await Promise.all(Array.from({ length: 127 }, () => remote.open(file, 'r')));
    try {
      const open = jest.spyOn(remote, 'open');
      const pending = task().run();
      for (let n = 0; open.mock.calls.length === 0 && n < 100; ++n) await sleep(5);
      expect(open.mock.calls.length).toBe(1);
      expect(count('OPEN_WRITE')).toBe(0);
      config.assertCurrent = () => { throw Object.assign(new Error('Unsaved buffer.'), { code: 'dirty_local_buffer' }); };
      await remote.close(held.pop());
      await expect(pending).rejects.toMatchObject({ code: 'dirty_local_buffer' });
      expect(count('OPEN_WRITE')).toBe(0);
      expect(await sandbox.read(file)).toEqual(original);
    } finally { await Promise.all(held.map(fd => remote.close(fd))); }
  }, { limit: 127 }));

test('T11 confirmed bytes survive a failed success callback as a warning', () =>
  fixture('sftp', async ({ task, sandbox, count }) => {
    const action = task({ onTransferSuccess: async () => { throw new Error('simulated state failure'); } });
    await action.run();
    expect(count('OPEN_WRITE')).toBe(1);
    expect(await sandbox.read(file)).toEqual(changed);
    expect(action.getWarnings()).toMatchObject([{ failureId: 'transfer.follow-up' }]);
  }));

test.each([1, 2, 3, 100])('T24 managed retention limit %d keeps the final rollback', versions =>
  fixture('sftp', async ({ ctx, config, sandbox }) => {
    config.backup.enabled = true;
    config.backup.versions = versions;
    let last;
    for (let i = 0; i < versions + 2; ++i) {
      await sandbox.seed(file, String(i));
      last = await prepareBackup(ctx, file);
      await last.finish('confirmed');
    }
    const kept = await listManagedBackups(ctx, file);
    expect(kept).toHaveLength(versions);
    expect(kept.map(copy => copy.id)).toContain(last.id);
    expect(kept.every(copy => !copy.protected)).toBe(true);
    expect(await fs.readFile(kept.find(copy => copy.id === last.id).backupPath, 'utf8')).toBe(String(versions + 1));
  }), 60000);

test('T18 T24 a linked backup root or a changed source cannot destroy the original', () =>
  fixture('sftp', async ({ task, sandbox, storage, local, root, config, context, remote, count }) => {
    config.backup.enabled = true;
    await fs.mkdir(storage, { recursive: true });
    await fs.symlink(storage, path.join(root, '.vscode'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(removeRemote(context())).rejects.toMatchObject({ failureId: 'backup.delete-preflight-failed' });
    expect(await fs.readdir(storage)).toEqual([]);
    config.backup.enabled = false;
    const inspect = remote.lstat.bind(remote);
    jest.spyOn(remote, 'lstat').mockImplementationOnce(async name => {
      await fs.rename(local, local + '.prior');
      await fs.writeFile(local, 'not approved');
      return inspect(name);
    });
    await expect(task().run()).rejects.toMatchObject({ code: 'conflict' });
    expect(await sandbox.read(file)).toEqual(original);
    expect(count('OPEN_WRITE', 'REMOVE')).toBe(0);
  }));

test.each(['sftp', 'ftp'])('T02 T24 %s: staged mode refuses a public-only layout before opening a file', mode =>
  fixture(mode, async ({ task, sandbox, count }) => {
    await sandbox.seed(file + '.new', binary);
    await expect(task({ useTempFile: true }).run()).rejects.toMatchObject({ code: 'safe_commit_unsupported' });
    expect(count('STOR', 'OPEN_WRITE', 'REMOVE', 'DELE')).toBe(0);
    expect(await sandbox.read(file + '.new')).toEqual(binary);
    expect(await sandbox.read(file)).toEqual(original);
  }));

test.each(['ftp','explicit'])('T02 %s hidden files and directories survive a download sync with delete',async mode=>{
  const {sync}=require('../../src/fileHandlers/transfer/transfer');
  for(const kind of ['file','missing-but-denied','directory','verified-missing']) {
    const name=kind==='directory'?'.hidden':'.htaccess';
    await fixture(mode,async({root,remote,config,sandbox,count})=>{
      const location=path.join(root,name);
      if(kind==='directory')await fs.mkdir(location);
      const local=kind==='directory'?path.join(location,'inside.txt'):location;
      await fs.writeFile(local,changed);
      const source='/site/'+name;
      if(kind==='directory')await sandbox.seed(source+'/inside.txt',original);
      if(kind==='file')await sandbox.seed(source,original);
      if(kind==='missing-but-denied')sandbox.deny(source);
      const run=sync({srcFs:remote,srcFsPath:'/site',targetFs:localFs,targetFsPath:root,
        transferDirection:TransferDirection.REMOTE_TO_LOCAL,
        transferOption:{serviceConfig:config,localBasePath:root,perserveTargetMode:true,delete:true}},()=>{});
      if(kind==='verified-missing'){
        await run;
        await expect(fs.stat(local)).rejects.toMatchObject({code:'ENOENT'});
      }else{
        await expect(run).rejects.toBeDefined();
        expect(await fs.readFile(local)).toEqual(changed);
      }
      expect(count('SIZE')).toBeGreaterThan(0);
      expect(count('RNTO','DELE','STOR')).toBe(0);
    },{hideDotFiles:true});
  }
});

test('T18 T24 sync delete keeps protected children and does not promise deletion copies', () =>
  fixture('sftp', async ({ root, remote, config, sandbox, count }) => {
    const { sync } = require('../../src/fileHandlers/transfer/transfer');
    config.assertCurrent = name => {
      if (name?.endsWith('.env')) throw Object.assign(new Error('protected'), { code: 'protected_path' });
    };
    config.backup.enabled = true;
    const run = () => sync({
      srcFs: localFs, srcFsPath: root, targetFs: remote, targetFsPath: '/site',
      transferDirection: TransferDirection.LOCAL_TO_REMOTE,
      transferOption: { serviceConfig: config, localBasePath: root, perserveTargetMode: true, delete: true },
    }, () => {});
    await sandbox.seed('/site/folder/.env', 'synthetic');
    await expect(run()).rejects.toBeDefined();
    expect(count('REMOVE', 'RMDIR')).toBe(0);
    expect(await sandbox.exists('/site/folder/.env')).toBe(true);
    await fs.unlink(sandbox.resolve('/site/folder/.env').localPath);
    await sandbox.seed('/site/folder/ordinary', 'synthetic');
    await run();
    expect(await sandbox.exists('/site/folder')).toBe(false);
    expect(await fs.readdir(root)).toEqual(['document.txt']);
  }));
