const { execFile } = require('node:child_process');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { promisify } = require('node:util');
const { Link, listen, pipeName, VERSION } = require('../src/mcp/ipc');
const { OperationError } = require('../src/mcp/operationContext');
const { MAX_IPC } = require('../src/mcp/tools');

const nonce = () => randomBytes(32).toString('hex');
const wait = () => {
  let release;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, release };
};

describe('managed IPC on the operating system transport', () => {
  const handles = new Set();
  const connect = (launch, channel = 'builtin') => {
    const link = new Link(launch, channel, () => handles.delete(link));
    handles.add(link);
    return link;
  };
  const host = async (...args) => {
    const server = await listen(...args);
    handles.add(server);
    return server;
  };
  afterEach(() => {
    for (const handle of handles) handle.close();
    handles.clear();
  });

  // Exercise the real protocol boundary without a client key. Never send
  // workspace data or use an address from the user's editor installation.
  function untrustedFrame(server, frame) {
    return new Promise((resolve, reject) => {
      const socket = net.connect(pipeName(server.address.instance));
      const bytes = [];
      const timer = setTimeout(() => { socket.destroy(); reject(Error('Unexpected open IPC socket')); }, 3500);
      socket.once('connect', () => socket.write(frame));
      socket.on('data', chunk => bytes.push(chunk));
      socket.on('error', error => { if (!['EPIPE', 'ECONNRESET'].includes(error.code)) reject(error); });
      socket.once('close', () => { clearTimeout(timer); resolve(Buffer.concat(bytes).toString('utf8')); });
    });
  }

  test('T15: the private Unix directory or Windows pipe ACL limits who may issue commands', async () => {
    const service = await host(jest.fn());
    const address = pipeName(service.address.instance);
    expect(() => pipeName('../not-an-instance')).toThrow();
    if (process.platform !== 'win32') {
      const parent = fs.lstatSync(path.dirname(address));
      expect(parent.isDirectory()).toBe(true);
      expect(parent.uid).toBe(process.getuid());
      expect(parent.mode & 0o777).toBe(0o700);
      expect(fs.statSync(address).isSocket()).toBe(true);
      expect(Buffer.byteLength(address)).toBeLessThanOrEqual(100);
      return;
    }
    // A default Windows ACL can include read-only access. This check is for
    // write/create/control rights; responses still require the authenticated
    // per-connection exchange tested below.
    const script = [
      "$ErrorActionPreference='Stop'",
      "$stream=[IO.Pipes.NamedPipeClientStream]::new('.', $env:SFTP_TEST_PIPE, [IO.Pipes.PipeDirection]::InOut)",
      'try { $stream.Connect(3000)',
      '$owner=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value',
      '$rules=$stream.GetAccessControl().GetAccessRules($true,$true,[Security.Principal.SecurityIdentifier])',
      '$trusted=@($owner, "S-1-5-18", "S-1-5-32-544")',
      '$writes=@($rules | Where-Object { $_.AccessControlType -eq "Allow" -and ([int]$_.PipeAccessRights -band 0xD0116) })',
      '[pscustomobject]@{owner=@($writes | Where-Object { $_.IdentityReference.Value -eq $owner }).Count; other=@($writes | Where-Object { $_.IdentityReference.Value -notin $trusted }).Count} | ConvertTo-Json -Compress',
      '} finally { $stream.Dispose() }',
    ].join('; ');
    const result = await promisify(execFile)('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { env: { ...process.env, SFTP_TEST_PIPE: path.win32.basename(address) }, windowsHide: true, timeout: 8500 });
    const acl = JSON.parse(result.stdout);
    expect(acl.owner).toBeGreaterThan(0);
    expect(acl.other).toBe(0);
  }, 12000);

  test('T15/T46: copied discovery data, old protocol and a different instance cannot invoke a tool', async () => {
    const marker = randomUUID();
    const invoke = jest.fn(async () => ({ data: { ok: true, content: marker } }));
    const mismatch = jest.fn();
    const service = await host(invoke, mismatch);
    service.external(true);
    expect(Object.keys(service.address).sort()).toEqual(['instance', 'version']);
    expect(() => connect(service.address, 'external')).toThrow();
    const external = connect({ ...service.address, key: nonce() }, 'external');
    await expect(external.request('conflicts_workspaces', {})).rejects.toMatchObject({ code: 'session_revoked' });
    const hello = { ...service.address, channel: 'external', client: nonce() };
    for (const message of [
      { version: 1, capability: nonce(), workspaces: [] },
      { ...hello, version: VERSION + 1 },
      { ...hello, instance: randomUUID() },
      { ...hello, owner: randomUUID() },
      { ...service.address, sequence: 1, name: 'conflicts_workspaces', input: {} },
    ]) {
      const response = await untrustedFrame(service, JSON.stringify(message) + '\n');
      expect(response.includes(marker)).toBe(false);
      expect(JSON.parse(response)).toMatchObject({
        ok: false, status: 'blocked', terminal: true, error: { code: 'protocol_mismatch' },
      });
    }
    expect(mismatch).toHaveBeenCalledTimes(5);
    expect(invoke).not.toHaveBeenCalled();
  });

  test('T14: stable ownership inside one exchange, distinct owners across two clients, channels and reconnects', async () => {
    const calls = [];
    const service = await host(async exchange => {
      calls.push({ owner: exchange.owner, channel: exchange.channel });
      return { data: { ok: true, workspaces: [] } };
    });
    const launch = { ...service.address, key: service.external(true) };
    const first = connect(launch, 'external');
    await first.request('conflicts_workspaces', {});
    await first.request('conflicts_workspaces', {});
    await connect(launch, 'external').request('conflicts_workspaces', {});
    await connect(service.builtin).request('conflicts_workspaces', {});
    first.close();
    await connect(launch, 'external').request('conflicts_workspaces', {});
    expect(calls[0]).toEqual(calls[1]);
    expect(new Set(calls.map(x => x.owner)).size).toBe(4);
    expect(calls.map(x => x.channel)).toEqual(['external', 'external', 'external', 'builtin', 'external']);
    await expect(connect(service.builtin, 'external').request('conflicts_workspaces', {})).rejects.toThrow();
    await expect(connect(launch, 'builtin').request('conflicts_workspaces', {})).rejects.toThrow();
    expect(calls).toHaveLength(5);
  });

  test('T12/T15: revocation interrupts an in-flight page, rotates the external key and leaves built-in access intact', async () => {
    const started = wait(), gate = wait();
    let externalCalls = 0;
    const service = await host(async exchange => {
      if (exchange.channel === 'external' && ++externalCalls === 1) {
        started.release(exchange.signal);
        await gate.promise;
      }
      return { data: { ok: true, content: 'synthetic page' } };
    });
    const internal = connect(service.builtin);
    const previous = { ...service.address, key: service.external(true) };
    const client = connect(previous, 'external');
    const page = client.request('remote_read', { workspace: 'bucket', path: 'report.txt' });
    const signal = await started.promise;
    const revoked = new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    const refused = expect(page).rejects.toMatchObject({ code: 'session_revoked' });
    try {
      service.external(false);
      await Promise.all([refused, revoked]);
      expect(signal.aborted).toBe(true);
    } finally { gate.release(); }
    const next = { ...service.address, key: service.external(true) };
    await expect(connect(previous, 'external').request('conflicts_workspaces', {})).rejects.toThrow();
    expect((await internal.request('conflicts_workspaces', {})).ok).toBe(true);
    expect((await connect(next, 'external').request('conflicts_workspaces', {})).ok).toBe(true);
    expect(externalCalls).toBe(2);
  });

  test('T15: check the final delivery again and withhold late output even on a still-live socket', async () => {
    const privateText = randomUUID();
    const check = jest.fn(() => { throw new OperationError('session_revoked', 'Access changed.', 'blocked'); });
    const service = await host(async (_owner, name) => {
      if (name === 'conflicts_diff') throw new Error(privateText);
      return { data: { ok: true, content: privateText }, check };
    });
    const client = connect(service.builtin);
    const page = await client.request('remote_read', { workspace: 'bucket', path: 'report.txt' });
    expect(check).toHaveBeenCalledTimes(1);
    expect(page).toMatchObject({ ok: false, error: { code: 'session_revoked' } });
    const error = await client.request('conflicts_diff', { conflictId: 'example' });
    expect(error).toMatchObject({ ok: false, error: { code: 'unavailable' } });
    expect(JSON.stringify([page, error]).includes(privateText)).toBe(false);
  });

  test('invalid input, oversized frames and malformed UTF-8 stop at the IPC boundary', async () => {
    const invoke = jest.fn(async () => ({ data: { ok: true } }));
    const service = await host(invoke);
    expect(await untrustedFrame(service, Buffer.alloc(2049, 32))).toBe('');
    expect(await untrustedFrame(service, Buffer.from([0x7b, 0xff, 0x7d, 10]))).toBe('');
    const client = connect(service.builtin);
    const oversized = { configuration: { name: 'a'.repeat(MAX_IPC) } };
    await expect(client.request('validate_configuration', oversized)).rejects.toMatchObject({ code: 'message_too_large' });
    for (const [name, params] of [
      ['conflicts_list', { owner: randomUUID() }], ['remote_stat', { workspace: 'bucket', path: 'x', user: 'other' }],
      ['ssh_exec', { workspace: 'bucket', command: 'synthetic only', action: 'invalid' }],
      ['db_wait', { workspace: 'bucket', operationId: randomUUID(), agent: 'other' }],
    ]) {
      const response = await client.request(name, params);
      expect(response).toMatchObject({ ok: false, terminal: true, error: { code: 'invalid_request' } });
    }
    expect(invoke).not.toHaveBeenCalled();
    await expect(client.request('conflicts_workspaces', {})).resolves.toEqual({ ok: true });
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  test('bounded pending calls refuse excess work without starving another client', async () => {
    const gate = wait();
    let calls = 0;
    const service = await host(async (_exchange, name) => {
      if (name === 'conflicts_list') {
        calls++;
        await gate.promise;
      }
      return { data: { ok: true } };
    });
    const client = connect(service.builtin);
    const pending = Array.from({ length: 48 }, () => client.request('conflicts_list', {}));
    try {
      await expect(client.request('conflicts_list', {})).rejects.toMatchObject({ code: 'busy' });
      await expect(connect(service.builtin).request('conflicts_workspaces', {})).resolves.toEqual({ ok: true });
    } finally {
      gate.release();
      await Promise.all(pending);
    }
    expect(calls).toBe(48);
  });
});
