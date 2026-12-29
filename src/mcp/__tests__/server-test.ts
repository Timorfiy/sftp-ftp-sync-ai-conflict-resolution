import * as fs from 'fs/promises';
import * as path from 'path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createConflictMcpServer } from '../server';
import { MAX_CANDIDATE_BYTES, MAX_DIFF_BYTES_PER_SIDE, MAX_READ_BYTES } from '../conflictContract';

import { editor, liveFixture, canonical } from '../../../test/fixtures/liveConflict';

jest.mock('vscode', () => editor());

async function fixture(options = {}) {
  const data = await liveFixture(options);
  const server = createConflictMcpServer(data.bridge.ipc.builtin, 'Inspect, prepare, resolve, and wait.');
  const client = new Client({ name: 'fixture-client', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const close = async () => {
    await Promise.allSettled([client.close(), server.close()]);
    await data.close();
  };
  try { await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]); }
  catch (error) { await close(); throw error; }
  const call = async (name: string, input: Record<string, unknown> = {}) => {
    const args = ['conflicts_list', 'conflicts_workspaces'].includes(name)
      ? input : { conflictId: data.conflictId, ...input };
    const response = await client.callTool({ name, arguments: args });
    const output = response.structuredContent as Record<string, any>;
    expect(output).toBeDefined();
    const text = response.content as { type: string; text: string }[];
    expect(JSON.parse(text[0].text)).toEqual(output);
    expect(response.isError === true).toBe(!output.ok && output.terminal !== false);
    return output;
  };
  return { ...data, client, call, close };
}

