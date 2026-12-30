// Real OpenSSH. Inputs and cleanup are confined to newly-created per-test
// directories on the same disposable lab used by managedSsh.openssh.spec.js.
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { randomUUID } = require('node:crypto');
const { Readable } = require('node:stream');
const { loadLab } = require('./managedSshLab');
const { digest } = require('../../src/access/storage');
const { FileType, SFTPFileSystem } = require('../../src/core/fs');
const { default: TransferTask, TransferDirection } = require('../../src/core/transferTask');
const localFs = require('../../src/core/localFs').default;
const upath = require('../../src/core/upath').default;
const backup = require('../../src/core/backup');
const suite = process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
suite('OpenSSH private staging and verified backup storage', () => {
  let remote, temp, root, stage, site, config, ctx, src;
  const original = Buffer.from('previous bytes');
  const replacement = Buffer.from('published bytes');
  const id = 'managed-' + randomUUID();
  const task = (destination, options = {}) => new TransferTask({ fsPath: src, fileSystem: localFs },
    { fsPath: destination, fileSystem: remote },
    { fileType: FileType.File, transferDirection: TransferDirection.LOCAL_TO_REMOTE, transferOption: {
      serviceConfig: config, localBasePath: root, remotePath: site, backup: config.backup,
      atime: 0, mtime: 0, perserveTargetMode: true, ...options,
    } });
  const put = async (target, bytes, options = {}) => {
    await fs.writeFile(src, bytes);
    const operation = task(target, options);
    await operation.run();
    expect(operation.getWarnings()).toEqual([]);
  };
  beforeAll(async () => {
    const lab = loadLab();
    const options = { ...lab.ssh(), protocol: 'sftp', debug: () => {}, limitOpenFilesOnRemote: 127 };
    remote = new SFTPFileSystem(upath, { clientOption: options });
    await remote.connect(options, lab.auth);
    temp = await fs.mkdtemp(path.join(os.tmpdir(), 'sftp-verified-'));
    root = path.join(temp, 'workspace');
    src = path.join(root, 'input.bin');
    await fs.mkdir(root);
    backup.initBackupCatalog(path.join(temp, 'private'));
    site = '/home/lab/stage4/public/' + id;
    stage = '/home/lab/stage4/private/' + id;
    for (const dir of [site, stage]) {
      await remote.mkdir(dir);
      await remote.chmod(dir, dir === stage ? 0o700 : 0o750);
    }
    config = {
      protocol: 'sftp', remotePath: site, targetId: digest(id), assertCurrent: () => {},
      privateStageDirectory: stage, privateBackupConfirmed: true,
      backup: { enabled: false, location: 'local', folder: '.vscode/sftp-backup', onDelete: true, versions: 2 },
    };
    ctx = { config, remoteFs: remote, localBasePath: root };
  });
  afterAll(async () => {
    try {
      for (const dir of [site, stage]) {
        if (dir && dir.endsWith('/' + id)) {
          await remote.chmod(dir, 0o700);
          await remote.rmdir(dir, true);
        }
      }
    } finally {
      remote?.end();
      if (temp) await fs.rm(temp, { recursive: true, force: true });
    }
  });
  test('T02 T24 T52 direct and atomic overwrite preserve 0640, owner and group; no shared .new', async () => {
    const file = site + '/published.php';
    const foreign = file + '.new';
    expect(remote.supportsAtomicReplacement()).toBe(true);
    const partition = await remote.fileSystemId(site);
    expect(partition).toBeDefined();
    expect(await remote.fileSystemId(stage)).toEqual(partition);
    await put(file, original);
    await put(foreign, 'foreign');
    await remote.chmod(file, 0o640);
    const before = await remote.lstat(file);
    expect(before.mode).toBe(0o640);
    for (const useTempFile of [false, true]) {
      await put(file, replacement, { useTempFile, openSsh: useTempFile, fallbackMode: 0o666 });
      expect(await remote.readFile(file)).toEqual(replacement);
      const after = await remote.lstat(file);
      expect([after.uid, after.gid, after.mode]).toEqual([before.uid, before.gid, before.mode]);
    }
    expect(await remote.readFile(foreign)).toEqual(Buffer.from('foreign'));
    expect(await remote.list(stage)).toEqual([]);
  });
  test('T02 the SFTP writer closes its own descriptor and honors exclusive creation', async () => {
    const file = site + '/direct-put.txt';
    await remote.put(Readable.from([original]), file, { flags: 'wx' });
    expect(await remote.readFile(file)).toEqual(original);
    await expect(remote.put(Readable.from([replacement]), file, { flags: 'wx' })).rejects.toBeDefined();
    expect(await remote.readFile(file)).toEqual(original);
  });
  test('T02 T24 T52 rejected atomic rename retains original and foreign .new without a direct retry', async () => {
    const file = site + '/refused.txt';
    await put(file, original);
    await put(file + '.new', 'independent bytes');
    try {
      await remote.chmod(site, 0o550);
      await expect(put(file, replacement, { useTempFile: true, openSsh: true })).rejects.toBeDefined();
      expect(await remote.readFile(file)).toEqual(original);
      expect(await remote.readFile(file + '.new')).toEqual(Buffer.from('independent bytes'));
      expect(await remote.list(stage)).toEqual([]);
    } finally { await remote.chmod(site, 0o750); }
  });
  test.each([[false, 'local'], [false, 'remote'], [true, 'local'], [true, 'remote']])(
    'T24 placement remoteMode=%s location=%s, verifies opaque copy bytes and enforces privacy',
    async (remoteMode, location) => {
      const file = site + '/opaque.bin';
      const binary = Buffer.from([255, 0, 10, 4, 8, 201]);
      await put(file, binary);
      const c = { ...config, targetId: digest(JSON.stringify([id, remoteMode, location])), remoteMode,
        backup: { enabled: true, location, folder: location === 'local' ? 'copies' : stage, versions: 1, onDelete: true } };
      const address = { ...ctx, config: c, remoteMode };
      if (location === 'remote') {
        c.privateBackupConfirmed = false;
        await expect(backup.prepareBackup(address, file, { deleting: true, expectedSha256: digest(binary) }))
          .rejects.toMatchObject({ code: 'backup_unavailable' });
        c.privateBackupConfirmed = true;
      }
      const copy = await backup.prepareBackup(address, file, { deleting: true, expectedSha256: digest(binary) });
      await copy.finish('confirmed');
      const saved = await backup.requireManagedBackup(address, file, copy.id);
      expect(await saved.storage.fs.readFile(saved.copy.backupPath)).toEqual(binary);
      if (location === 'remote') {
        expect(saved.copy.backupPath.startsWith(stage + '/')).toBe(true);
        expect((await remote.lstat(saved.copy.backupPath)).mode).toBe(0o600);
      } else {
        expect(saved.copy.backupPath.startsWith(root + path.sep)).toBe(!remoteMode);
      }
    }
  );
});
