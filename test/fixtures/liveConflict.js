// An actual interactive conflict in a private host. The server-side test file
// is an immutable fixture stream. See localConflicts.spec.js for socket I/O.
const os = require('node:os');
const fs = require('node:fs/promises');
const path = require('node:path');
const { Readable } = require('node:stream');
const { randomUUID } = require('node:crypto');

function editor() {
  return {
    StatusBarAlignment: { Left: 1 },
    EventEmitter: class { event = () => ({ dispose() {} }); fire() {} },
    Uri: class { static file(fsPath) { return Object.assign(new this(), { scheme: 'file', fsPath }); } },
    workspace: {
      isTrusted: true, textDocuments: [],
      getConfiguration: area => ({
        get: (name, fallback) => area === 'security.workspace.trust' && name === 'enabled' ? true : fallback,
      }),
    },
    window: {
      createOutputChannel: () => ({ appendLine() {}, show() {}, hide() {}, clear() {} }),
      createStatusBarItem: () => ({ show() {}, hide() {} }),
      showErrorMessage: async () => {}, showInformationMessage: async () => {},
    },
  };
}

async function liveFixture({ remote = 'remote line\n', local = 'local line\n', second = false, missing = false } = {}) {
  const { serve } = require('./mcpHost');
  const { FileType } = require('../../src/core/fs/fileSystem');
  const { TransferDirection } = require('../../src/core/transferTask');
  const { captureConflict, initializeConflictBridge, disposeConflictBridge } =
    require('../../src/fileHandlers/transfer/conflictBridge');
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-mcp-live-'));
  const storage = path.join(root, 'storage');
  const workspace = path.join(root, 'Fixture');
  const other = second ? path.join(root, 'Second Fixture') : undefined;
  const localFile = path.join(workspace, 'site', 'index.txt');
  const remoteName = '/site/index.txt';
  await fs.mkdir(path.dirname(localFile), { recursive: true });
  await fs.writeFile(localFile, local);
  if (other) await fs.mkdir(other);
  const service = {
    workspace, name: 'Fixture', baseDir: workspace, id: 1,
    getAvailableProfiles() { return []; },
    getConfig(profile = null) {
      // Detection and reads must not require a connection.
      const config = { protocol: 'ftp', host: '127.0.0.1', port: 1, username: 'fixture', remotePath: '/',
        backup: { enabled: false, location: 'local', folder: '.vscode/sftp-backup' },
        watcher: { files: false }, ignore: () => false };
      if (this.access) this.access.bind(config, profile);
      return config;
    },
    isConnectionFile() { return false; },
    getRemoteFileSystem() { throw new Error('Unexpected connection.'); },
    renewTreeIdentity() {}, cancelTransferTasks() {},
    dispose() { this.access?.dispose(); },
  };
  let bridge;
  const close = async () => {
    await bridge?.dispose();
    await disposeConflictBridge();
    await fs.rm(root, { recursive: true, force: true });
  };
  try {
    bridge = await serve({ service, storage, other });
    await initializeConflictBridge([workspace, ...(other ? [other] : [])], '1.0.0', { globalStorageRoot: storage });
    const data = Buffer.from(remote);
    const targetFs = {
      async get(file) {
        if (missing || file !== remoteName) throw new Error('The synthetic snapshot is unavailable.');
        return Readable.from([data]);
      },
      async lstat(file) {
        return { type: file === remoteName ? FileType.File : FileType.Directory, mtime: 20, mode: 0o644, size: data.length };
      },
    };
    const source = await fs.stat(localFile);
    const context = {
      srcFsPath: localFile, targetFsPath: remoteName, targetFs, fileType: FileType.File,
      transferDirection: TransferDirection.LOCAL_TO_REMOTE, sourceMtime: source.mtimeMs, sourceSize: source.size,
    };
    const session = await captureConflict(workspace, randomUUID(), context, 'remote-changed',
      await targetFs.lstat(remoteName), undefined, { config: service.getConfig(), fileService: service });
    const { id: conflictId, reportFile, remoteSnapshot } = session.record;
    return {
      root, workspace, other, storage, service, session, bridge, context, conflictId, localFile,
      reportFile, remoteSnapshot, directory: path.dirname(reportFile), close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}

const canonical = [
  'conflicts_workspaces', 'upload_files', 'uploads_wait', 'delete_files', 'rename_files', 'move_files', 'files_wait',
  'conflicts_list', 'conflicts_get', 'conflicts_read', 'conflicts_diff', 'conflicts_submit_local',
  'conflicts_acknowledge_local', 'conflicts_resolve', 'conflicts_wait',
  'get_documentation', 'get_configuration_schema', 'validate_configuration', 'get_capabilities',
  'remote_list', 'remote_stat', 'remote_read', 'remote_search', 'remote_write', 'remote_patch', 'files_cancel',
  'ssh_actions', 'ssh_exec', 'ssh_wait', 'ssh_output', 'ssh_cancel', 'db_list', 'db_query', 'db_transaction',
  'db_wait', 'db_cancel',
];

module.exports = { editor, liveFixture, canonical };