async function linkOutside(dir: string, outside: string) {
  await fs.mkdir(outside);
  await fs.rename(dir, dir + '.original');
  await fs.symlink(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
}

function noPrivatePath(result: unknown, root: string) {
  expect(JSON.stringify(result)).not.toContain(JSON.stringify(root).slice(1, -1));
}

describe('conflict MCP server and authenticated live host', () => {
  test('publishes English instructions, all 15 legacy tools and the other 21 schemas', async () => {
    const data = await fixture();
    try {
      expect(data.client.getInstructions()).toContain('Inspect, prepare, resolve, and wait.');
      const { tools } = await data.client.listTools();
      expect(tools).toHaveLength(36);
      expect(tools.map((tool: any) => tool.name).sort()).toEqual([...canonical].sort());
      expect(tools.every((tool: any) => tool.inputSchema.type === 'object')).toBe(true);
    } finally { await data.close(); }
  });

  test('lists, gets, reads and diffs exact content through the host without leaking storage paths', async () => {
    const data = await fixture();
    try {
      const list = await data.call('conflicts_list');
      expect(list.conflicts).toMatchObject([{
        conflictId: data.conflictId, workspaceName: 'Fixture', path: 'site/index.txt', status: 'pending',
      }]);
      const workspace = data.bridge.bucket;
      const record = await data.call('conflicts_get', { workspace: data.workspace });
      expect(record.workspace).toBe(workspace);
      const read = await data.call('conflicts_read', { workspace, side: 'remote', maxBytes: 64 });
      expect(read).toMatchObject({ ok: true, content: 'remote line\n', truncated: false });
      const diff = await data.call('conflicts_diff', { workspace });
      expect(diff.diff).toContain('-remote line');
      expect(diff.diff).toContain('+local line');
      noPrivatePath({ list, read, diff }, data.root);
    } finally { await data.close(); }
  });

  test('a disk-only record is never authorized; interrupted replacement and a non-file report remain distinct', async () => {
    const data = await fixture();
    try {
      const extra = path.join(path.dirname(data.directory), 'unpublished');
      await fs.mkdir(extra);
      await fs.copyFile(data.reportFile, path.join(extra, 'conflict.json'));
      expect((await data.call('conflicts_list')).conflicts).toHaveLength(1);
      expect((await data.call('conflicts_get', { conflictId: 'unpublished' })).error.code).toBe('not_found');
      const previous = data.reportFile + '.previous';
      await fs.rename(data.reportFile, previous);
      expect(await data.call('conflicts_list')).toEqual({ ok: true, conflicts: [] });
      await fs.mkdir(data.reportFile);
      const invalid = await data.call('conflicts_list');
      expect(invalid.error.code).toBe('invalid_record');
      noPrivatePath(invalid, data.storage);
    } finally { await data.close(); }
  });

  test('T14 multi-root selects by workspace before conflict ID and never searches another root', async () => {
    const data = await fixture({ second: true });
    try {
      const { workspaces } = await data.call('conflicts_workspaces');
      expect(workspaces).toHaveLength(2);
      const [first, second] = workspaces;
      expect(first.bucket).not.toBe(second.bucket);
      expect((await data.call('conflicts_get')).error.code).toBe('ambiguous_workspace');
      expect((await data.call('conflicts_get', { conflictId: 'missing' })).error.code).toBe('ambiguous_workspace');
      expect((await data.call('conflicts_get', { workspace: first.bucket, conflictId: 'missing' })).error.code).toBe('not_found');
      expect(await data.call('conflicts_get', { workspace: first.bucket })).toMatchObject({
        ok: true, workspace: first.bucket, workspaceName: 'Fixture', conflictId: data.conflictId,
      });
      const forged = path.join(data.other, 'conflict.json');
      await fs.copyFile(data.reportFile, forged);
      expect((await data.call('conflicts_get', { workspace: second.bucket })).error.code).toBe('connection_required');
      expect((await data.call('conflicts_get', { workspace: second.bucket,
        connectionId: first.connections[0].connectionId })).error.code).toBe('wrong_connection');
      const outside = path.join(data.root, 'outside-report');
      await linkOutside(data.directory, outside);
      await fs.copyFile(path.join(data.directory + '.original', 'conflict.json'), path.join(outside, 'conflict.json'));
      const unsafe = await data.call('conflicts_get', { workspace: first.bucket });
      expect(unsafe.error.code).toBe('invalid_record');
      noPrivatePath(unsafe, outside);
    } finally { await data.close(); }
  });

  test('reads UTF-8 safely across byte boundaries and preserves sequential offsets', async () => {
    const text = 'a'.repeat(MAX_READ_BYTES - 1) + '€\n';
    const data = await fixture({ remote: text });
    try {
      const first = await data.call('conflicts_read', { side: 'remote' });
      expect(first).toMatchObject({ offset: 0, bytesRead: MAX_READ_BYTES - 1, nextOffset: MAX_READ_BYTES - 1, truncated: true });
      const second = await data.call('conflicts_read', { side: 'remote', offset: first.nextOffset });
      expect(first.content + second.content).toBe(text);
      expect(second).toMatchObject({ offset: MAX_READ_BYTES - 1, content: '€\n', nextOffset: null, truncated: false });
      const inside = await data.call('conflicts_read', { side: 'remote', offset: MAX_READ_BYTES, maxBytes: 4 });
      expect(inside).toMatchObject({ requestedOffset: MAX_READ_BYTES, offset: MAX_READ_BYTES - 1, bytesRead: 4, content: '€\n' });
    } finally { await data.close(); }
  });

  test('diff truncation does not classify split UTF-8 as binary', async () => {
    const text = 'a\n'.repeat(Math.floor((MAX_DIFF_BYTES_PER_SIDE - 1) / 2)) + 'a€\n';
    const data = await fixture({ remote: text, local: text });
    try {
      expect(await data.call('conflicts_diff')).toMatchObject({ ok: true, truncated: true });
    } finally { await data.close(); }
  });

  test('rejects traversal, binary and modified snapshots; stale waits report the current revision', async () => {
    const data = await fixture();
    try {
      const local = await data.call('conflicts_read', { side: 'local' });
      const ack = await data.call('conflicts_acknowledge_local', { expectedLocalSha256: local.sha256, expectedRevision: local.revision });
      expect(ack).toMatchObject({ ok: true, revision: 2 });
      expect(await data.call('conflicts_wait', { expectedRevision: 1, timeoutSeconds: 1 })).toMatchObject({
        ok: true, terminal: false, stale: true, revision: 2,
      });
      for (const payload of [Buffer.from([0, 1, 2, 3]), Buffer.from([0xc3, 0x28])]) {
        await fs.writeFile(data.remoteSnapshot, payload);
        expect((await data.call('conflicts_read', { side: 'remote' })).error.code).toBe('binary_content');
      }
      await fs.writeFile(data.remoteSnapshot, 'other text');
      expect((await data.call('conflicts_read', { side: 'remote' })).error.code).toBe('invalid_record');
      expect((await data.call('conflicts_get', { conflictId: '../outside' })).error.code).toBe('invalid_request');
    } finally { await data.close(); }
  });

  test.each(['local', 'remote'])('rejects ancestor links for %s content before every entry point', async side => {
    const data = await fixture();
    try {
      const outside = path.join(data.root, 'outside');
      await linkOutside(side === 'local' ? path.dirname(data.localFile) : data.directory, outside);
      await fs.writeFile(path.join(outside, side === 'local' ? 'index.txt' : 'remote.txt'), 'outside-secret');
      for (const name of ['conflicts_get', 'conflicts_read', 'conflicts_diff']) {
        const denied = await data.call(name, name === 'conflicts_read' ? { side } : {});
        expect(['invalid_record', 'unsupported_file']).toContain(denied.error.code);
        expect(JSON.stringify(denied)).not.toContain('outside-secret');
        noPrivatePath(denied, outside);
      }
    } finally { await data.close(); }
  });

  test('rejects unavailable snapshots, wrong workspace, oversized input and terminal mutation', async () => {
    const data = await fixture({ missing: true });
    try {
      expect((await data.call('conflicts_get', { workspace: 'b'.repeat(64) })).error.code).toBe('wrong_workspace');
      const oversized = await data.call('conflicts_submit_local', { expectedRevision: 1,
        expectedLocalSha256: data.session.record.local.sha256, content: 'x'.repeat(MAX_CANDIDATE_BYTES + 1) });
      expect(oversized.ok).toBe(false);
      const unavailable = await data.call('conflicts_diff');
      expect(unavailable.error.code).toBe('snapshot_unavailable');
      noPrivatePath(unavailable, data.storage);
      const cancel = { expectedRevision: 1, action: 'cancel' };
      expect((await data.call('conflicts_resolve', cancel)).status).toBe('cancelled');
      expect((await data.call('conflicts_resolve', cancel)).error.code).toBe('terminal_conflict');
      const names = await fs.readdir(data.directory);
      expect(names).not.toContain('requests');
      expect(names).not.toContain('responses');
    } finally { await data.close(); }
  });
});
