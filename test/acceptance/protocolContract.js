const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const upath = require('../../src/core/upath').default;
const localFs = require('../../src/core/localFs').default;
const FileService = require('../../src/core/fileService').default;
const { FTPFileSystem, SFTPFileSystem, FileType } = require('../../src/core/fs');
const { TransferDirection } = require('../../src/core/transferTask');
const { transfer } = require('../../src/fileHandlers/transfer/transfer');
const { createTransferRetryOptions } = require('../../src/fileHandlers/transfer/retryOptions');
const {
  createConflictLifecycle,
  UploadConflictAbortError,
} = require('../../src/fileHandlers/transfer/conflictCheck');
const { initRemoteBaselineStore } = require('../../src/fileHandlers/transfer/remoteBaseline');
const {
  createRemoteIfNoneExist,
  getAllRemoteFs,
  removeRemoteFs,
} = require('../../src/core/remoteFs');
const { probeConnection } = require('../../src/core/connectionProbe');
const { withRetry, isConnectionError } = require('../../src/helper');
const { captureConflict, waitForConflictDecision } = require('../../src/fileHandlers/transfer/conflictBridge');
const vscode = require('vscode');
const { sync2Local, sync2Remote } = require('../../src/fileHandlers/transfer');

function memoryMemento() {
  let state = {};
  return {
    get(_key, fallback) {
      return state || fallback;
    },
    async update(_key, value) {
      state = value;
    },
  };
}

async function runTransfer({
  srcFs,
  targetFs,
  src,
  target,
  direction,
  lifecycle = {},
}) {
  const tasks = [];
  await transfer({
    srcFsPath: src,
    srcFs,
    targetFsPath: target,
    targetFs,
    transferDirection: direction,
    transferOption: {
      perserveTargetMode: false,
      useTempFile: false,
      openSsh: false,
      ...lifecycle,
    },
  }, task => tasks.push(task));
  for (const task of tasks) {
    await task.run();
  }
}

