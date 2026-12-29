// Real loopback transfer plus the same Extension Host entry point as MCP.
// Stdio, the window and editor dialogs are covered by their own suites.
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { generateKeyPairSync, randomUUID } = require('node:crypto');
const { utils } = require('ssh2');
const docs = [];
jest.mock('vscode', () => ({
  window: { createOutputChannel: () => ({ appendLine: jest.fn(), show: jest.fn() }) },
  workspace: { textDocuments: docs },
}));
jest.mock('../../src/logger', () => ({ __esModule: true,
  default: { trace: jest.fn(), info: jest.fn(), warn: jest.fn(), debug: jest.fn(), error: jest.fn() } }));
jest.mock('../../src/fileHandlers/diff', () => ({ diff: jest.fn() }));
jest.mock('../../src/host', () => ({ getOpenTextDocuments: () => docs, getUserSetting: jest.fn() }));
jest.mock('../../src/app', () => ({ __esModule: true, default: { state: {}, fsCache: new Map() } }));
jest.mock('../../src/modules/serviceManager', () => ({ getFileService: jest.fn() }));
const ftp = require('../fixtures/ftpServer');
const sftp = require('../fixtures/sftpServer');
const { digest } = require('../../src/access/storage');
const { inScope } = require('../../src/access/scope');
const { FTPFileSystem, SFTPFileSystem } = require('../../src/core/fs');
const localFs = require('../../src/core/localFs').default;
const upath = require('../../src/core/upath').default;
const { transfer, TransferDirection } = require('../../src/fileHandlers/transfer/transfer');
const { createConflictLifecycle, UploadConflictAbortError } = require('../../src/fileHandlers/transfer/conflictCheck');
const { initializeConflictBridge, disposeConflictBridge, currentConflicts, isConflictPathActive } = require('../../src/fileHandlers/transfer/conflictBridge');
const { workspaceBucketId } = require('../../src/fileHandlers/transfer/conflictStateStore');
const { localConflict } = require('../../src/mcp/localConflicts');
const { MAX_READ_BYTES, MAX_DIFF_BYTES_PER_SIDE } = require('../../src/mcp/conflictContract');
const { RedactionScope } = require('../../src/security/redaction');
jest.setTimeout(15000);

async function fixture(work, { protocol = 'sftp', localText = 'local line\n', remoteText = 'remote line\n', encoding = 'utf-8',
  user = false, file = 'folder/readme.txt' } = {}) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'sync-conflicts-'));
  const root = path.join(temp, 'workspace');
  const globalStorageRoot = path.join(temp, 'storage');
  const local = path.join(root, file);
  const target = '/site/' + file;
  await fs.mkdir(path.dirname(local), { recursive: true });
  await fs.writeFile(local, localText);
  await initializeConflictBridge([root], '1.0.0', { globalStorageRoot });
  const hostKey = generateKeyPairSync('ec', {
    namedCurve: 'prime256v1', privateKeyEncoding: { type: 'sec1', format: 'pem' },
  }).privateKey;
  const hostPin = digest(utils.parseKey(hostKey).getPublicSSH());
  const server = protocol === 'ftp' ? await ftp() : await sftp({ hostKey });
  const box = server.sandbox;
  await box.seed(target, remoteText);
  const config = {
    host: '127.0.0.1', port: server.port, username: box.credentials.username, password: box.credentials.password,
    debug: () => {}, connectTimeout: 2500, keepalive: 0, remotePath: '/site', targetId: digest('DEV'),
    protocol, conflictCheck: true, assertCurrent: () => {}, ignore: () => false,
  };
  const remote = new (protocol === 'ftp' ? FTPFileSystem : SFTPFileSystem)(upath, { clientOption: config });
  const service = { id: 8, workspace: root, baseDir: root, getConfig: () => config, isConnectionFile: () => false };
  const project = {
    service, config, connectionId: randomUUID(), sessionId: randomUUID(), targetId: config.targetId,
    generation: 1, folder: { bucket: workspaceBucketId(root) }, filesConnected: true, manual: true, saved: { encoding, encodings: {} },
    policy: { files: [{ path: '.', actions: ['metadata', 'read', 'write'] }] },
  };
  service.access = project;
  const owner = randomUUID();
  const controller = new AbortController();
  const scope = {
    service, ai: !user, owner: user ? undefined : owner, signal: controller.signal,
    check: () => { if (controller.signal.aborted) throw Object.assign(new Error('Revoked'), { code: 'session_revoked' }); },
  };
  const identity = { workspace: project.folder.bucket, connectionId: project.connectionId, sessionId: project.sessionId };
  let transferDone;
  try {
    await remote.connect(config, { requestSecret: async () => undefined, verifyHostKey: async pin => pin === hostPin });
    let notify;
    const captured = new Promise((resolve, reject) => { notify = { resolve, reject }; });
    const handler = { config, fileService: service,
      onUploadConflict: async (id, revision) => notify.resolve({ id, revision }) };
    const tasks = [];
    transferDone = inScope(scope, async () => {
      try {
        await transfer({
          srcFs: localFs, srcFsPath: local, targetFs: remote, targetFsPath: target,
          transferDirection: TransferDirection.LOCAL_TO_REMOTE,
          transferOption: { perserveTargetMode: true, ...createConflictLifecycle(handler) },
        }, item => tasks.push(item));
        for (const task of tasks) await task.run();
        return 'uploaded';
      } catch (error) {
        notify.reject(error);
        return error instanceof UploadConflictAbortError ? 'cancelled' : 'failed';
      }
    });
    const { id } = await captured;
    const session = currentConflicts(root).find(item => item.record.id === id);
    const call = (tool, args = {}, overrides = {}) => {
      const job = {
        operationId: randomUUID(), owner, signal: controller.signal,
        beforeSend: jest.fn(), confirmed: jest.fn(), refused: jest.fn(), check: scope.check,
        ...overrides,
      };
      return inScope({ ...scope, ai: true, owner: job.owner }, () =>
        localConflict(project, tool, { ...identity, ...(tool === 'conflicts_list' ? {} : { conflictId: id }), ...args }, job));
    };
    await work({ root, file, temp, globalStorageRoot, project, local, target, call, session, box,
      controller, id, service, config, transferDone });
  } finally {
    docs.length = 0;
    controller.abort();
    await disposeConflictBridge();
    await transferDone;
    remote.end();
    await server.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
}

