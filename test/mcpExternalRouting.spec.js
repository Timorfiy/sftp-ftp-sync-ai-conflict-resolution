const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { publishExternalConnection, removeClosedExchanges } = require('../src/mcp/externalConnection');
const { MCP_CONFIG_ENV, MCP_SERVER_NAME } = require('../src/mcp/conflictContract');
const { listen } = require('../src/mcp/ipc');
const { OperationError } = require('../src/mcp/operationContext');
const { Operations } = require('../src/mcp/operations');
const { jobSummary } = require('../src/mcp/uploadContract');
const { workspaceBucketId } = require('../src/fileHandlers/transfer/conflictStateStore');
const { Journal } = require('../src/access/trace');

const server = path.resolve(process.env.SFTP_TEST_SERVER || path.join(__dirname, '../dist/mcp-server.js'));
const extension = path.dirname(path.dirname(server));
const launcher = path.join(extension, 'resources/mcp/launch.cjs');
const conflictId = 'same-conflict-id';
const timeout = 15000;

function deferred() {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
}

describe('real stdio launcher, SDK clients and authenticated editor IPC', () => {
  let root, registry;
  const windows = [], clients = [];
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftp-routing-'));
    registry = path.join(root, 'external-mcp');
  });
  afterEach(async () => {
    await Promise.all(clients.splice(0).map(client => client.close()));
    await Promise.all(windows.splice(0).map(window => window.close()));
    fs.rmSync(root, { recursive: true, force: true });
  });

  // One synthetic editor window. Discovery, framing, routing, tool schema,
  // operation ownership and receipts are production code. No network service
  // or user workspace is involved. Array observations count actual dispatches.
  async function project(name, { conflict = true, bucket, label = name } = {}) {
    const workspace = path.join(root, name);
    fs.mkdirSync(workspace, { recursive: true });
    bucket ??= workspaceBucketId(workspace);
    const connectionId = randomUUID();
    const sessionId = randomUUID();
    const description = { connectionId, name: label, fileMode: 'local', profile: 'DEV', environment: 'DEV' };
    const summary = { name, root: workspace, bucket, connections: [description] };
    const roots = [summary];
    const journal = new Journal(path.join(root, 'access-v1'), connectionId);
    await journal.load();
    const operations = new Operations();
    const controller = new AbortController();
    const destination = {
      connectionId, sessionId, generation: 1, service: {}, journal,
      aiSignal: controller.signal, isRemote: false, approveLocal: async () => {},
      guard: () => () => {
        if (controller.signal.aborted) throw new OperationError('session_revoked', 'Fixture revoked.', 'blocked');
      },
      track: promise => promise,
      traceTarget: () => ({ ...description, targetId: connectionId }),
    };
    const effects = [], calls = [], discovery = [];
    let pending, closed = false;
    const bridge = await listen(async (exchange, tool, input) => {
      if (tool === 'conflicts_workspaces') {
        discovery.push(exchange.owner);
        return { data: { ok: true, workspaces: roots } };
      }
      calls.push({ owner: exchange.owner, channel: exchange.channel, tool, workspace: input.workspace });
      if (tool === 'validate_configuration' || tool === 'get_configuration_schema') {
        if ('workspace' in input) throw new OperationError('invalid_request', 'Unexpected routing field.', 'blocked');
        return { data: { ok: true, ...(tool === 'validate_configuration' ? { valid: true } : { section: input.section }) } };
      }
      if (input.workspace !== bucket) throw new OperationError('wrong_workspace', 'Incorrect workspace.', 'blocked');
      if (input.connectionId && input.connectionId !== connectionId) {
        throw new OperationError('wrong_connection', 'Incorrect connection.', 'blocked');
      }
      if (input.sessionId && input.sessionId !== sessionId) {
        throw new OperationError('session_revoked', 'Incorrect generation.', 'blocked');
      }
      if (tool === 'get_capabilities') return { data: { ok: true, ...description, sessionId, workspace: bucket } };
      const entry = { conflictId, revision: 1, workspaceName: name, workspace: bucket, status: 'pending' };
      if (tool === 'conflicts_list') return { data: { ok: true, conflicts: conflict ? [entry] : [] } };
      if (tool === 'conflicts_get') return { data: { ok: true, ...entry } };
      if (tool === 'conflicts_read') {
        if (pending) {
          pending.started.resolve();
          await pending.gate.promise;
        }
        const content = input.side === 'local' ? label : 'remote-' + label;
        return { data: { ok: true, ...entry, content, offset: 0, nextOffset: null, eof: true } };
      }
      if (tool === 'conflicts_resolve') {
        effects.push({ tool, action: input.action, workspace: bucket });
        return { data: { ok: true, ...entry, revision: 2, status: 'cancelled' } };
      }
      return operations.dispatch(destination, exchange, tool, input, async job => {
        job.check();
        effects.push({ tool, dryRun: input.dryRun, workspace: bucket });
        const files = input.paths ? input.paths.map(path => ({ path })) : input.files;
        return jobSummary({
          version: 2, operationId: job.operationId, workspace: bucket, kind: tool,
          dryRun: input.dryRun, terminal: true,
          files: files.map(item => ({ ...item, status: input.dryRun ? 'ready' : 'notFound' })),
        });
      });
    });
    let publication;
    function disable() {
      bridge.external(false);
      publication?.dispose();
      publication = undefined;
    }
    const window = {
      workspace, bucket, connectionId, sessionId, bridge, effects, calls, discovery, journal, disable, roots,
      holdPage() { pending = { started: deferred(), gate: deferred() }; return pending; },
      async enable() {
        const key = bridge.external(true);
        publication = await publishExternalConnection(root, bridge.address, key, disable);
      },
      async close() {
        if (closed) return;
        closed = true;
        pending?.gate.resolve();
        disable();
        controller.abort();
        bridge.close();
        operations.dispose();
        await journal.flush();
      },
    };
    windows.push(window);
    await window.enable();
    return window;
  }

  const isolated = () => ({
    HOME: root, USERPROFILE: root, APPDATA: root, LOCALAPPDATA: root,
    HOMEDRIVE: path.parse(root).root.slice(0, 2), HOMEPATH: root.slice(2), XDG_CONFIG_HOME: root,
    TMPDIR: root, TEMP: root, TMP: root, SSH_AUTH_SOCK: '', SSH_AGENT_PID: '',
  });

  async function connect({ pin, builtin, directory = registry } = {}) {
    const args = builtin ? [server] : [launcher, '--external-directory', directory, ...(pin ? ['--workspace', pin] : [])];
    const env = { ...isolated(), [MCP_CONFIG_ENV]: JSON.stringify(builtin || { version: 1, obsolete: true }) };
    const transport = new StdioClientTransport({ command: process.execPath, args, env, cwd: root, stderr: 'pipe' });
    const client = new Client({ name: 'routing-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    expect(client.getServerVersion()).toMatchObject({ name: MCP_SERVER_NAME, version: require('../package.json').version });
    const call = async (name, input = {}) => {
      const response = await client.callTool({ name, arguments: input });
      const result = response.structuredContent;
      expect(JSON.parse(response.content[0].text)).toEqual(result);
      expect(!!response.isError).toBe(result.ok === false && result.terminal !== false);
      return result;
    };
    return { client, call };
  }

  test('cleanup drops only authenticated file pairs from dead v2 hosts and leaves other windows alone', async () => {
    const {pid,status}=require('node:child_process').spawnSync(process.execPath,['-e','process.exit(0)'],{windowsHide:true});
    expect(status).toBe(0);
    const previous=randomUUID(),current=randomUUID();
    const paths=id=>[path.join(registry,id+'.json'),path.join(root,'access-v1','ipc',id,'exchange.key')];
    const records=await Promise.all([previous,current].map(instance=>
      publishExternalConnection(root,{version:2,instance},require('node:crypto').randomBytes(32).toString('hex'),()=>{})));
    try {
      const old=paths(previous)[0];
      const data=JSON.parse(fs.readFileSync(old,'utf8'));
      fs.writeFileSync(old,JSON.stringify({...data,processId:pid}));
      const stray=path.join(registry,'notes.json');
      fs.writeFileSync(stray,'{}');
      removeClosedExchanges(root);
      expect(paths(previous).map(file=>fs.existsSync(file))).toEqual([false,false]);
      expect(paths(current).map(file=>fs.existsSync(file))).toEqual([true,true]);
      expect(fs.existsSync(stray)).toBe(true);
    } finally { records.forEach(record=>record.dispose()); }
  });

  test('routes concurrent calls, refuses ambiguity, discovers an empty project and removes a closed window', async () => {
    const a = await project('first Пример'), b = await project('second');
    const { call, client } = await connect();
    expect((await client.listTools()).tools).toHaveLength(36);
    const listed = await call('conflicts_workspaces');
    expect(listed.workspaces.map(x => x.name).sort()).toEqual(['first Пример', 'second']);
    expect(JSON.stringify(listed)).not.toMatch(/exchange\.key|capability|privateKey|stateRoot|sessionId|instance/);
    expect(await call('conflicts_list')).toMatchObject({ ok: false, error: { code: 'ambiguous_workspace' } });
    expect(a.calls.concat(b.calls)).toEqual([]);
    const reads = await Promise.all([a, b].map(p => call('conflicts_read', {
      workspace: p.bucket, conflictId, side: 'local',
    })));
    expect(reads.map(read => read.content)).toEqual(['first Пример', 'second']);
    expect((await call('conflicts_list', { workspace: b.workspace })).conflicts[0].workspaceName).toBe('second');
    const empty = await project('empty', { conflict: false });
    expect((await call('conflicts_workspaces')).workspaces).toHaveLength(3);
    expect((await call('conflicts_list', { workspace: empty.bucket })).conflicts).toEqual([]);
    await a.close();
    expect(await call('conflicts_read', { workspace: a.bucket, conflictId, side: 'local' }))
      .toMatchObject({ ok: false, error: { code: 'wrong_workspace' } });
    expect((await call('conflicts_read', { workspace: b.bucket, conflictId, side: 'local' })).content).toBe('second');
  }, timeout);

  test('routes real file job receipts to the owning exchange and workspace only', async () => {
    const a = await project('first'), b = await project('second');
    const first = await connect(), another = await connect(), builtin = await connect({ builtin: a.bridge.builtin });
    const request = { workspace: a.bucket, paths: ['same.txt'], requestId: randomUUID(), sessionId: a.sessionId };
    const [deletion, move, duplicate] = await Promise.all([
      first.call('delete_files', request),
      first.call('move_files', { workspace: b.bucket, files: [{ from: 'same.txt', to: 'new/name.txt' }], dryRun: true }),
      first.call('delete_files', { ...request, timeoutSeconds: 1 }),
    ]);
    expect(deletion).toMatchObject({ workspace: a.bucket, ok: true, notFound: 1, requestId: request.requestId });
    expect(duplicate.operationId).toBe(deletion.operationId);
    expect(move).toMatchObject({ workspace: b.bucket, ok: true, ready: 1, dryRun: true });
    expect(await first.call('delete_files', { ...request, connectionId: b.connectionId, requestId: randomUUID() }))
      .toMatchObject({ ok: false, error: { code: 'wrong_connection' } });
    expect(a.effects).toEqual([{ workspace: a.bucket, tool: 'delete_files', dryRun: false }]);
    expect(b.effects).toEqual([{ workspace: b.bucket, tool: 'move_files', dryRun: true }]);
    const resume = { workspace: a.bucket, operationId: deletion.operationId, sessionId: a.sessionId };
    expect((await first.call('files_wait', resume)).operationId).toBe(deletion.operationId);
    expect((await first.call('files_wait', { workspace: b.bucket, operationId: deletion.operationId })).ok).toBe(false);
    expect((await first.call('delete_files', { ...request, paths: ['another.txt'] })).error.code).toBe('request_mismatch');
    for (const foreign of [another, builtin]) {
      for (const name of ['files_wait', 'files_cancel']) {
        expect(await foreign.call(name, resume)).toMatchObject({ ok: false, error: { code: 'not_owned' } });
      }
      expect(await foreign.call('delete_files', request)).toMatchObject({ ok: false, error: { code: 'not_owned' } });
    }
    expect(new Set(a.calls.map(c => c.owner)).size).toBe(3);
    expect(new Set(a.calls.map(c => c.channel))).toEqual(new Set(['external', 'builtin']));
    await first.client.close();
    const fresh = await connect();
    expect((await fresh.call('files_wait', resume)).ok).toBe(false);
    expect(await fresh.call('delete_files', request)).toMatchObject({ ok: false, error: { code: 'not_owned' } });
    expect(a.effects).toHaveLength(1);
    expect(a.journal.entries().map(row => row.requestId)).toEqual([request.requestId]);
    expect(b.journal.entries()).toEqual([]);
    await a.close();
    expect((await another.call('delete_files', request)).ok).toBe(false);
    expect(b.effects).toHaveLength(1);
  }, timeout);

  test('T14: a duplicate root never wins by registry order and reloading changes the exchange', async () => {
    const original = await project('shared');
    const unrelated = await project('unrelated');
    const { call } = await connect();
    const requested = { workspace: original.bucket, conflictId, action: 'cancel', expectedRevision: 1 };
    const old = await call('get_capabilities', { workspace: original.bucket });
    await original.close();
    const refreshed = await project('shared', { label: 'refreshed' });
    expect((await call('conflicts_resolve', { ...requested, sessionId: old.sessionId })).error.code).toBe('session_revoked');
    expect(refreshed.effects).toEqual([]);
    expect((await call('conflicts_resolve', requested)).status).toBe('cancelled');
    expect(refreshed.effects).toEqual([{ tool: 'conflicts_resolve', action: 'cancel', workspace: original.bucket }]);
    const duplicate = await project('shared', { label: 'duplicate' });
    expect((await call('conflicts_get', { workspace: original.bucket, conflictId })).error.code).toBe('ambiguous_workspace');
    expect((await call('conflicts_resolve', requested)).error.code).toBe('ambiguous_workspace');
    expect(duplicate.calls).toEqual([]);
    expect(unrelated.calls).toEqual([]);
    expect(original.effects).toEqual([]);
    expect(refreshed.effects).toHaveLength(1);
    await duplicate.close();
    const newContext = await call('get_capabilities', { workspace: refreshed.bucket });
    expect(newContext.sessionId).not.toBe(old.sessionId);
  }, timeout);

  test('a pinned launcher keeps its selected absolute root across discovery, reload and conflicting buckets', async () => {
    const a = await project('first'), b = await project('second');
    const { call } = await connect({ pin: a.workspace });
    expect((await call('conflicts_workspaces')).workspaces.map(w => w.name)).toEqual(['first']);
    expect((await call('conflicts_list')).conflicts[0].workspaceName).toBe('first');
    expect((await call('conflicts_list', { workspace: a.workspace })).conflicts[0].workspaceName).toBe('first');
    expect((await call('get_capabilities', { workspace: a.workspace })).error.code).toBe('wrong_workspace');
    expect((await call('get_capabilities', { workspace: a.bucket })).sessionId).toBe(a.sessionId);
    expect((await call('conflicts_read', { workspace: b.bucket, conflictId, side: 'local' })).ok).toBe(false);
    expect((await call('delete_files', { workspace: b.workspace, paths: ['live.txt'] })).ok).toBe(false);
    await a.close();
    const collision = await project('another-root', { bucket: a.bucket });
    expect((await call('conflicts_list')).ok).toBe(false);
    expect((await call('conflicts_list', { workspace: a.bucket })).ok).toBe(false);
    await project('first', { label: 'new session' });
    expect((await call('conflicts_read', { workspace: a.bucket, conflictId, side: 'local' })).content).toBe('new session');
    expect(b.calls.concat(collision.calls)).toEqual([]);
    const unpinned = await connect();
    expect((await unpinned.call('conflicts_list', { workspace: a.bucket })).error.code).toBe('ambiguous_workspace');
  }, timeout);

  test('T14: a pinned configuration preflight never sends proposed settings to an unrelated window', async () => {
    const other = await project('other');
    const wanted = path.join(root, 'selected');
    const { call } = await connect({ pin: wanted });
    const schema = () => call('get_configuration_schema', { section: 'watcher', protocol: 'sftp' });
    const validate = () => call('validate_configuration', { configuration: { host: 'dev.invalid', username: 'test' } });
    expect((await validate()).ok).toBe(false);
    expect(other.calls).toEqual([]);
    const chosen = await project('selected');
    const sibling = path.join(root, 'sibling');
    chosen.roots.unshift({ root: sibling, bucket: workspaceBucketId(sibling), name: 'sibling', connections: [] });
    expect(await schema()).toMatchObject({ ok: true, section: 'watcher' });
    expect(await validate()).toMatchObject({ ok: true, valid: true });
    expect(chosen.calls.map(item => item.tool)).toEqual(['get_configuration_schema', 'validate_configuration']);
    chosen.roots.pop();
    expect((await validate()).ok).toBe(false);
    expect(chosen.calls).toHaveLength(2);
    await chosen.close();
    expect((await schema()).ok).toBe(false);
    expect(other.calls).toEqual([]);
  }, timeout);

  test('starts before an editor appears, ignores inherited legacy settings and rejects malformed tool fields', async () => {
    const { call } = await connect();
    expect((await call('get_documentation')).ok).toBe(true);
    expect((await call('conflicts_workspaces')).error.code).toBe('editor_required');
    const a = await project('first', { conflict: false });
    expect((await call('conflicts_workspaces')).workspaces[0].root).toBe(a.workspace);
    expect((await call('conflicts_list', { workspace: path.join(root, 'unopened') })).ok).toBe(false);
    const denied = await call('delete_files', { workspace: a.bucket, paths: ['old.txt'], owner: randomUUID() });
    expect(denied).toMatchObject({ ok: false, terminal: true, error: { code: 'invalid_request' } });
    expect(denied).not.toHaveProperty('operationId');
    expect((await call('conflicts_list', { workspace: a.bucket })).conflicts).toEqual([]);
    expect(a.effects).toEqual([]);
    expect(a.calls.map(c => c.tool)).toEqual(['conflicts_list']);
  }, timeout);

  test('T15: a descriptor alone does not grant discovery, reading or writing through the launcher', async () => {
    const a = await project('isolated');
    const duplicate = path.join(root, 'other-editor', 'external-mcp');
    fs.mkdirSync(duplicate, { recursive: true, mode: 0o700 });
    const name = a.bridge.address.instance + '.json';
    fs.copyFileSync(path.join(registry, name), path.join(duplicate, name));
    const { call } = await connect({ directory: duplicate });
    for (const [tool, input] of [
      ['conflicts_workspaces', {}],
      ['conflicts_read', { workspace: a.bucket, conflictId, side: 'local' }],
      ['delete_files', { workspace: a.bucket, paths: ['private.txt'] }],
    ]) expect((await call(tool, input)).ok).toBe(false);
    expect(a.discovery.concat(a.calls)).toEqual([]);
  }, timeout);

  test('T12/T15: revoking the external transport before delivery withholds the page without closing the provider', async () => {
    const label = randomUUID();
    const a = await project('isolated', { label });
    const external = await connect(), internal = await connect({ builtin: a.bridge.builtin });
    const input = { workspace: a.bucket, conflictId, side: 'local' };
    const pending = a.holdPage();
    const read = external.call('conflicts_read', input);
    try {
      await pending.started.promise;
      a.disable();
      const response = await read;
      expect(response.ok).toBe(false);
      expect(JSON.stringify(response).includes(label)).toBe(false);
      expect((await external.call('conflicts_read', input)).ok).toBe(false);
    } finally { pending.gate.resolve(); }
    expect((await internal.call('conflicts_read', input)).content === label).toBe(true);
    await a.enable();
    expect((await external.call('conflicts_read', input)).content === label).toBe(true);
    expect(a.calls.map(c => c.channel)).toEqual(['external', 'builtin', 'external']);
  }, timeout);

  test('T46: obsolete registry and built-in launch formats cause a manual restart error with no legacy reads', async () => {
    const marker = randomUUID();
    const stateRoot = path.join(root, 'legacy');
    const workspace = path.join(root, 'old-project');
    const old = { version: 1, extensionVersion: '0.10.0', capability: marker, stateRoot,
      workspaces: [{ name: 'Old project', root: workspace, bucket: workspaceBucketId(workspace) }] };
    fs.mkdirSync(registry, { mode: 0o700 });
    const name = process.pid + '-' + randomUUID() + '.json';
    fs.writeFileSync(path.join(registry, name), JSON.stringify({ version: 1, configuration: old }), { mode: 0o600 });
    const { call } = await connect();
    const error = await call('conflicts_workspaces');
    expect(error).toMatchObject({ ok: false, status: 'blocked', error: { code: 'protocol_mismatch' } });
    expect(JSON.stringify(error).includes(marker)).toBe(false);
    const result = await promisify(execFile)(process.execPath, [server], {
      env: { ...isolated(), [MCP_CONFIG_ENV]: JSON.stringify(old) }, cwd: root, windowsHide: true, timeout: 5000,
    }).then(() => null, failure => failure);
    expect(result?.code).toBe(1);
    expect(result?.stderr).toContain('protocol_mismatch');
    expect(result?.stderr.includes(marker)).toBe(false);
    expect(result?.stdout).toBe('');
    expect(fs.existsSync(stateRoot)).toBe(false);
    expect(fs.existsSync(path.join(registry, name))).toBe(true);
  }, timeout);
});
