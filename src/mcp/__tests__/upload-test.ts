let mockService: any;
jest.mock('vscode', () => ({
  workspace:{isTrusted:true,textDocuments:[],getConfiguration:()=>({get:(key,fallback)=>key==='enabled'?true:fallback})},
  window:{createStatusBarItem:()=>({show(){},hide(){}}),createOutputChannel:()=>({appendLine(){}})},
  EventEmitter:class {fire(){}event(){}},
  Uri:{file:file=>({scheme:'file',fsPath:file})},StatusBarAlignment:{Left:1},
  commands:{executeCommand:()=>Promise.resolve()},
}));
jest.mock('../../modules/serviceManager',()=>({getFileService:()=>mockService}));
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConflictMcpServer } from '../server';
import FileService from '../../core/fileService';
import { Link } from '../ipc';
import { serve } from '../../../test/fixtures/mcpHost';

describe('explicit MCP uploads through the live extension bridge', () => {
  let root: string;
  let config: {root:string;bucket:string;key:string};
  let client: Client;
  let bridge: Awaited<ReturnType<typeof serve>>;
  let run: jest.Mock;
  let release: (() => void) | undefined;

  beforeEach(async () => {
    root = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'sftp-mcp-upload-'));
    const workspace = path.join(root, 'workspace');
    await fs.promises.mkdir(workspace);
    await fs.promises.writeFile(path.join(workspace, 'first.txt'), 'first');
    await fs.promises.writeFile(path.join(workspace, 'second.txt'), 'second');
    mockService = new FileService(workspace,workspace,{
      host:'127.0.0.1',protocol:'ftp',username:'fixture',remotePath:'/site',
    } as any);
    run = jest.fn(async () => ({ status: 'uploaded' }));
    bridge = await serve({service:mockService,storage:path.join(root,'state'),handlers:{upload:run}});
    config = {root:workspace,bucket:bridge.bucket,key:bridge.ipc.builtin.key};
    const server = createConflictMcpServer(bridge.ipc.builtin, 'Upload saved files.');
    client = new Client({ name: 'upload-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  });
  afterEach(async () => {
    release?.(); release = undefined;
    await bridge.dispose();
    await client.close();

    await fs.promises.rm(root, { recursive: true, force: true });
  });
  async function call(name: string, args: Record<string, unknown> = {}) {
    const result = await client.callTool({ name, arguments: { workspace: config.bucket, ...args } });
    return result.structuredContent as any;
  }

  test('uploads saved paths once, removes duplicate paths and keeps results compact', async () => {
    const result = await call('upload_files', { paths: ['first.txt', path.join(config.root, 'first.txt'), 'second.txt'] });
    expect(result).toMatchObject({ ok: true, terminal: true, uploaded: 2, total: 2, files: [] });
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0].slice(0, 2)).toEqual([config.root, path.join(config.root, 'first.txt')]);
    expect(JSON.stringify(result)).not.toContain(config.key);
    expect(await call('uploads_wait', { operationId: result.operationId })).toEqual(result);
  });
  test.each(['../outside.txt', '.', 'missing.txt'])('rejects unsafe or non-file path %s before submitting any upload', async file => {
    await fs.promises.writeFile(path.join(root, 'outside.txt'), 'outside');
    const result = await call('upload_files', { paths: ['first.txt', file] });
    expect(result).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
    expect(run).not.toHaveBeenCalled();
  });
  test('refuses symlinked files and directory junctions', async () => {
    const outside = path.join(root, 'outside');
    await fs.promises.mkdir(outside);
    await fs.promises.writeFile(path.join(outside, 'secret.txt'), 'secret');
    await fs.promises.symlink(outside, path.join(config.root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir');
    expect(await call('upload_files', { paths: ['linked/secret.txt'] })).toMatchObject({ ok: false, error: { code: 'invalid_path' } });
    expect(run).not.toHaveBeenCalled();
  });
  test('returns partial failure, exclusions and warnings without claiming all files uploaded', async () => {
    run.mockImplementationOnce(async () => ({ status: 'skipped', message: 'Excluded.' }))
      .mockImplementationOnce(async () => { throw new Error('Network failure'); });
    const result = await call('upload_files', { paths: ['first.txt', 'second.txt'] });
    expect(result).toMatchObject({ terminal: true, uploaded: 0, files: [
      { path: 'first.txt', status: 'skipped' }, { path: 'second.txt', status: 'failed', message: expect.stringContaining('Review Activity') },
    ] });
    run.mockResolvedValueOnce({ status: 'uploaded', warnings: ['Backup unavailable.'] });
    const warning = await call('upload_files', { paths: ['first.txt'] });
    expect(warning.files).toEqual([{ path: 'first.txt', status: 'uploaded', warnings: ['Backup unavailable.'] }]);
  });
  test('returns conflict immediately, keeps the operation live and waits for its eventual upload', async () => {
    run.mockImplementationOnce(async (_workspace, _file, update) => {
      await update({ status: 'conflict', conflictId: 'pending-conflict', revision: 1 });
      await new Promise<void>(resolve => { release = resolve; });
      return { status: 'uploaded' };
    });
    const result = await call('upload_files', { paths: ['first.txt', 'second.txt'] });
    expect(result).toMatchObject({ terminal: false, uploaded: 0, files: [
      { path: 'first.txt', status: 'conflict', conflictId: 'pending-conflict', revision: 1 },
      { path: 'second.txt', status: 'pending' },
    ] });
    release!();
    expect(await call('uploads_wait', { operationId: result.operationId })).toMatchObject({ terminal: true, uploaded: 2, files: [] });
  });
  test('timeout returns an operation ID and wait does not resubmit the file', async () => {
    run.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { release = resolve; });
      return { status: 'uploaded' };
    });
    const result = await call('upload_files', { paths: ['first.txt'], timeoutSeconds: 1 });
    expect(result).toMatchObject({ terminal: false, timedOut: true, uploaded: 0 });
    release!();
    expect(await call('uploads_wait', { operationId: result.operationId })).toMatchObject({ terminal: true, uploaded: 1 });
    expect(run).toHaveBeenCalledTimes(1);
  });
  test('workspace selection cannot upload to or read results from another project', async () => {
    expect(await call('upload_files', { workspace: path.join(root, 'other'), paths: ['first.txt'] })).toMatchObject({ ok: false, error: { code: 'wrong_workspace' } });
    expect(run).not.toHaveBeenCalled();
  });
  test('bridge denies an unrelated key and validates paths independently', async () => {
    const link = new Link({...bridge.ipc.builtin,key:'c'.repeat(64)},'builtin',()=>undefined);
    try {
      await expect(link.request('upload_files',{workspace:config.bucket,paths:['first.txt']})).rejects.toThrow();
      expect(await call('upload_files',{paths:['../outside']})).toMatchObject({ok:false,error:{code:'invalid_path'}});
      expect(run).not.toHaveBeenCalled();
    } finally { link.close(); }
  });
  test('does not fall back when the exchange is unavailable', async () => {
    bridge.ipc.close();
    expect(await call('upload_files', { paths: ['first.txt'] })).toMatchObject({ok:false,error:{code:'session_revoked'}});
    expect(run).not.toHaveBeenCalled();
  });
});