test.each(['ftp', 'sftp'])('T60 %s live conflict, current candidate, returned revision, terminal and exact network bytes',
  protocol => fixture(async ({ root, globalStorageRoot, file, target, local, call, id, session, box, transferDone }) => {
    const list = await call('conflicts_list');
    expect(list.conflicts).toMatchObject([{ conflictId: id, path: file, status: 'pending', revision: 1 }]);
    const before = await call('conflicts_get');
    const remote = await call('conflicts_read', { side: 'remote' });
    const current = await call('conflicts_read', { side: 'local' });
    const diff = await call('conflicts_diff');
    expect(remote.content).toBe('remote line\n');
    expect(current.content).toBe('local line\n');
    expect(diff.diff).toContain('-remote line');
    expect(diff.diff).toContain('+local line');
    expect(JSON.stringify({ list, before, current, remote, diff })).not.toContain(JSON.stringify(root).slice(1, -1));
    expect(JSON.stringify({ list, before, current, remote, diff })).not.toContain(JSON.stringify(globalStorageRoot).slice(1, -1));
    const content = 'remote line\nlocal line\n';
    const merged = await call('conflicts_submit_local', { requestId: randomUUID(), content,
      expectedRevision: before.revision, expectedLocalSha256: current.sha256 });
    expect(merged).toMatchObject({ ok: true, accepted: true, revision: 2, candidateSha256: digest(content) });
    expect(await fs.readFile(local, 'utf8')).toBe(content);
    expect(await box.read(target)).toEqual(Buffer.from('remote line\n'));
    const stale = await call('conflicts_wait', { expectedRevision: before.revision });
    expect(stale).toMatchObject({ ok: true, stale: true, terminal: false, revision: merged.revision });
    const upload = await call('conflicts_resolve', { action: 'upload', expectedRevision: merged.revision });
    expect(upload).toMatchObject({ ok: true, accepted: true });
    const result = await call('conflicts_wait', { expectedRevision: upload.revision });
    expect(result).toMatchObject({ ok: true, terminal: true, stale: false, status: 'uploaded' });
    expect(await transferDone).toBe('uploaded');
    expect(await box.read(target)).toEqual(Buffer.from(content));
    expect(box.operations.filter(row => ['STOR', 'OPEN_WRITE'].includes(row.operation))).toHaveLength(1);
    expect((await call('conflicts_list')).conflicts).toEqual([]);
    expect((await call('conflicts_list', { includeTerminal: true })).conflicts).toHaveLength(1);
    expect((await call('conflicts_resolve', { action: 'upload', expectedRevision: upload.revision })).error.code)
      .toBe('terminal_conflict');
    const directory = path.dirname(session.record.reportFile);
    expect(await fs.readdir(directory)).not.toEqual(expect.arrayContaining(['responses']));
    expect(await fs.readdir(directory)).not.toEqual(expect.arrayContaining(['requests']));
    expect(await fs.readFile(session.record.reportFile, 'utf8')).not.toContain('remote line');
  }, { protocol }));

