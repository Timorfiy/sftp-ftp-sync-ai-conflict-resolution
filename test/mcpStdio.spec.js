const { spawnSync } = require('node:child_process');
const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode', () => require('./fixtures/liveConflict').editor());
const { canonical, liveFixture } = require('./fixtures/liveConflict');
const { RedactionScope } = require('../src/security/redaction');
const { markConflictFailed, markConflictUploading } = require('../src/fileHandlers/transfer/conflictBridge');
const { MCP_CONFIG_ENV } = require('../src/mcp/conflictContract');

const serverFile = process.env.SFTP_TEST_SERVER || path.join(__dirname, '..', 'dist', 'mcp-server.js');
const launch = settings => ({ [MCP_CONFIG_ENV]: JSON.stringify(settings) });

describe('bundled stdio MCP server connected to the Extension Host', () => {
  let data;
  let clients;
  beforeEach(() => { data = undefined; clients = []; });
  afterEach(async () => {
    await Promise.allSettled(clients.map(client => client.close()));
    if (data) await data.close();
  });

  async function connect() {
    const transport = new StdioClientTransport({
      command: process.execPath, args: [serverFile], stderr: 'pipe',
      env: { ...launch(data.bridge.ipc.builtin), USERPROFILE: data.root, HOME: data.root },
    });
    const client = new Client({ name: 'scripted-test-client', version: '1.0.0' });
    clients.push(client);
    await client.connect(transport);
    const call = async (name, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.structuredContent).toBeDefined();
      expect(result.content).toHaveLength(1);
      expect(JSON.parse(result.content[0].text)).toEqual(result.structuredContent);
      expect(result.isError === true).toBe(result.structuredContent.ok === false && result.structuredContent.terminal !== false);
      return result.structuredContent;
    };
    return { client, call };
  }

  test('reports 36 canonical tools, serves exact pages and never returns raw conflict failures', async () => {
    data = await liveFixture({ remote: 'remote', local: 'local' });
    const { client, call } = await connect();
    expect(client.getInstructions()).toContain('conflicts_list');
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(36);
    expect(tools.map(tool => tool.name).sort()).toEqual([...canonical].sort());
    const listed = await call('conflicts_list');
    expect(listed.conflicts).toMatchObject([{
      conflictId: data.conflictId, workspaceName: 'Fixture', path: 'site/index.txt',
    }]);
    const read = await call('conflicts_read', { conflictId: data.conflictId, side: 'remote' });
    expect(read.content).toBe('remote');
    const canary = randomUUID();
    const scope = new RedactionScope();
    try {
      scope.register(canary);
      const ref = await markConflictUploading(data.session);
      await markConflictFailed(ref, new Error('Upload failed with ' + canary));
    } finally { scope.dispose(); }
    const report = JSON.parse(await fs.readFile(data.reportFile, 'utf8'));
    expect(report.result.error).toBe('Upload failed with [REDACTED]');
    const failed = await call('conflicts_get', { conflictId: data.conflictId });
    expect(failed.status).toBe('failed');
    expect(failed.result.error).toBeTruthy();
    expect(JSON.stringify(failed).includes(canary)).toBe(false);
    expect(JSON.stringify(failed)).not.toContain(JSON.stringify(data.root).slice(1, -1));
  }, 20000);

  test('two stdio exchanges share file policy, not the candidate, cancellation or output', async () => {
    data = await liveFixture({ remote: 'server\n', local: 'local\n' });
    const [one, two] = await Promise.all([connect(), connect()]);
    const ref = { conflictId: data.conflictId };
    const first = await one.call('conflicts_read', { ...ref, side: 'local' });
    const second = await two.call('conflicts_read', { ...ref, side: 'remote' });
    expect(first.content).toBe('local\n');
    expect(second.content).toBe('server\n');
    const request = { ...ref, expectedRevision: first.revision, requestId: randomUUID(),
      expectedLocalSha256: first.sha256, content: first.content + second.content };
    const merged = await one.call('conflicts_submit_local', request);
    expect(merged).toMatchObject({ ok: true, accepted: true, revision: 2, requestId: request.requestId });
    expect((await one.call('conflicts_submit_local', request)).operationId).toBe(merged.operationId);
    expect((await two.call('conflicts_list')).conflicts).toEqual([]);
    const cancel = { ...ref, expectedRevision: merged.revision, action: 'cancel' };
    expect((await two.call('conflicts_resolve', cancel)).error.code).toBe('not_found');
    expect((await two.call('conflicts_read', { ...ref, side: 'local' })).error.code).toBe('not_found');
    const decision = await one.call('conflicts_resolve', cancel);
    expect(decision.accepted).toBe(true);
    expect(await one.call('conflicts_wait', { ...ref, expectedRevision: decision.revision }))
      .toMatchObject({ ok: true, status: 'cancelled', terminal: true });
    expect(await fs.readFile(data.localFile, 'utf8')).toBe(request.content);
    expect(await fs.readFile(data.reportFile, 'utf8')).not.toContain('local\\nserver');
    const files = await fs.readdir(data.directory);
    expect(files).not.toContain('requests');
    expect(files).not.toContain('responses');
  }, 20000);

  test.each(['malformed', 'version-1'])('%s launch data is rejected without echoing capability material', kind => {
    const canary = randomUUID();
    const obsolete = { version: 1, capability: canary, workspaces: [], stateRoot: 'untrusted' };
    const env = kind === 'malformed' ? { [MCP_CONFIG_ENV]: '{"capability":"' + canary + '",bad' } : launch(obsolete);
    const result = spawnSync(process.execPath, [serverFile], {
      env, encoding: 'utf8', timeout: 10000, windowsHide: true,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('MCP launch configuration is invalid');
    expect(result.stderr).toContain('protocol_mismatch');
    expect((result.stdout + result.stderr).includes(canary)).toBe(false);
  });
});
