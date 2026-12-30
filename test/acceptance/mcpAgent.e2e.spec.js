const fs = require('fs');
const os = require('os');
const path = require('path');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');

const quickPicks = [];
let uploadService;
jest.mock('vscode', () => ({
  Uri: class Uri {
    static file(fsPath) { return Object.assign(new this(), { fsPath, scheme: 'file' }); }
    static parse(text) {
      const url = new URL(text);
      return Object.assign(new this(), { scheme: url.protocol.slice(0, -1), query: decodeURIComponent(url.search.slice(1)), authority: url.host });
    }
    toString() { return this.fsPath || this.authority; }
  },
  commands: { executeCommand: jest.fn(async () => undefined) },
  CancellationTokenSource: class { cancel(){} dispose(){} },
  workspace: { isTrusted:true, getConfiguration:()=>({get:key=>key==='enabled'}),textDocuments: [], getWorkspaceFolder: () => ({ uri: { fsPath: uploadService.workspace } }) },
  window: {
    showErrorMessage: jest.fn(async () => undefined),
    createOutputChannel: jest.fn(() => ({
      append: jest.fn(),
      appendLine: jest.fn(),
      clear: jest.fn(),
      dispose: jest.fn(),
      hide: jest.fn(),
      show: jest.fn(),
    })),
    withProgress: jest.fn((_options, task) =>
      task({ report: jest.fn() }, { isCancellationRequested: false })
    ),
    createQuickPick: jest.fn(() => {
      let hideHandler = () => undefined;
      const quickPick = {
        items: [],
        selectedItems: [],
        manualClicks: 0,
        show: jest.fn(),
        hide: jest.fn(() => hideHandler()),
        dispose: jest.fn(),
        onDidAccept: jest.fn(() => ({ dispose: jest.fn() })),
        onDidHide: jest.fn(handler => {
          hideHandler = handler;
          return { dispose: jest.fn() };
        }),
      };
      quickPicks.push(quickPick);
      return quickPick;
    }),
  },
}));