test('T11 T14 T41 owner, manual login, generation and revoked session bind each snapshot and wait', () =>
  fixture(async ({ call, project, local, box, controller, transferDone }) => {
    const other = { owner: randomUUID() };
    expect((await call('conflicts_list', {}, other)).conflicts).toEqual([]);
    for (const [tool, args] of [
      ['conflicts_read', { side: 'local' }], ['conflicts_diff', {}], ['conflicts_wait', { expectedRevision: 1 }],
      ['conflicts_resolve', { expectedRevision: 1, action: 'cancel' }],
    ]) expect((await call(tool, args, other)).error.code).toBe('not_found');
    expect((await call('conflicts_get', { workspace: 'unknown' })).error.code).toBe('wrong_workspace');
    const previous = project.sessionId;
    project.sessionId = randomUUID();
    expect((await call('conflicts_get')).error.code).toBe('session_revoked');
    expect((await call('conflicts_get', { sessionId: project.sessionId })).error.code).toBe('not_found');
    project.sessionId = previous;
    project.generation += 2;
    expect((await call('conflicts_get')).error.code).toBe('not_found');
    project.generation -= 2;
    project.filesConnected = false;
    const before = box.operations.length;
    expect((await call('conflicts_read', { side: 'remote' })).error.code).toBe('session_required');
    expect(box.operations).toHaveLength(before);
    project.filesConnected = true;
    const pending = call('conflicts_wait', { expectedRevision: 1, timeoutSeconds: 30 });
    controller.abort();
    expect((await pending).error.code).toBe('session_revoked');
    expect(await transferDone).toBe('cancelled');
    expect(isConflictPathActive(local)).toBe(false);
  }));

test('T14 T39 only authorized agents can claim a personal conflict; metadata never includes hashes or text', () =>
  fixture(async ({ call, project }) => {
    project.policy.files[0].actions = ['metadata'];
    const metadata = await call('conflicts_get');
    expect(metadata.local.sha256).toBeNull();
    expect(metadata.remote.sha256).toBeNull();
    expect(metadata.candidate).toBeNull();
    expect((await call('conflicts_diff')).error.code).toBe('file_access_denied');
    expect((await call('conflicts_read', { side: 'local' })).error.code).toBe('file_access_denied');
    project.policy.files[0].actions.push('read');
    expect((await call('conflicts_read', { side: 'local' })).ok).toBe(true);
    expect((await call('conflicts_resolve', { expectedRevision: 1, action: 'cancel' })).error.code).toBe('file_access_denied');
    project.policy.files[0].actions.push('write');
    const [a, b] = await Promise.all([0, 1].map(() => call('conflicts_acknowledge_local',
      { expectedRevision: 1, expectedLocalSha256: digest('local line\n') }, { owner: randomUUID() })));
    expect([a, b].filter(row => row.ok)).toHaveLength(1);
  }, { user: true }));

test('T19 old UTF-8 byte paging avoids per-page hashing and handles offsets inside code points', () => {
  const text = 'x'.repeat(MAX_READ_BYTES - 1) + '€\n';
  return fixture(async ({ call, session }) => {
    const open = fs.open.bind(fs);
    let read = 0;
    const spy = jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === session.record.remoteSnapshot) {
        const original = handle.read.bind(handle);
        handle.read = async (...params) => {
          const answer = await original(...params);
          read += answer.bytesRead;
          return answer;
        };
      }
      return handle;
    });
    try {
      const first = await call('conflicts_read', { side: 'remote' });
      expect(first).toMatchObject({ ok: true, offset: 0, bytesRead: MAX_READ_BYTES - 1,
        nextOffset: MAX_READ_BYTES - 1, truncated: true });
      const second = await call('conflicts_read', { side: 'remote', offset: first.nextOffset });
      expect(first.content + second.content).toBe(text);
      const afterScan = read;
      const inside = await call('conflicts_read', { side: 'remote', offset: MAX_READ_BYTES, maxBytes: 4 });
      expect(inside).toMatchObject({ requestedOffset: MAX_READ_BYTES, offset: MAX_READ_BYTES - 1,
        bytesRead: 4, content: '€\n', nextOffset: null });
      expect(read - afterScan).toBeLessThan(12);
      const tiny = await call('conflicts_read', { side: 'remote', offset: MAX_READ_BYTES - 1, maxBytes: 1 });
      expect(tiny).toMatchObject({ content: '€', bytesRead: 3 });
    } finally { spy.mockRestore(); }
  }, { remoteText: text });
});