module.exports = function protocolContract({
  protocol,
  startServer,
  startUnknownTimestampServer,
}) {
  describe(`${protocol.toUpperCase()} loopback acceptance`, () => {
    let server;
    let remoteFs;
    let localRoot;
    let option;

    function connectOption(port, overrides = {}) {
      return {
        protocol,
        host: '127.0.0.1',
        port,
        username: 'test',
        password: 'test',
        connectTimeout: 750,
        keepalive: 0,
        remoteTimeOffsetInHours: 0,
        workspace: localRoot,
        debug: () => {},
        ...overrides,
      };
    }

    function serviceConfig(overrides = {}) {
      return {
        protocol,
        host: '127.0.0.1',
        port: server.port,
        username: 'test',
        password: 'test',
        remotePath: '/',
        conflictCheck: true,
        watcher: { files: false, autoUpload: false, autoDelete: false, autoRename: false },
        syncOption: {},
        backup: { enabled: false, folder: '.backup', versions: 0, onDelete: false },
        ignore: [],
        ignoreFile: '',
        concurrency: 1,
        remoteTimeOffsetInHours: 0,
        uploadOnSave: false,
        useTempFile: false,
        openSsh: false,
        downloadOnOpen: false,
        remoteExplorer: { order: 0 },
        limitOpenFilesOnRemote: false,
        secure: false,
        passphrase: '',
        interactiveAuth: false,
        algorithms: {},
        hop: [],
        ...overrides,
      };
    }

    async function createFs(overrides = {}) {
      const currentOption = connectOption(server.port, overrides);
      const Constructor = protocol === 'ftp' ? FTPFileSystem : SFTPFileSystem;
      const instance = new Constructor(upath, {
        clientOption: currentOption,
        remoteTimeOffsetInHours: 0,
      });
      await instance.connect(currentOption, {
        requestSecret: async () => currentOption.password,
        verifyHostKey: async () => true,
      });
      return instance;
    }

    async function unusedLoopbackPort() {
      const listener = net.createServer();
      await new Promise((resolve, reject) => {
        listener.once('error', reject);
        listener.listen(0, '127.0.0.1', resolve);
      });
      const port = listener.address().port;
      await new Promise(resolve => listener.close(resolve));
      return port;
    }

    async function waitForConnectionsToClose() {
      for (let attempt = 0; attempt < 40 && server.activeConnections > 1; attempt += 1) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
    }

    function bulkSyncContext(localPath, remotePath, overrides = {}) {
      const config = serviceConfig({
        conflictCheck: false,
        syncOption: {
          delete: false,
          skipCreate: false,
          ignoreExisting: false,
          update: false,
        },
        ...overrides,
      });
      const fileService = new FileService(localRoot, localRoot, config);
      fileService.getRemoteFileSystem = jest.fn(async () => remoteFs);
      const resolvedConfig = fileService.getConfig(null);
      return {
        target: {
          localFsPath: localPath,
          remoteFsPath: remotePath,
        },
        fileService,
        config: resolvedConfig,
        connectionLabel: `${protocol.toUpperCase()} loopback`,
      };
    }

    beforeEach(async () => {
      jest.clearAllMocks();
      server = undefined;
      remoteFs = undefined;
      option = undefined;
      localRoot = await fs.promises.mkdtemp(path.join(os.tmpdir(), `sftp-sync-${protocol}-`));
      server = await startServer();
      option = connectOption(server.port);
      remoteFs = await createFs();
      initRemoteBaselineStore(memoryMemento());
    });

    afterEach(async () => {
      if (option) removeRemoteFs(option);
      if (remoteFs) remoteFs.end();
      if (server) await server.close();
      if (localRoot) await fs.promises.rm(localRoot, { recursive: true, force: true });
    });

    test('connects, browses, uploads, and downloads byte-identical content', async () => {
      await server.sandbox.mkdir('/seed');
      await server.sandbox.seed('/seed/remote.bin', Buffer.from([0, 1, 2, 255]));

      const entries = await remoteFs.list('/seed');
      expect(entries.map(entry => entry.name)).toContain('remote.bin');
      expect(entries[0].type).toBe(FileType.File);

      const uploadPath = path.join(localRoot, 'upload.bin');
      const uploadBytes = Buffer.from('first transfer \0 bytes', 'utf8');
      await fs.promises.writeFile(uploadPath, uploadBytes);
      await runTransfer({
        srcFs: localFs,
        targetFs: remoteFs,
        src: uploadPath,
        target: '/uploaded/upload.bin',
        direction: TransferDirection.LOCAL_TO_REMOTE,
      });
      expect(await server.sandbox.read('/uploaded/upload.bin')).toEqual(uploadBytes);

      const downloadPath = path.join(localRoot, 'download.bin');
      await runTransfer({
        srcFs: remoteFs,
        targetFs: localFs,
        src: '/uploaded/upload.bin',
        target: downloadPath,
        direction: TransferDirection.REMOTE_TO_LOCAL,
      });
      expect(await fs.promises.readFile(downloadPath)).toEqual(uploadBytes);
    });

    test('bulk upload cancellation does not connect, list, delete, or change either tree', async () => {
      const localPath = path.join(localRoot, 'bulk-cancel');
      await fs.promises.mkdir(localPath);
      await fs.promises.writeFile(path.join(localPath, 'overwrite.txt'), 'local replacement');
      await server.sandbox.mkdir('/bulk-cancel');
      await server.sandbox.seed('/bulk-cancel/overwrite.txt', 'remote original');
      await server.sandbox.seed('/bulk-cancel/remote-only.txt', 'must remain');
      const context = bulkSyncContext(localPath, '/bulk-cancel', {
        syncOption: {
          delete: true,
          skipCreate: false,
          ignoreExisting: false,
          update: false,
        },
      });
      const remoteBefore = await server.sandbox.snapshot();
      const localBefore = await fs.promises.readFile(
        path.join(localPath, 'overwrite.txt')
      );
      const connectionsBefore = server.connectionCount;
      server.sandbox.clearOperations();
      vscode.window.showWarningMessage.mockResolvedValueOnce(undefined);

      await sync2Remote(context);

      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        'Confirm Local → Remote (upload) sync',
        expect.objectContaining({
          modal: true,
          detail: expect.stringContaining(
            'Remote files and folders absent locally will be deleted remotely.'
          ),
        }),
        'Sync Local → Remote'
      );
      expect(context.fileService.getRemoteFileSystem).not.toHaveBeenCalled();
      expect(server.connectionCount).toBe(connectionsBefore);
      expect(server.sandbox.operations).toEqual([]);
      expect(await server.sandbox.snapshot()).toEqual(remoteBefore);
      expect(await fs.promises.readFile(path.join(localPath, 'overwrite.txt'))).toEqual(
        localBefore
      );
    });

    test('delete-enabled Remote → Local cancellation preserves both trees', async () => {
      const localPath = path.join(localRoot, 'download-delete-cancel');
      await fs.promises.mkdir(localPath);
      await fs.promises.writeFile(path.join(localPath, 'local-only.txt'), 'must remain local');
      await server.sandbox.mkdir('/download-delete-cancel');
      await server.sandbox.seed('/download-delete-cancel/remote.txt', 'must remain remote');
      const context = bulkSyncContext(localPath, '/download-delete-cancel', {
        syncOption: {
          delete: true,
          skipCreate: false,
          ignoreExisting: false,
          update: false,
        },
      });
      const remoteBefore = await server.sandbox.snapshot();
      const localBefore = await fs.promises.readFile(
        path.join(localPath, 'local-only.txt')
      );
      const connectionsBefore = server.connectionCount;
      server.sandbox.clearOperations();
      vscode.window.showWarningMessage.mockResolvedValueOnce(undefined);

      await sync2Local(context);

      expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(
        'Confirm Remote → Local sync',
        expect.objectContaining({
          modal: true,
          detail: expect.stringContaining(
            'Local files and folders absent remotely will be deleted locally.'
          ),
        }),
        'Sync Remote → Local'
      );
      expect(context.fileService.getRemoteFileSystem).not.toHaveBeenCalled();
      expect(server.connectionCount).toBe(connectionsBefore);
      expect(server.sandbox.operations).toEqual([]);
      expect(await server.sandbox.snapshot()).toEqual(remoteBefore);
      expect(await fs.promises.readFile(path.join(localPath, 'local-only.txt'))).toEqual(
        localBefore
      );
    });

    test('confirmed bulk upload performs exactly one overwrite and preserves unrelated remote content', async () => {
      const localPath = path.join(localRoot, 'bulk-confirm');
      await fs.promises.mkdir(localPath);
      await fs.promises.writeFile(path.join(localPath, 'overwrite.txt'), 'confirmed local bytes');
      await server.sandbox.mkdir('/bulk-confirm');
      await server.sandbox.seed('/bulk-confirm/overwrite.txt', 'old');
      await server.sandbox.seed('/bulk-confirm/remote-only.txt', 'must remain');
      const context = bulkSyncContext(localPath, '/bulk-confirm');
      server.sandbox.clearOperations();
      vscode.window.showWarningMessage.mockResolvedValueOnce('Sync Local → Remote');

      await sync2Remote(context);

      expect(context.fileService.getRemoteFileSystem).toHaveBeenCalledTimes(1);
      expect(await server.sandbox.read('/bulk-confirm/overwrite.txt')).toEqual(
        Buffer.from('confirmed local bytes')
      );
      expect(await server.sandbox.read('/bulk-confirm/remote-only.txt')).toEqual(
        Buffer.from('must remain')
      );
      const uploadStartOperation = protocol === 'ftp' ? 'STOR' : 'OPEN_WRITE';
      expect(
        server.sandbox.operations.filter(
          event => event.operation === uploadStartOperation
        )
      ).toHaveLength(1);
    });

    test('records a baseline and blocks a changed remote with conflict metadata', async () => {
      const remotePath = '/conflict.txt';
      const initial = Buffer.from('remote baseline');
      const changed = Buffer.from('changed out of band');
      await server.sandbox.seed(remotePath, initial, new Date('2026-09-23T12:00:00Z'));
      const localPath = path.join(localRoot, 'conflict.txt');
      const config = serviceConfig();
      const fileService = new FileService(localRoot, localRoot, config);
      const lifecycle = createConflictLifecycle({ fileService, config });

      await runTransfer({
        srcFs: remoteFs,
        targetFs: localFs,
        src: remotePath,
        target: localPath,
        direction: TransferDirection.REMOTE_TO_LOCAL,
        lifecycle,
      });

      await server.sandbox.seed(remotePath, changed, new Date('2026-09-23T12:00:05Z'));
      await fs.promises.writeFile(localPath, 'local edit');
      await fs.promises.utimes(
        localPath,
        new Date('2026-09-23T12:00:10Z'),
        new Date('2026-09-23T12:00:10Z')
      );
      waitForConflictDecision.mockResolvedValueOnce('cancel');

      await expect(runTransfer({
        srcFs: localFs,
        targetFs: remoteFs,
        src: localPath,
        target: remotePath,
        direction: TransferDirection.LOCAL_TO_REMOTE,
        lifecycle: createConflictLifecycle({ fileService, config }),
      })).rejects.toBeInstanceOf(UploadConflictAbortError);

      expect(captureConflict).toHaveBeenCalledWith(
        localRoot,
        expect.any(String),
        expect.objectContaining({ targetFsPath: remotePath }),
        'remote-changed',
        expect.objectContaining({ size: changed.length, mtime: expect.any(Number) }),
        expect.objectContaining({ size: initial.length, mtime: expect.any(Number) }),
        expect.objectContaining({ fileService, config })
      );
      expect(await server.sandbox.read(remotePath)).toEqual(changed);
    });

    test('reports deterministic authentication, path, and permission failures', async () => {
      expect(() => server.sandbox.resolve('/../outside.txt')).toThrow('traversal');
      const wrong = protocol === 'ftp' ? new FTPFileSystem(upath, {
        clientOption: connectOption(server.port, { password: 'wrong' }),
      }) : new SFTPFileSystem(upath, {
        clientOption: connectOption(server.port, { password: 'wrong' }),
      });
      await expect(wrong.connect(connectOption(server.port, { password: 'wrong' }), {
        requestSecret: async () => 'wrong',
        verifyHostKey: async () => true,
      })).rejects.toThrow();
      wrong.end();

      await expect(remoteFs.list('/missing')).rejects.toThrow();

      await server.sandbox.mkdir('/denied');
      await server.sandbox.seed('/denied/remote.txt', 'protected');
      server.sandbox.deny('/denied');
      await expect(remoteFs.list('/denied')).rejects.toThrow(/permission|denied|550/i);
      const protectedLocal = path.join(localRoot, 'protected-local.txt');
      await fs.promises.writeFile(protectedLocal, 'keep local bytes');
      await expect(runTransfer({
        srcFs: remoteFs,
        targetFs: localFs,
        src: '/denied/remote.txt',
        target: protectedLocal,
        direction: TransferDirection.REMOTE_TO_LOCAL,
      })).rejects.toThrow();
      expect(await fs.promises.readFile(protectedLocal, 'utf8')).toBe('keep local bytes');

      const deniedUpload = path.join(localRoot, 'denied-upload.txt');
      await fs.promises.writeFile(deniedUpload, 'do not write remotely');
      await expect(runTransfer({
        srcFs: localFs,
        targetFs: remoteFs,
        src: deniedUpload,
        target: '/denied/new.txt',
        direction: TransferDirection.LOCAL_TO_REMOTE,
      })).rejects.toThrow();
      server.sandbox.allow('/denied');
      expect(await server.sandbox.exists('/denied/new.txt')).toBe(false);
      expect(await server.sandbox.read('/sample.txt')).toEqual(Buffer.from('initial fixture data'));
    });

    test('probes read-only success and categorized failures without cached sessions or remote mutation', async () => {
      const hostKeyStore = protocol === 'sftp'
        ? require('../../src/core/remote-client/hostKeyStore')
        : undefined;
      await server.sandbox.mkdir('/probe');
      await server.sandbox.seed('/probe/readme.txt', 'probe remains unchanged');
      await server.sandbox.mkdir('/probe-denied');
      const before = await server.sandbox.snapshot();
      const cachedCount = getAllRemoteFs().length;
      server.sandbox.clearOperations();
      if (hostKeyStore) hostKeyStore.checkHostKey.mockClear();

      const success = await probeConnection(
        connectOption(server.port),
        '/probe',
        `${protocol} fixture`
      );
      expect(success).toMatchObject({
        ok: true,
        protocol,
        remotePath: '/probe',
      });
      expect(success.message).toContain('No remote data was changed');
      if (hostKeyStore) expect(hostKeyStore.checkHostKey).toHaveBeenCalledTimes(1);
      expect(getAllRemoteFs()).toHaveLength(cachedCount);
      await waitForConnectionsToClose();

      const wrongAuth = await probeConnection(
        connectOption(server.port, { password: 'wrong' }),
        '/probe',
        `${protocol} fixture`
      );
      expect(wrongAuth).toMatchObject({ ok: false, category: 'Authentication' });

      const missing = await probeConnection(
        connectOption(server.port),
        '/missing',
        `${protocol} fixture`
      );
      expect(missing).toMatchObject({ ok: false, category: 'Remote path' });

      if (protocol === 'ftp') {
        server.sandbox.deny('/');
        const deniedDuringStat = await probeConnection(
          connectOption(server.port),
          '/probe',
          `${protocol} fixture`
        );
        expect(deniedDuringStat).toMatchObject({ ok: false, category: 'Permission' });
        server.sandbox.allow('/');
      }

      server.sandbox.deny('/probe-denied');
      const denied = await probeConnection(
        connectOption(server.port),
        '/probe-denied',
        `${protocol} fixture`
      );
      expect(denied).toMatchObject({ ok: false, category: 'Permission' });
      server.sandbox.allow('/probe-denied');

      const refused = await probeConnection(
        connectOption(await unusedLoopbackPort()),
        '/probe',
        `${protocol} fixture`
      );
      expect(refused).toMatchObject({ ok: false, category: 'Network' });

      server.sandbox.disconnect('list', 'once');
      const dropped = await probeConnection(
        connectOption(server.port),
        '/probe',
        `${protocol} fixture`
      );
      expect(dropped).toMatchObject({ ok: false, category: 'Network' });

      const mutatingOperations = new Set([
        'STOR', 'MFMT', 'MKD', 'DELE', 'RMD', 'RNFR', 'RNTO', 'SITE',
        'OPEN_WRITE', 'WRITE', 'FSETSTAT', 'SETSTAT', 'MKDIR', 'REMOVE',
        'RMDIR', 'RENAME', 'EXTENDED:posix-rename@openssh.com',
      ]);
      expect(server.sandbox.operations.filter(
        event => mutatingOperations.has(event.operation)
      )).toEqual([]);
      const after = await server.sandbox.snapshot();
      expect(after).toEqual(before);
      await waitForConnectionsToClose();
      expect(server.activeConnections).toBe(1);
      expect(getAllRemoteFs()).toHaveLength(cachedCount);
    });

    test('reconnects a safe download once, fails persistently, and observes disconnect', async () => {
      remoteFs.end();
      remoteFs = undefined;
      await server.sandbox.seed('/retry.txt', 'retry succeeds');
      const retryPath = path.join(localRoot, 'retry.txt');
      await fs.promises.writeFile(retryPath, 'existing local bytes');
      server.sandbox.disconnect('download', 'once');

      await withRetry(async () => {
        const cached = await createRemoteIfNoneExist(option);
        await runTransfer({
          srcFs: cached,
          targetFs: localFs,
          src: '/retry.txt',
          target: retryPath,
          direction: TransferDirection.REMOTE_TO_LOCAL,
        });
      }, {
        maxAttempts: 2,
        shouldRetry: isConnectionError,
        onRetry: () => removeRemoteFs(option),
      });
      expect(await fs.promises.readFile(retryPath, 'utf8')).toBe('retry succeeds');
      expect((await fs.promises.readdir(localRoot)).some(
        name => name.startsWith('retry.txt.sftp-sync-')
      )).toBe(false);
      expect(server.sandbox.connectionCount).toBeGreaterThanOrEqual(3);

      server.sandbox.disconnect('download', 'persistent');
      removeRemoteFs(option);
      const persistentPath = path.join(localRoot, 'persistent.txt');
      await fs.promises.writeFile(persistentPath, 'preserve existing local bytes');
      await expect(withRetry(async () => {
        const cached = await createRemoteIfNoneExist(option);
        await runTransfer({
          srcFs: cached,
          targetFs: localFs,
          src: '/retry.txt',
          target: persistentPath,
          direction: TransferDirection.REMOTE_TO_LOCAL,
        });
      }, {
        maxAttempts: 2,
        shouldRetry: isConnectionError,
        onRetry: () => removeRemoteFs(option),
      })).rejects.toThrow();
      expect(await fs.promises.readFile(persistentPath, 'utf8')).toBe(
        'preserve existing local bytes'
      );
      expect((await fs.promises.readdir(localRoot)).some(
        name => name.startsWith('persistent.txt.sftp-sync-')
      )).toBe(false);

      removeRemoteFs(option);
      const previousConnection = await createRemoteIfNoneExist(option);
      const before = server.sandbox.connectionCount;
      await server.disconnectClients();
      // Server-side close is not proof that the client has observed EOF/close.
      const deadline = Date.now() + 2000;
      while (!previousConnection.getClient().isClosed() && Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      expect(previousConnection.getClient().isClosed()).toBe(true);
      const next = await createRemoteIfNoneExist(option);
      expect((await next.list('/')).map(entry => entry.name)).toContain('retry.txt');
      expect(server.sandbox.connectionCount).toBe(before + 1);
    });

    test('does not replay an interrupted upload through handler retry policy', async () => {
      remoteFs.end();
      remoteFs = undefined;
      removeRemoteFs(option);
      const localPath = path.join(localRoot, 'single-attempt.txt');
      const uploadBytes = Buffer.alloc(128 * 1024, 'x');
      await fs.promises.writeFile(localPath, uploadBytes);
      server.sandbox.disconnect('upload', 'once');
      const before = server.sandbox.connectionCount;
      const clearRemoteFileSystem = jest.fn(() => removeRemoteFs(option));
      const retryContext = {
        config: serviceConfig({ ftpReconnectAttempts: 2 }),
        fileService: { clearRemoteFileSystem },
      };

      await expect(withRetry(async () => {
        const cached = await createRemoteIfNoneExist(option);
        await runTransfer({
          srcFs: localFs,
          targetFs: cached,
          src: localPath,
          target: '/single-attempt.txt',
          direction: TransferDirection.LOCAL_TO_REMOTE,
        });
      }, createTransferRetryOptions(
        retryContext,
        TransferDirection.LOCAL_TO_REMOTE
      ))).rejects.toThrow();

      expect(clearRemoteFileSystem).not.toHaveBeenCalled();
      expect(server.sandbox.connectionCount).toBe(before + 1);
      expect(await server.sandbox.read('/single-attempt.txt')).toEqual(
        uploadBytes.subarray(0, 4)
      );
    });

    if (startUnknownTimestampServer) {
      test('uses timestamp-unavailable when FTP MDTM is disabled', async () => {
        remoteFs.end();
        await server.close();
        server = await startUnknownTimestampServer();
        option = connectOption(server.port);
        remoteFs = await createFs();
        const entry = (await remoteFs.list('/')).find(item => item.name === 'sample.txt');
        expect(entry.mtime).toBe(0);
        expect((await remoteFs.ensureAccurateMtime(entry)).mtime).toBe(0);

        const original = await server.sandbox.read('/sample.txt');
        const localPath = path.join(localRoot, 'unknown-timestamp.txt');
        await fs.promises.writeFile(localPath, 'local edit must not overwrite');
        const config = serviceConfig();
        const fileService = new FileService(localRoot, localRoot, config);
        waitForConflictDecision.mockResolvedValueOnce('cancel');

        await expect(runTransfer({
          srcFs: localFs,
          targetFs: remoteFs,
          src: localPath,
          target: '/sample.txt',
          direction: TransferDirection.LOCAL_TO_REMOTE,
          lifecycle: createConflictLifecycle({ fileService, config }),
        })).rejects.toBeInstanceOf(UploadConflictAbortError);

        expect(captureConflict).toHaveBeenCalledWith(
          localRoot,
          expect.any(String),
          expect.objectContaining({ targetFsPath: '/sample.txt' }),
          'timestamp-unavailable',
          expect.objectContaining({ size: original.length, mtime: 0 }),
          undefined,
          expect.objectContaining({ fileService, config })
        );
        expect(await server.sandbox.read('/sample.txt')).toEqual(original);
      });
    } else {
      test('returns an exact positive SFTP timestamp', async () => {
        await server.sandbox.seed('/timestamp.txt', 'time', new Date('2026-09-23T12:34:56Z'));
        const stat = await remoteFs.lstat('/timestamp.txt');
        expect(stat.mtime).toBe(Date.parse('2026-09-23T12:34:56Z'));
      });
    }
  });
};