jest.mock('../../src/logger', () => ({
  __esModule: true,
  default: {
    trace: jest.fn(),
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
jest.mock('../../src/app', () => ({
  __esModule: true,
  default: {
    fsCache: new Map(),
    state: {},
    sftpBarItem: {
      showMsg: jest.fn(),
      reset: jest.fn(),
      startSpinner: jest.fn(),
      stopSpinner: jest.fn(),
      updateStatus: jest.fn(),
    },
  },
}));
jest.mock('../../src/host', () => ({
  promptForPassword: jest.fn(),
  showConfirmMessage: jest.fn(async () => false),
  showWarningMessage: jest.fn(),
  getOpenTextDocuments: jest.fn(() => []),
  getUserSetting: jest.fn(() => ({ get: jest.fn(() => false), update: jest.fn() })),
}));
jest.mock('../../src/modules/secrets', () => ({
  ...jest.requireActual('../../src/modules/secrets'),
  storeCredential: jest.fn(),
  getCredential: jest.fn(async () => undefined),
}));
jest.mock('../../src/core/remote-client/hostKeyStore', () => ({
  checkHostKey: jest.fn(async () => true),
}));
jest.mock('../../src/modules/connectionHealth', () => ({
  setConnectionState: jest.fn(),
  removeConnection: jest.fn(),
}));
jest.mock('../../src/fileHandlers/diff', () => ({
  diff: jest.fn(async () => undefined),
}));
jest.mock('../../src/modules/serviceManager', () => ({ getFileService: jest.fn(() => uploadService) }));
jest.mock('../../src/fileHandlers/shared', () => ({
  refreshRemoteExplorer: jest.fn(), refreshRemoteParent: jest.fn(), purgeRemoteExplorerCache: jest.fn(),
}));
jest.mock('../../src/modules/remoteBackups', () => ({ remoteBackupsProvider: { refresh: jest.fn() } }));

const startFTPServer = require('../fixtures/ftpServer');
const startSFTPServer = require('../fixtures/sftpServer');
const upath = require('../../src/core/upath').default;
const localFs = require('../../src/core/localFs').default;
const FileService = require('../../src/core/fileService').default;
const { FTPFileSystem, SFTPFileSystem } = require('../../src/core/fs');
const { TransferDirection } = require('../../src/core/transferTask');
const { transfer } = require('../../src/fileHandlers/transfer/transfer');
const {
  createConflictLifecycle,
  UploadConflictAbortError,
} = require('../../src/fileHandlers/transfer/conflictCheck');
const {
  disposeConflictBridge,
  initializeConflictBridge,
} = require('../../src/fileHandlers/transfer/conflictBridge');
const {
  initRemoteBaselineStore,
} = require('../../src/fileHandlers/transfer/remoteBaseline');
const {
  MCP_CONFIG_ENV,
} = require('../../src/mcp/conflictContract');
const { serve } = require('../fixtures/mcpHost');
const { runMcpUpload } = require('../../src/mcp/uploadRunner');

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

async function runTransfer({ srcFs, targetFs, src, target, direction, lifecycle }) {
  const tasks = [];
  await transfer(
    {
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
    },
    task => tasks.push(task)
  );
  for (const task of tasks) {
    await task.run();
  }
}

function structured(result) {
  if (!result.structuredContent) {
    throw new Error(`Expected structured MCP result: ${JSON.stringify(result)}`);
  }
  return result.structuredContent;
}

async function waitForConflict(client, expectedPath) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const result = structured(
      await client.callTool({ name: 'conflicts_list', arguments: {} })
    );
    if (!result.ok || !Array.isArray(result.conflicts)) {
      throw new Error(
        `conflicts_list failed while waiting for ${expectedPath}: ${JSON.stringify(
          result.error || result
        )}`
      );
    }
    const conflict = result.conflicts.find(item => item.path === expectedPath);
    if (conflict && (conflict.status === 'pending' || conflict.status === 'reviewing')) {
      return conflict;
    }
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for conflict ${expectedPath}`);
}

function serviceConfig(protocol, port) {
  return {
    protocol,
    host: '127.0.0.1',
    port,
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
  };
}

for (const protocol of ['ftp', 'sftp']) {
  test(`${protocol.toUpperCase()} scripted MCP agent handles stale, cancel, and upload failure without a click`, async () => {
    quickPicks.length = 0;
    const localRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), `sftp-sync-mcp-${protocol}-`)
    );
    const globalStorageRoot = path.join(localRoot, 'global');
    const server =
      protocol === 'ftp' ? await startFTPServer() : await startSFTPServer();
    const config = serviceConfig(protocol, server.port);
    const option = {
      protocol,
      host: '127.0.0.1',
      port: server.port,
      username: 'test',
      password: 'test',
      connectTimeout: 1000,
      keepalive: 0,
      remoteTimeOffsetInHours: 0,
      workspace: localRoot,
      debug: () => undefined,
    };
    const Constructor = protocol === 'ftp' ? FTPFileSystem : SFTPFileSystem;
    const remoteFs = new Constructor(upath, {
      clientOption: option,
      remoteTimeOffsetInHours: 0,
    });
    let transport;
    let client;
    let uploadBridge;
    const uploads = [];
    try {
      await remoteFs.connect(option, {
        requestSecret: async () => 'test',
        verifyHostKey: async () => true,
      });
      initRemoteBaselineStore(memoryMemento());
      await initializeConflictBridge([localRoot], '0.1.0-test', {
        globalStorageRoot,
        notifications: false,
      });
      const fileService = new FileService(localRoot, localRoot, config);
      uploadService = fileService;
      fileService.getRemoteFileSystem = async () => remoteFs;
      uploadBridge = await serve({service:fileService,storage:globalStorageRoot,handlers:{upload:runMcpUpload}});
      const mcpConfiguration = uploadBridge.ipc.builtin;
      transport = new StdioClientTransport({
        command: process.execPath,
        args: [process.env.SFTP_TEST_SERVER || path.join(__dirname, '..', '..', 'dist', 'mcp-server.js')],
        env: {
          ...process.env,
          [MCP_CONFIG_ENV]: JSON.stringify(mcpConfiguration),
        },
        stderr: 'pipe',
      });
      client = new Client({ name: 'scripted-fake-agent', version: '1.0.0' });
      await client.connect(transport);

      const workspace = uploadBridge.bucket;
      const explicitPath = path.join(localRoot, 'explicit.txt');
      await fs.promises.writeFile(explicitPath, 'explicit MCP upload without watcher');
      const host = require('../../src/host');
      host.getOpenTextDocuments.mockReturnValueOnce([{ uri: require('vscode').Uri.file(explicitPath), isDirty: true }]);
      const dirty = structured(await client.callTool({ name: 'upload_files', arguments: { workspace, paths: ['explicit.txt'] } }));
      expect(dirty).toMatchObject({ terminal: true, uploaded: 0, files: [{ status: 'failed', message: expect.stringContaining('dirty editor buffer') }] });
      const explicit = structured(await client.callTool({ name: 'upload_files', arguments: { workspace, paths: ['explicit.txt'] } }));
      expect(explicit).toMatchObject({ ok: true, terminal: true, uploaded: 1, files: [] });
      expect((await server.sandbox.read('/explicit.txt')).toString()).toBe('explicit MCP upload without watcher');
      expect(fileService.getConfig().watcher.autoUpload).toBe(false);
      expect(fileService.getConfig().uploadOnSave).toBe(false);

      await fs.promises.mkdir(path.join(localRoot, '.vscode'), { recursive: true });
      await fs.promises.writeFile(path.join(localRoot, '.vscode', 'sftp.json'), 'private-config');
      const excluded = structured(await client.callTool({ name: 'upload_files', arguments: { workspace, paths: ['.vscode/sftp.json'] } }));
      expect(excluded).toMatchObject({ terminal: true, uploaded: 0, files: [{ status: 'skipped' }] });
      await expect(server.sandbox.read('/.vscode/sftp.json')).rejects.toThrow();
      let sequence = 0;
      async function beginConflict(label, throughMcp = false) {
        sequence += 1;
        const remotePath = `/${label}.txt`;
        const localPath = path.join(localRoot, `${label}.txt`);
        const initial = Buffer.from(`${label} remote baseline\n`);
        const changed = Buffer.from(`${label} remote changed\n`);
        await server.sandbox.seed(
          remotePath,
          initial,
          new Date(Date.UTC(2026,8,23,12,0,sequence*10))
        );
        await runTransfer({
          srcFs: remoteFs,
          targetFs: localFs,
          src: remotePath,
          target: localPath,
          direction: TransferDirection.REMOTE_TO_LOCAL,
          lifecycle: createConflictLifecycle({ fileService, config: fileService.getConfig() }),
        });
        await server.sandbox.seed(
          remotePath,
          changed,
          new Date(Date.UTC(2026,8,23,12,1,sequence*10))
        );
        await fs.promises.writeFile(localPath, `${label} local edit\n`);
        await fs.promises.utimes(
          localPath,
          new Date('2026-09-23T12:02:00Z'),
          new Date('2026-09-23T12:02:00Z')
        );
        const upload = throughMcp ? client.callTool({ name: 'upload_files', arguments: { workspace, paths: [`${label}.txt`] } }).then(structured) : runTransfer({
          srcFs: localFs,
          targetFs: remoteFs,
          src: localPath,
          target: remotePath,
          direction: TransferDirection.LOCAL_TO_REMOTE,
          lifecycle: createConflictLifecycle({ fileService, config: fileService.getConfig() }),
        });
        uploads.push(upload.then(() => undefined, () => undefined));
        const result = throughMcp ? await upload : undefined;
        if (throughMcp) expect(result).toMatchObject({ terminal: false, uploaded: 0, files: [{ status: 'conflict' }] });
        const conflict = await waitForConflict(client, `${label}.txt`);
        return { remotePath, localPath, changed, upload, conflict, result };
      }

      const explicitConflict = await beginConflict('explicit-conflict', true);
      expect((await server.sandbox.read(explicitConflict.remotePath)).toString()).toBe(explicitConflict.changed.toString());
      const prepared = structured(await client.callTool({ name: 'conflicts_submit_local', arguments: {
        workspace, conflictId: explicitConflict.conflict.conflictId, expectedRevision: explicitConflict.conflict.revision,
        expectedLocalSha256: explicitConflict.conflict.local.sha256, content: 'explicit merged local and remote',
      } }));
      expect(prepared.ok).toBe(true);
      const explicitResolved = structured(await client.callTool({ name: 'conflicts_resolve', arguments: {
        workspace, conflictId: explicitConflict.conflict.conflictId, expectedRevision: prepared.revision, action: 'upload',
      } }));
      expect(explicitResolved.ok).toBe(true);
      const finished = structured(await client.callTool({ name: 'uploads_wait', arguments: { workspace, operationId: explicitConflict.result.operationId } }));
      expect(finished).toMatchObject({ terminal: true, uploaded: 1, files: [] });
      expect((await server.sandbox.read(explicitConflict.remotePath)).toString()).toBe('explicit merged local and remote');

      // Controlled compatibility grant. Use only 0.10 fields for diff,
      // acknowledgement of a manually saved candidate, resolution and wait.
      const manual=await beginConflict('acknowledged',true);
      const ref={workspace,conflictId:manual.conflict.conflictId};
      const oldCall=async(name,args={})=>structured(await client.callTool({name,arguments:{...ref,...args}}));
      const diff=await oldCall('conflicts_diff');
      expect(diff.diff).toContain('-acknowledged remote changed');
      expect(diff.diff).toContain('+acknowledged local edit');
      const merged=Buffer.from('\ufeffПервая\r\nacknowledged remote changed\nПоследняя');
      await fs.promises.writeFile(manual.localPath,merged);
      const saved=await oldCall('conflicts_read',{side:'local'});
      const accepted=await oldCall('conflicts_acknowledge_local',{
        expectedRevision:saved.revision,expectedLocalSha256:saved.sha256});
      expect(accepted.accepted).toBe(true);
      const finish=await oldCall('conflicts_resolve',{action:'upload',expectedRevision:accepted.revision});
      expect(finish.accepted).toBe(true);
      const completed=await oldCall('conflicts_wait',{expectedRevision:finish.revision,timeoutSeconds:10});
      expect(completed).toMatchObject({terminal:true,status:'uploaded'});
      expect(await server.sandbox.read(manual.remotePath)).toEqual(merged);
      const happy = await beginConflict('happy');
      const context = structured(
        await client.callTool({
          name: 'conflicts_get',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
          },
        })
      );
      expect(context).toMatchObject({ status: 'pending', revision: 1 });
      const localRead = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            side: 'local',
          },
        })
      );
      const remoteRead = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            side: 'remote',
          },
        })
      );
      expect(remoteRead.content).toBe(happy.changed.toString());
      const firstMerged = 'happy merged before remote raced\n';
      const submitted = structured(
        await client.callTool({
          name: 'conflicts_submit_local',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            expectedRevision: context.revision,
            expectedLocalSha256: localRead.sha256,
            content: firstMerged,
          },
        })
      );
      expect(submitted).toMatchObject({ ok: true, accepted: true, revision: 2 });
      expect(await server.sandbox.read(happy.remotePath)).toEqual(happy.changed);

      const racedRemote = Buffer.from('happy remote changed again\n');
      await server.sandbox.seed(
        happy.remotePath,
        racedRemote,
        new Date('2026-09-23T12:03:00Z')
      );
      const staleResolve = await client.callTool({
        name: 'conflicts_resolve',
        arguments: {
          conflictId: happy.conflict.conflictId,
          workspace: happy.conflict.workspace,
          expectedRevision: submitted.revision,
          action: 'upload',
        },
      });
      expect(staleResolve.isError).toBe(true);
      expect(structured(staleResolve).error).toMatchObject({
        code: 'stale',
        revision: 3,
        stale: true,
      });
      const refreshedLocal = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            side: 'local',
          },
        })
      );
      const refreshedRemote = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            side: 'remote',
          },
        })
      );
      expect(refreshedRemote.content).toBe(racedRemote.toString());
      const finalMerged = Buffer.from('happy final exact merged bytes\n');
      const resubmitted = structured(
        await client.callTool({
          name: 'conflicts_submit_local',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            expectedRevision: 3,
            expectedLocalSha256: refreshedLocal.sha256,
            content: finalMerged.toString(),
          },
        })
      );
      const resolved = structured(
        await client.callTool({
          name: 'conflicts_resolve',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            expectedRevision: resubmitted.revision,
            action: 'upload',
          },
        })
      );
      expect(resolved.accepted).toBe(true);
      await happy.upload;
      const uploaded = structured(
        await client.callTool({
          name: 'conflicts_wait',
          arguments: {
            conflictId: happy.conflict.conflictId,
            workspace: happy.conflict.workspace,
            expectedRevision: resubmitted.revision,
            timeoutSeconds: 5,
          },
        })
      );
      expect(uploaded).toMatchObject({ terminal: true, status: 'uploaded' });
      expect(await server.sandbox.read(happy.remotePath)).toEqual(finalMerged);

      const deleted = await beginConflict('deleted');
      const deletedLocal = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: deleted.conflict.conflictId,
            workspace: deleted.conflict.workspace,
            side: 'local',
          },
        })
      );
      const deletedSubmit = structured(
        await client.callTool({
          name: 'conflicts_submit_local',
          arguments: {
            conflictId: deleted.conflict.conflictId,
            workspace: deleted.conflict.workspace,
            expectedRevision: 1,
            expectedLocalSha256: deletedLocal.sha256,
            content: 'must not recreate deleted remote\n',
          },
        })
      );
      await fs.promises.unlink(server.sandbox.assertAllowed(deleted.remotePath));
      const deletedResolve = await client.callTool({
        name: 'conflicts_resolve',
        arguments: {
          conflictId: deleted.conflict.conflictId,
          workspace: deleted.conflict.workspace,
          expectedRevision: deletedSubmit.revision,
          action: 'upload',
        },
      });
      expect(deletedResolve.isError).toBe(true);
      expect(structured(deletedResolve).error).toMatchObject({
        code: 'stale',
        revision: 3,
        stale: true,
      });
      expect(await server.sandbox.exists(deleted.remotePath)).toBe(false);
      const deletedContext = structured(
        await client.callTool({
          name: 'conflicts_get',
          arguments: {
            conflictId: deleted.conflict.conflictId,
            workspace: deleted.conflict.workspace,
          },
        })
      );
      expect(deletedContext).toMatchObject({
        revision: 3,
        staleReason: 'remote-missing',
        candidate: null,
      });
      const deletedCancel = structured(
        await client.callTool({
          name: 'conflicts_resolve',
          arguments: {
            conflictId: deleted.conflict.conflictId,
            workspace: deleted.conflict.workspace,
            expectedRevision: 3,
            action: 'cancel',
          },
        })
      );
      expect(deletedCancel.accepted).toBe(true);
      await expect(deleted.upload).rejects.toBeInstanceOf(UploadConflictAbortError);
      expect(await server.sandbox.exists(deleted.remotePath)).toBe(false);

      const cancelled = await beginConflict('cancelled');
      const cancel = structured(
        await client.callTool({
          name: 'conflicts_resolve',
          arguments: {
            conflictId: cancelled.conflict.conflictId,
            workspace: cancelled.conflict.workspace,
            expectedRevision: 1,
            action: 'cancel',
          },
        })
      );
      expect(cancel.accepted).toBe(true);
      await expect(cancelled.upload).rejects.toBeInstanceOf(UploadConflictAbortError);
      expect(await server.sandbox.read(cancelled.remotePath)).toEqual(cancelled.changed);

      const failed = await beginConflict('failed');
      const failedLocal = structured(
        await client.callTool({
          name: 'conflicts_read',
          arguments: {
            conflictId: failed.conflict.conflictId,
            workspace: failed.conflict.workspace,
            side: 'local',
          },
        })
      );
      const failedSubmit = structured(
        await client.callTool({
          name: 'conflicts_submit_local',
          arguments: {
            conflictId: failed.conflict.conflictId,
            workspace: failed.conflict.workspace,
            expectedRevision: 1,
            expectedLocalSha256: failedLocal.sha256,
            content: 'upload must fail\n',
          },
        })
      );
      const originalPut = remoteFs.put.bind(remoteFs);
      remoteFs.put = jest.fn(async () => {
        throw new Error('induced upload failure');
      });
      await client.callTool({
        name: 'conflicts_resolve',
        arguments: {
          conflictId: failed.conflict.conflictId,
          workspace: failed.conflict.workspace,
          expectedRevision: failedSubmit.revision,
          action: 'upload',
        },
      });
      await expect(failed.upload).rejects.toThrow();
      remoteFs.put = originalPut;
      const failure = structured(
        await client.callTool({
          name: 'conflicts_wait',
          arguments: {
            conflictId: failed.conflict.conflictId,
            workspace: failed.conflict.workspace,
            expectedRevision: failedSubmit.revision,
            timeoutSeconds: 5,
          },
        })
      );
      expect(failure).toMatchObject({ terminal: true, status: 'failed' });
      expect(failure.result.error).toBeTruthy();
      expect(quickPicks.every(item => item.manualClicks === 0)).toBe(true);
    } finally {
      await uploadBridge?.dispose();
      uploadService = undefined;
      await disposeConflictBridge();
      await Promise.all(uploads);
      if (client) {
        await client.close().catch(() => {});
      } else if (transport) {
        await transport.close().catch(() => {});
      }
      remoteFs.end();
      await server.close();
      await fs.promises.rm(localRoot, { recursive: true, force: true });
    }
  }, 45_000);
}

// Real SDK stdio, FileService connection cache, filesystem and socket protocols.
// The editor, host trust prompt and secret storage are stubbed in this suite.
const { runMcpFiles } = require('../../src/mcp/fileRunner');
const { activityStore } = require('../../src/modules/activity');
const { recordRemoteBaseline, getRemoteBaseline, wasRemoteRemoved } = require('../../src/fileHandlers/transfer/remoteBaseline');
const { createHash } = require('crypto');

async function fileSession(protocol, options, run, ftpOptions = {}) {
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-files-'));
  const root = path.join(temp, 'project');
  const second = path.join(temp, 'second');
  await Promise.all([root, second].map(dir => fs.promises.mkdir(dir)));
  const secure = protocol === 'ftps' ? true : protocol === 'implicit' ? 'implicit' : false;
  const server = protocol === 'sftp' ? await startSFTPServer() : await startFTPServer({ secure, ...ftpOptions });
  const sandbox = server.sandbox;
  const config = {
    ...serviceConfig(protocol === 'sftp' ? protocol : 'ftp', server.port),
    connectTimeout: 2500, remotePath: '/site', secure,
    secureOptions: { ca: fs.readFileSync(require.resolve('../fixtures/ftp-test-cert.pem'), 'utf8') },
    ignore: ['ignored/**'], ...options,
  };
  const service = new FileService(root, root, config);
  const state = memoryMemento();
  const client = new Client({ name: 'file-test', version: '1' });
  let bridge;
  try {
    await sandbox.mkdir('/site');
    initRemoteBaselineStore(state);
    activityStore.reset();
    await initializeConflictBridge([root, second], '0.10.0', { globalStorageRoot: path.join(temp, 'global'), notifications: false });
    uploadService = service;
    bridge = await serve({ service, storage:path.join(temp,'global'),other:second,
      profile:options.profiles?.active ? 'active' : null,
      handlers:{upload:runMcpUpload,files:runMcpFiles} });
    const connection = bridge.ipc.builtin;
    const transport = new StdioClientTransport({
      command: process.execPath, args: [process.env.SFTP_TEST_SERVER || path.resolve(__dirname, '../../dist/mcp-server.js')],
      env: { ...process.env, [MCP_CONFIG_ENV]: JSON.stringify(connection) }, stderr: 'pipe',
    });
    await client.connect(transport);
    const workspaces = structured(await client.callTool({ name: 'conflicts_workspaces', arguments: {} })).workspaces;
    const workspace = workspaces.find(w => w.root === root).bucket;
    const call = (name, args) => client.callTool({ name, arguments: { workspace, ...args } }).then(structured);
    const seed = async (name, content = Buffer.from('file:' + name)) => {
      const remote = '/site/' + name;
      await sandbox.seed(remote, content);
      const stat = await sandbox.stat(remote);
      await recordRemoteBaseline(service.getConfig(), remote, {
        mtime: stat.mtimeMs, size: stat.size, sha256: createHash('sha256').update(content).digest('hex'),
      });
    };
    await run({ root, second, call, server, sandbox, seed, service, project:bridge.project, config, workspaces, client, transport, workspace, state, connection });
  } finally {
    await client.close();
    await bridge?.dispose();
    uploadService = undefined;
    await disposeConflictBridge();
    await server.close();
    await fs.promises.rm(temp, { force: true, recursive: true });
  }
}

test('T29 lost legacy response without requestId requires independent verification and never uploads twice',async()=>{
  const {loseFirstReply}=require('../fixtures/mcpResponseLoss');
  await fileSession('ftp',{conflictCheck:false},async({root,workspace,project,client,transport,sandbox})=>{
    const file='verified.txt';
    await fs.promises.writeFile(path.join(root,file),'one publication');
    // Let the real FTP transfer and the durable journal finish before the
    // client expires. This case must lose the delivery, not cancel the work.
    const lost=await loseFirstReply(transport,options=>client.callTool({
      name:'upload_files',arguments:{workspace,paths:[file]}},undefined,options),6000);
    expect(lost.terminal).toBe(true);
    await client.close();
    await project.journal.flush();
    const [entry]=project.journal.entries();
    expect(entry).toMatchObject({action:'upload_files',status:'completed',operationId:lost.operationId});
    expect(entry.requestId).toBeUndefined();
    expect(String(await sandbox.read('/site/'+file))).toBe('one publication');
    expect(sandbox.operations.filter(row=>row.operation==='STOR')).toHaveLength(1);
  });
},20000);

for (const protocol of ['ftp', 'sftp', 'ftps', 'implicit']) {
  test(protocol + ' T39 Local creation, replacement and parent-folder rights are independent', async () => {
    await fileSession(protocol,{conflictCheck:false},async({root,call,seed,project,sandbox})=>{
      const permissions=async (...actions)=>project.changePolicy({...project.policy,
        legacyFileGrant:undefined,aiAccess:'onConnect',files:[{path:'.',actions:['metadata',...actions]}]});
      const action=(tool,args)=>call(tool,{...args,requestId:require('node:crypto').randomUUID(),
        connectionId:project.connectionId,sessionId:project.sessionId});
      const upload=file=>action('upload_files',{paths:[file]});
      const old='existing.txt',fresh='add.txt',inside='nested/more/new.txt';
      await seed(old,Buffer.from('server'));
      await fs.promises.mkdir(path.join(root,'nested/more'),{recursive:true});
      for(const file of [old,fresh,inside])await fs.promises.writeFile(path.join(root,file),'client');
      await permissions('create');
      expect((await upload(old)).uploaded).toBe(0);
      expect(String(await sandbox.read('/site/'+old))).toBe('server');
      expect((await upload(fresh)).uploaded).toBe(1);
      expect((await upload(inside)).uploaded).toBe(0);
      expect(await sandbox.exists('/site/nested')).toBe(false);
      await permissions('write');
      expect((await upload(old)).uploaded).toBe(0);
      await permissions('read','write','move');
      expect((await upload(old)).uploaded).toBe(1);
      expect(String(await sandbox.read('/site/'+old))).toBe('client');
      expect((await upload(inside)).uploaded).toBe(0);
      const blocked=await action('move_files',{files:[{from:fresh,to:'elsewhere/file.txt'}]});
      expect(blocked.files[0].status).toBe('blocked');
      expect(await sandbox.exists('/site/elsewhere')).toBe(false);
      expect(await sandbox.exists('/site/'+fresh)).toBe(true);
      await permissions('create','createParents');
      expect((await upload(inside)).uploaded).toBe(1);
      expect(String(await sandbox.read('/site/'+inside))).toBe('client');
    });
  },25000);

  test(protocol + ' MCP file operations use native rename, verify outcomes and preserve edited local bytes', async () => {
    await fileSession(protocol, {}, async ({ root, call, sandbox, seed, service, state, connection }) => {
      const source = 'папка/Файл #1 + (2).css';
      const dest = 'assets/deep/css/new.css';
      await seed(source);
      await seed('second.txt');
      await sandbox.mkdir('/site/existing');
      const local = path.join(root, dest);
      await fs.promises.mkdir(path.dirname(local), { recursive: true });
      await fs.promises.writeFile(local, 'edited bytes');
      const files = [{ from: path.join(root, source), to: dest.replace(/\//g, '\\') },
        { from: 'second.txt', to: 'existing/second.txt' }];
      const original = await sandbox.snapshot();
      const saved = JSON.stringify(state.get());
      const preview = await call('move_files', { files, dryRun: true });
      expect(preview).toMatchObject({ ok: true, terminal: true, moved: 0, ready: 2,
        files: [{ status: 'ready', directoriesNeeded: ['assets', 'assets/deep', 'assets/deep/css'] },
          { status: 'ready', directoriesNeeded: [] }] });
      expect(await sandbox.snapshot()).toEqual(original);
      expect(JSON.stringify(state.get())).toBe(saved);
      expect(await call('files_wait', { operationId: preview.operationId })).toEqual(preview);
      expect(Object.keys(connection).sort()).toEqual(['instance','key','version']);
      expect((await fs.promises.readdir(path.join(root,'..','global'),{recursive:true}).catch(()=>[]))
        .filter(file=>/(requests|results|\.record)/.test(file))).toEqual([]);
      sandbox.clearOperations();
      expect(await call('move_files', { files })).toMatchObject({ ok: true, terminal: true, moved: 2,
        files: [{ status: 'moved', directoriesCreated: true }, { status: 'moved', directoriesCreated: false }] });
      expect(sandbox.operations.filter(o => ['RNTO', 'RENAME'].includes(o.operation))).toHaveLength(2);
      expect(sandbox.operations.some(o => ['STOR', 'OPEN_WRITE', 'REMOVE', 'DELE'].includes(o.operation))).toBe(false);
      expect((await sandbox.read('/site/' + dest)).toString()).toBe('file:' + source);
      expect(await fs.promises.readFile(local, 'utf8')).toBe('edited bytes');
      expect(await call('move_files', { files })).toMatchObject({ ok: true, alreadyMoved: 2 });
      expect(await wasRemoteRemoved(service.getConfig(), '/site/' + source)).toBe(true);
      expect(await call('upload_files', { paths: [dest] })).toMatchObject({ uploaded: 1, terminal: true });
      expect((await sandbox.read('/site/' + dest)).toString()).toBe('edited bytes');
      expect((await getRemoteBaseline(service.getConfig(), '/site/' + dest)).previousPaths).toContain('/site/' + source);
      expect(await call('move_files', { files: [files[0]] })).toMatchObject({ ok: false, files: [{ status: 'targetExists' }] });
      const rename = [{ from: dest, to: 'assets/deep/css/NEW.css' }];
      await fs.promises.rename(local, path.join(root, rename[0].to));
      expect(await call('rename_files', { files: rename, dryRun: true })).toMatchObject({ ready: 1, renamed: 0 });
      expect(await call('rename_files', { files: rename })).toMatchObject({ ok: true, renamed: 1 });
      expect(await call('rename_files', { files: rename })).toMatchObject({ alreadyMoved: 1 });
      await sandbox.seed('/site/assets/deep/css/NEW.css', 'other author');
      expect(await call('rename_files', { files: rename })).toMatchObject({ ok: false, files: [{ status: 'targetExists' }] });
      const named = [{ from: 'existing/second.txt', to: 'existing/renamed.txt' }];
      expect(await call('rename_files', { files: named })).toMatchObject({ renamed: 1 });
      const paths = [path.join(root, named[0].to), 'missing.txt'];
      expect(await call('delete_files', { paths, dryRun: true })).toMatchObject({ ok: true, ready: 1, notFound: 1, deleted: 0 });
      expect(await call('delete_files', { paths })).toMatchObject({ ok: true, deleted: 1, notFound: 1 });
      expect(await call('delete_files', { paths })).toMatchObject({ ok: true, deleted: 0, notFound: 2 });
      expect(await fs.promises.readFile(path.join(root, rename[0].to), 'utf8')).toBe('edited bytes');
    }, {exactSizeNames:true});
  }, 90000);
}

for (const protocol of ['ftp', 'sftp']) {
  test(protocol + ' rejects unsafe paths, concurrent changes, links, directories, collisions and permission errors', async () => {
    await fileSession(protocol, {}, async ({ root, second, call, sandbox, seed, workspaces, client, workspace, service }) => {
      await seed('a.txt', 'original');
      await seed('b.txt');
      await seed('folder/c.txt');
      await sandbox.seed('/site/a.txt', 'modified'); // same size and timestamp
      const original = await sandbox.snapshot();
      const names = ['a.txt', 'folder', 'ignored/name', '../outside', root, 'dir\\..\\b.txt', '*.txt', '[ab].txt',
        'test/{1,2}', 'test\r\nDELE /site/b.txt', '.vscode/sftp.json', 'nested/.git/config', '.ssh/id_rsa', 'secret.pem',
        '.kent-tmp/sftp-conflicts/state', path.join(second, 'other'), '.env', 'folder/sftp.json', 'id_ed25519'];
      const denied = await call('delete_files', { paths: names });
      expect(denied.ok).toBe(false);
      expect(denied.files.map(f => f.status)).toEqual(['conflict', 'blocked', 'excluded', ...Array(names.length - 3).fill('blocked')]);
      expect(denied.files[0].reason).toBe('remote-changed');
      const pairs = [
        ['rename_files', 'a.txt', 'c.txt', 'conflict'], ['move_files', 'a.txt', 'dir/c.txt', 'conflict'],
        ['move_files', 'b.txt', 'a.txt', 'targetExists'], ['rename_files', 'no.txt', 'a.txt', 'targetExists'],
        ['move_files', 'b.txt', '.git/config', 'blocked'], ['move_files', 'b.txt', 'ignored/x', 'excluded'],
        ['rename_files', 'b.txt', 'dir/c.txt', 'blocked'], ['move_files', 'folder', 'dir', 'blocked'],
        ['move_files', 'b.txt', path.join(second, 'b.txt'), 'blocked'], ['rename_files', 'b.txt', 'b.txt', 'blocked'],
        ['move_files', 'missing', 'new/file', 'notFound'],
      ];
      for (const [tool, from, to, status] of pairs) {
        expect(await call(tool, { files: [{ from, to }] })).toMatchObject({ ok: false, files: [{ status }] });
      }
      expect(await call('delete_files', { paths: ['b.txt', path.join(root, 'b.txt')] })).toMatchObject({ failed: 2 });
      for (const files of [
        [{ from: 'a.txt', to: 'b.txt' }, { from: 'b.txt', to: 'a.txt' }],
        [{ from: 'b.txt', to: 'new' }, { from: 'folder/c.txt', to: 'new/child' }],
        [{ from: 'b.txt', to: 'new' }, { from: 'folder/c.txt', to: 'new' }],
      ]) {
        expect((await call('move_files', { files })).files.map(f => f.status)).toEqual(['blocked', 'blocked']);
      }
      const {localPathKey}=require('../../src/helper/localPaths');
      const alias=localPathKey(path.join(root,'new'))===localPathKey(path.join(root,'NEW'));
      const caseTargets=[{from:'b.txt',to:'new'},{from:'folder/c.txt',to:'NEW'}];
      const plan=await call('move_files',{files:caseTargets,dryRun:!alias});
      expect(plan.files.map(f=>f.status)).toEqual(alias?['blocked','blocked']:['ready','ready']);
      expect(await call('delete_files', { workspace: 'bad', paths: ['b.txt'] })).toMatchObject({ ok: false });
      expect(await call('delete_files', { workspace: workspaces.find(w => w.root === second).bucket,
        paths: ['b.txt'] })).toMatchObject({ ok: false, files: [{ status: 'blocked' }] });
      expect((await client.callTool({ name: 'delete_files', arguments: { workspace, paths: ['b.txt'], force: true } })).isError).toBe(true);
      await sandbox.seed('/site/untracked', 'unreviewed');
      expect(await call('delete_files', { paths: ['untracked'] })).toMatchObject({ files: [{ status: 'conflict', reason: 'baseline-missing' }] });
      await recordRemoteBaseline(service.getConfig(), '/site/untracked', { mtime: (await sandbox.stat('/site/untracked')).mtimeMs, size: 10 });
      expect(await call('delete_files', { paths: ['untracked'] })).toMatchObject({ deleted: 1 });
      sandbox.denyWrite('/site/b.txt');
      expect(await call('delete_files', { paths: ['b.txt'] })).toMatchObject({ ok: false, files: [{ status: 'failed' }] });
      expect(await sandbox.snapshot()).toEqual(original);

      const link = async (target, name) => fs.promises.symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir');
      await link(second, path.join(root, 'local-link'));
      await sandbox.mkdir('/outside');
      await link(sandbox.assertAllowed('/outside'), sandbox.assertAllowed('/site/link'));
      const linked = await call('delete_files', { paths: ['local-link/test', 'link/test', 'link'] });
      expect(linked.files.map(f => f.status)).toEqual(['blocked', 'blocked', 'blocked']);
      expect(await call('move_files', { files: [{ from: 'folder/c.txt', to: 'link/rejected' }] })).toMatchObject({ files: [{ status: 'blocked' }] });
      expect(await sandbox.exists('/outside/rejected')).toBe(false);
    });
  }, 90000);

  test(protocol + ' backs up binary deletes byte-for-byte, rejects failed backups and leaves local files untouched', async () => {
    const settings = { enabled: true, location: 'local', folder: '.vscode/sftp-backup', versions: 1, onDelete: true };
    await fileSession(protocol, { backup: settings }, async ({ root, call, sandbox, seed }) => {
      const binaries = ['photo.jpg', 'doc.pdf', 'font.woff2', 'image.png', 'big.bin'];
      // The release check can supply actual media without committing third-party
      // photos or fonts. The default CI run still verifies opaque binary bytes.
      const data = await Promise.all(binaries.map((name, i) => {
        if (name === 'big.bin') return Buffer.alloc(32 * 1024 * 1024, i);
        if (name === 'image.png') return fs.promises.readFile(path.join(__dirname, '../../resources/icon.png'));
        if (process.env.SFTP_TEST_BINARY_DIR) return fs.promises.readFile(path.join(process.env.SFTP_TEST_BINARY_DIR, name));
        return Buffer.from([0, 0xff, i, 0x80, 0x0d, 0x0a, 0, 0xfe]);
      }));
      for (const [i, name] of binaries.entries()) await seed(name, data[i]);
      const dir = path.join(root, settings.folder);
      const local = path.join(root, binaries[0]);
      await fs.promises.writeFile(local, 'local only');
      expect(await call('delete_files', { paths: [binaries[0]], dryRun: true })).toMatchObject({ ready: 1, files: [{ backupRequired: true }] });
      expect(fs.existsSync(dir)).toBe(false);
      let result = await call('delete_files', { paths: binaries, timeoutSeconds: 45 });
      const accepted = result.operationId;
      // A slow 32 MiB backup may exceed a single wait. Follow the receipt
      // with the same client. Do not run the deletion again.
      for (let i=0;!result.terminal && i<3;i++) {
        expect(accepted).toBeTruthy();
        expect(result.operationId).toBe(accepted);
        result=await call('files_wait',{operationId:accepted,timeoutSeconds:30});
      }
      expect(result).toMatchObject({
        operationId:accepted, terminal:true, deleted: 5, files: binaries.map(() => ({ backupCreated: true })),
      });
      const copies = (await fs.promises.readdir(dir,{recursive:true})).filter(file=>file.endsWith('.bak'));
      expect(copies).toHaveLength(binaries.length);
      for (const [i, name] of binaries.entries()) {
        const file = (await Promise.all(copies.map(async s =>
          (await fs.promises.readFile(path.join(dir,s))).equals(data[i]) ? s : undefined))).find(Boolean);
        expect(file).toBeDefined();
        expect((await fs.promises.readFile(path.join(dir, file))).equals(data[i])).toBe(true);
        expect(await sandbox.exists('/site/' + name)).toBe(false);
      }
      expect(await fs.promises.readFile(local, 'utf8')).toBe('local only');
      await seed('denied.txt');
      const write = jest.spyOn(localFs, 'put').mockRejectedValueOnce(new Error('password=backup-canary'));
      try {
        const failed = await call('delete_files', { paths: ['denied.txt'] });
        expect(failed).toMatchObject({ ok: false, files: [{ status: 'failed', backupCreated: false }] });
        expect(JSON.stringify(failed)).not.toContain('backup-canary');
        expect(await sandbox.exists('/site/denied.txt')).toBe(true);
      } finally { write.mockRestore(); }
      settings.location = 'remote';
      expect(await call('delete_files', { paths: ['denied.txt'] })).toMatchObject({ files: [{ status: 'blocked' }] });
      expect(await sandbox.exists('/site/.vscode')).toBe(false);
    });
  }, 160000);
}

for (const protocol of ['ftp', 'sftp']) {
  test(protocol + ' reconnects to inspect lost replies, never replays a mutation and refuses ambiguous success', async () => {
    await fileSession(protocol, {}, async ({ call, sandbox, seed }) => {
      const rm = protocol === 'ftp' ? 'DELE' : 'REMOVE';
      const rename = protocol === 'ftp' ? 'RNTO' : 'RENAME';
      await seed('old');
      await seed('edit');
      await seed('gone');
      await seed('unknown');
      const attempts = cmd => sandbox.operations.filter(o => o.operation === cmd).length;
      sandbox.disconnect('after-' + rename);
      expect(await call('rename_files', { files: [{ from: 'old', to: 'new' }] })).toMatchObject({ renamed: 1 });
      expect(attempts(rename)).toBe(1);
      sandbox.disconnect('after-' + rename);
      expect(await call('move_files', { files: [{ from: 'edit', to: 'assets/moved' }] })).toMatchObject({ moved: 1 });
      expect(attempts(rename)).toBe(2);
      sandbox.disconnect('after-' + rm);
      expect(await call('delete_files', { paths: ['gone'] })).toMatchObject({ deleted: 1 });
      expect(attempts(rm)).toBe(1);
      sandbox.disconnect('before-' + rm);
      const lost = await call('delete_files', { paths: ['unknown'] });
      expect(lost).toMatchObject({ ok: false, deleted: 0, unknown: 1 });
      expect(attempts(rm)).toBe(2);
      expect(await sandbox.exists('/site/unknown')).toBe(true);
      expect(sandbox.connectionCount).toBe(5);
    });
  }, 45000);
}

test('idle FTP control reset during PWD reconnects before uploading and runs STOR once', async () => {
  await fileSession('ftp', {}, async ({ root, call, sandbox, service }) => {
    const remote = await service.getRemoteFileSystem(service.getConfig());
    await remote.list('/site');
    const socket = remote.getClient().getFsClient().ftp.socket;
    let reset;
    socket.once('error', error => { reset = { code: error.code, message: error.message }; });
    await fs.promises.writeFile(path.join(root, 'idle.txt'), 'after idle');
    await new Promise(resolve => setTimeout(resolve, 15100));
    sandbox.clearOperations();
    sandbox.disconnect('before-PWD');
    const uploaded = await call('upload_files', { paths: ['idle.txt'] });
    expect(uploaded).toMatchObject({ terminal: true, uploaded: 1 });
    expect(sandbox.operations[0].operation).toBe('PWD');
    expect(reset).toMatchObject({ code: 'ECONNRESET', message: expect.stringContaining('ECONNRESET') });
    expect(remote.getClient().isClosed()).toBe(true);
    expect(sandbox.connectionCount).toBe(2);
    expect((await sandbox.read('/site/idle.txt')).toString()).toBe('after idle');
    expect(sandbox.operations.filter(o => o.operation === 'STOR')).toHaveLength(1);
    expect(await call('delete_files', { paths: ['idle.txt'] })).toMatchObject({ deleted: 1 });
    expect(sandbox.connectionCount).toBe(2);
  });
}, 45000);

test('queued MCP changes time out without success, are cancellable in Activity and wait in the selected workspace', async () => {
  await fileSession('ftp', {}, async ({ call, service, seed, sandbox, workspaces, workspace }) => {
    await seed('a');
    await seed('b');
    const remote = await service.getRemoteFileSystem(service.getConfig());
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    const read = remote.get.bind(remote);
    const hold = jest.spyOn(remote, 'get').mockImplementationOnce(async name => { await gate; return read(name); });
    try {
      const pending = await call('delete_files', { paths: ['a'], timeoutSeconds: 1 });
      expect(pending).toMatchObject({ ok: false, terminal: false, timedOut: true, deleted: 0 });
      const { removeRemote } = require('../../src/fileHandlers/remove');
      await expect(removeRemote(require('vscode').Uri.file(path.join(service.baseDir, 'a')))).rejects.toThrow('Another transfer');
      const second = await call('delete_files', { paths: ['b'], timeoutSeconds: 1 });
      expect(second).toMatchObject({ terminal: false, timedOut: true, deleted: 0 });
      const groups = [...activityStore.groups.values()];
      expect(groups).toHaveLength(2);
      expect([...groups[1].items.values()][0].status).toBe('pending');
      activityStore.cancel(groups[1].id);
      release();
      expect(await call('files_wait', { operationId: pending.operationId })).toMatchObject({ ok: true, deleted: 1 });
      expect(await call('files_wait', { operationId: second.operationId })).toMatchObject({ ok: false, cancelled: 1, terminal: true });
      expect(await call('files_wait', { workspace: workspaces.find(w => w.bucket !== workspace).bucket, operationId: pending.operationId })).toMatchObject({ ok: false });
      expect(sandbox.operations.filter(o => o.operation === 'DELE')).toHaveLength(1);
      expect(await sandbox.exists('/site/b')).toBe(true);
      const raced = await Promise.all([call('delete_files', { paths: ['b'] }), call('delete_files', { paths: ['b'] })]);
      expect(raced.map(r => r.files[0].status).sort()).toEqual(['deleted', 'notFound']);
      expect(sandbox.operations.filter(o => o.operation === 'DELE')).toHaveLength(2);
    } finally { release(); hold.mockRestore(); }
  });
}, 30000);

test('relative FTP root, active profile, inactive keys and existing Delete/Rename Remote handlers', async () => {
  const app = require('../../src/app').default;
  const { removeRemote } = require('../../src/fileHandlers/remove');
  const { renameRemote } = require('../../src/fileHandlers/rename');
  const { Uri } = require('vscode');
  const config = {
    conflictCheck: false, remotePath: '/unused',
    profiles: { active: { remotePath: 'site', ignore: ['profile-ignore/**'] }, other: { privateKeyPath: 'keys/custom' } },
  };
  await fileSession('ftp', config, async ({ root, service, call, sandbox }) => {
    app.state.profile = 'active';
    try {
      await sandbox.seed('/site/name.txt', 'works without a local file');
      await sandbox.seed('/unused/name.txt', 'other deployment');
      expect(await call('delete_files', { paths: ['keys/custom', 'profile-ignore/item'] })).toMatchObject({
        files: [{ status: 'blocked' }, { status: 'excluded' }],
      });
      const files = [{ from: 'name.txt', to: 'new/directory/main.txt' }];
      expect(await call('move_files', { files })).toMatchObject({ moved: 1 });
      await fs.promises.mkdir(path.join(root, 'new/directory'), { recursive: true });
      const file = path.join(root, files[0].to);
      await fs.promises.writeFile(file, 'after migration');
      expect(await call('upload_files', { paths: [file] })).toMatchObject({ uploaded: 1 });
      expect((await sandbox.read('/site/' + files[0].to)).toString()).toBe('after migration');
      const final = path.join(root, 'new/directory/final.txt');
      await renameRemote(Uri.file(file), { newLocalPath: final });
      expect(await sandbox.exists('/site/new/directory/final.txt')).toBe(true);
      await removeRemote(Uri.file(final));
      expect(await sandbox.exists('/site/new/directory/final.txt')).toBe(false);
      expect((await sandbox.read('/unused/name.txt')).toString()).toBe('other deployment');
    } finally {
      service.clearRemoteFileSystem(service.getConfig());
      app.state.profile = undefined;
    }
  });
}, 30000);

test('rechecks the destination after hashing, fails closed on a linked backup directory and never follows a linked remote root', async () => {
  const backup = { enabled: true, location: 'local', folder: '.vscode/sftp-backup', versions: 100, onDelete: true };
  await fileSession('ftp', { backup }, async ({ root, second, call, sandbox, seed, service }) => {
    const link = (target, name) => fs.promises.symlink(target, name, process.platform === 'win32' ? 'junction' : 'dir');
    await seed('a.txt');
    const remote = await service.getRemoteFileSystem(service.getConfig());
    const read = remote.get.bind(remote);
    const race = jest.spyOn(remote, 'get').mockImplementationOnce(read).mockImplementationOnce(async name => {
      await sandbox.seed('/site/appeared.txt', 'other user');
      return read(name);
    });
    try {
      expect(await call('rename_files', { files: [{ from: 'a.txt', to: 'appeared.txt' }] }))
        .toMatchObject({ files: [{ status: 'targetExists' }] });
      expect((await sandbox.read('/site/appeared.txt')).toString()).toBe('other user');
    } finally { race.mockRestore(); }
    await link(second, path.join(root, '.vscode'));
    expect(await call('delete_files', { paths: ['a.txt'] })).toMatchObject({ files: [{ status: 'blocked' }] });
    expect(await fs.promises.readdir(second)).toEqual([]);
    await fs.promises.rename(sandbox.assertAllowed('/site'), sandbox.assertAllowed('/real-site'));
    await link(sandbox.assertAllowed('/real-site'), sandbox.assertAllowed('/site'));
    expect(await call('rename_files', { files: [{ from: 'a.txt', to: 'new.txt' }] }))
      .toMatchObject({ files: [{ status: 'blocked' }] });
    expect(sandbox.operations.some(o => o.operation === 'DELE' || o.operation === 'RNTO')).toBe(false);
  });
}, 30000);

test('preflight reconnect retains conflict checks and the mandatory backup before exactly one delete', async () => {
  const backup = { enabled: true, location: 'local', folder: '.vscode/sftp-backup', versions: 1, onDelete: true };
  await fileSession('ftp', { backup }, async ({ call, seed, root, sandbox }) => {
    await seed('changed', 'old');
    await sandbox.seed('/site/changed', 'new');
    await seed('allowed');
    sandbox.disconnect('before-RETR');
    const outcome = await call('delete_files', { paths: ['changed', 'allowed'] });
    expect(outcome).toMatchObject({ ok: false, conflicts: 1, deleted: 1,
      files: [{ status: 'conflict' }, { status: 'deleted', backupCreated: true }] });
    expect(sandbox.connectionCount).toBe(2);
    expect((await fs.promises.readdir(path.join(root, backup.folder)))).toHaveLength(1);
    expect(sandbox.operations.filter(o => o.operation === 'DELE').map(o => o.target)).toEqual(['/site/allowed']);
  });
}, 30000);