test('T19 bounded diff leaves a split UTF-8 character out of a truncated page', () =>
  fixture(async ({ call }) => {
    expect(await call('conflicts_diff')).toMatchObject({ ok: true, truncated: true });
  }, { remoteText: 'x'.repeat(MAX_DIFF_BYTES_PER_SIDE - 1) + '€\n' }));

test('T20 preserves BOM, mixed endings and missing last newline; T21 detects same-stat server edit before approval', () => {
  const original = '\ufefflocal\r\nтекст\nx';
  const remoteText = 'before\n';
  return fixture(async ({ call, box, local, target, transferDone }) => {
    const localPage = await call('conflicts_read', { side: 'local' });
    expect(localPage.content).toBe(original.slice(1));
    const merged = await call('conflicts_submit_local', { expectedRevision: 1,
      expectedLocalSha256: localPage.sha256, content: 'edited\r\nтекст\nx' });
    expect(merged.ok).toBe(true);
    expect(await fs.readFile(local, 'utf8')).toBe('\ufeffedited\r\nтекст\nx');
    const before = await box.stat(target);
    await box.seed(target, 'edited\n', before.mtime);
    const decision = await call('conflicts_resolve', { expectedRevision: merged.revision, action: 'upload' });
    expect(decision).toMatchObject({ ok: false, error: { code: 'stale', stale: true, revision: 3 } });
    expect((await call('conflicts_read', { side: 'remote' })).content).toBe('edited\n');
    expect((await call('conflicts_resolve', { expectedRevision: 3, action: 'cancel' })).ok).toBe(true);
    expect(await transferDone).toBe('cancelled');
    expect((await box.read(target)).toString()).toBe('edited\n');
  }, { localText: original, remoteText });
});

test('T27 active secrets split across stream chunks and pages block exact output and candidates', () => {
  const marker = randomUUID();
  return fixture(async ({ call, local }) => {
    const masks = new RedactionScope();
    try {
      const first = await call('conflicts_read', { side: 'remote', maxBytes: 10 });
      expect(first.ok).toBe(true);
      masks.register(marker);
      const blocked = await call('conflicts_read', { side: 'remote', maxBytes: 10 });
      expect(blocked.error.code).toBe('protected_content');
      const diff = await call('conflicts_diff');
      expect(diff.error.code).toBe('protected_content');
      const submit = await call('conflicts_submit_local', { content: marker, expectedRevision: 1,
        expectedLocalSha256: digest('local line\n') });
      expect(submit.error.code).toBe('protected_content');
      expect(await fs.readFile(local, 'utf8')).toBe('local line\n');
      expect(JSON.stringify({ blocked, diff, submit }).includes(marker)).toBe(false);
    } finally { masks.dispose(); }
  }, { remoteText: 'x'.repeat(MAX_READ_BYTES - 5) + marker });
});

test.each([Buffer.from([1, 0, 99]), Buffer.from([255, 254, 254])])('T20 binary or invalid UTF-8 rejected', remoteText =>
  fixture(async ({ call }) => {
    expect((await call('conflicts_read', { side: 'remote' })).error.code).toBe('binary_content');
    expect((await call('conflicts_diff')).error.code).toBe('binary_content');
  }, { remoteText }));

test('T18 links and excluded credential files remain hidden even after a successful read', () =>
  fixture(async ({ root, config, call, service, temp }) => {
    config.ignore = () => true;
    expect(await call('conflicts_list')).toEqual({ ok: true, conflicts: [] });
    config.ignore = () => false;
    service.isConnectionFile = () => true;
    expect((await call('conflicts_get')).error.code).toBe('not_found');
    service.isConnectionFile = () => false;
    expect((await call('conflicts_read', { side: 'local' })).ok).toBe(true);
    const outside = path.join(temp, 'outside');
    await fs.mkdir(outside);
    await fs.writeFile(path.join(outside, 'readme.txt'), 'outside canary');
    await fs.rename(path.join(root, 'folder'), path.join(root, 'moved'));
    await fs.symlink(outside, path.join(root, 'folder'), process.platform === 'win32' ? 'junction' : 'dir');
    for (const tool of ['conflicts_get', 'conflicts_diff']) {
      const blocked = await call(tool);
      expect(blocked.error.code).toBe('unsupported_file');
      expect(JSON.stringify(blocked)).not.toContain('outside canary');
    }
  }));

test.each(['bitrix/.settings.php', 'bitrix/php_interface/dbconn.php'])('T18 denies %s from the legacy flow', file =>
  fixture(async ({ call, project }) => {
    project.legacyFiles = true;
    project.manual = false;
    expect((await call('conflicts_list')).conflicts).toEqual([]);
    expect((await call('conflicts_read', { side: 'remote' })).error.code).toBe('not_found');
  }, { file, user: true }));

test('T16 T46 old on-disk conflict records are not a live API after restart', () =>
  fixture(async ({ call, root, local, globalStorageRoot, session, transferDone }) => {
    await disposeConflictBridge();
    expect(await transferDone).toBe('cancelled');
    await fs.writeFile(local, 'new synthetic bytes');
    await initializeConflictBridge([root], '1.0.0', { globalStorageRoot });
    expect(await fs.stat(session.record.reportFile)).toBeDefined();
    for (const tool of ['conflicts_read', 'conflicts_diff']) {
      const result = await call(tool, tool === 'conflicts_read' ? { side: 'local' } : {});
      expect(result.error.code).toBe('not_found');
      expect(JSON.stringify(result)).not.toContain('new synthetic bytes');
    }
  }));

test('T29 conflicts_wait timeout is not terminal; current local-only edits invalidate the candidate', () =>
  fixture(async ({ call, local }) => {
    const waiting = await call('conflicts_wait', { expectedRevision: 1, timeoutSeconds: 1 });
    expect(waiting).toMatchObject({ ok: true, terminal: false, timedOut: true, stale: false });
    const ack = await call('conflicts_acknowledge_local', { expectedRevision: 1, expectedLocalSha256: digest('local line\n') });
    expect(ack.ok).toBe(true);
    await fs.writeFile(local, 'edited\n');
    const result = await call('conflicts_resolve', { action: 'upload', expectedRevision: ack.revision });
    expect(result).toMatchObject({ ok: false, error: { stale: true, revision: 3 } });
  }));

test('T19 T20 Windows-1251 Local conflict paging, unrepresentable characters and full byte-preserving publication', async () => {
  const { encodeText } = require('../../src/remote/text');
  const bytes = text => encodeText(text, 'windows-1251');
  const original = 'Старый\r\nлокальный\nтекст';
  const published = 'Новый\r\nлокальный\nтекст';
  await fixture(async ({ call, local, target, box, transferDone }) => {
    const initial = await call('conflicts_read', { side: 'local', maxBytes: 2 });
    expect(initial).toMatchObject({ ok: true, encoding: 'windows-1251', bom: false, content: 'С', bytesRead: 1,
      offset: 0, nextOffset: 1, sha256: digest(bytes(original)) });
    const suffix = await call('conflicts_read', { side: 'local', offset: initial.nextOffset });
    expect(initial.content + suffix.content).toBe(original);
    const tiny = await call('conflicts_read', { side: 'local', maxBytes: 1 });
    expect(tiny.error.code).toBe('page_too_small');
    expect((await call('conflicts_diff')).diff).toContain('-Сервер');
    const args = { expectedRevision: initial.revision, expectedLocalSha256: initial.sha256 };
    const denied = await call('conflicts_submit_local', { ...args, content: '不可表示' });
    expect(denied.error.code).toBe('encoding_unrepresentable');
    expect(await fs.readFile(local)).toEqual(bytes(original));
    const merged = await call('conflicts_submit_local', { ...args, content: published });
    expect(merged).toMatchObject({ accepted: true, candidateSha256: digest(bytes(published)) });
    const decided = await call('conflicts_resolve', { action: 'upload', expectedRevision: merged.revision });
    expect((await call('conflicts_wait', { expectedRevision: decided.revision })).status).toBe('uploaded');
    expect(await transferDone).toBe('uploaded');
    expect(await fs.readFile(local)).toEqual(bytes(published));
    expect(await box.read(target)).toEqual(bytes(published));
  }, { encoding: 'windows-1251', localText: bytes(original), remoteText: bytes('Сервер\r\n') });
});
