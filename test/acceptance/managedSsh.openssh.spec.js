'use strict';
const fs = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {AgentProtocol, utils} = require('ssh2');
const {once} = require('node:events');
const {loadLab} = require('./managedSshLab');
const SSHClient = require('../../src/core/remote-client/sshClient').default;
const {testSsh} = require('../../src/ssh/diagnostics');
const {prepareShell,closeShell} = require('../../src/ssh/shell');
const {TerminalOutput} = require('../../src/ssh/terminalOutput');

const suite = process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
const call = (obj, method, ...args) => new Promise((resolve,reject) =>
  obj[method](...args,(err,result)=>err ? reject(err) : resolve(result)));

async function run(client,command) {
  const ch = await client.exec(command);
  ch.resume();
  ch.stderr.resume();
  return (await once(ch,'close'))[0];
}

suite('Real OpenSSH lab, managed SSH', () => {
  const clients = new Set();
  let lab;
  beforeAll(() => { lab = loadLab(); });
  afterEach(() => {
    for (const client of clients) client.end();
    clients.clear();
  });
  async function connect(kind = 'full', patch = {}, auth = {}) {
    const option = {...lab.ssh(kind), ...patch};
    const client = new SSHClient(option);
    clients.add(client);
    await client.connectTransport(option, {...lab.auth,...auth});
    return client;
  }

  test('T03, T04, T06 hop without SFTP, separate endpoint prompt and a local encrypted final key', async () => {
    const requests = [];
    const ssh = await connect('hop', {hop:[{
      ...lab.ssh('noSftp'), password:undefined, port:lab.ports.noSftp,
      privateKeyPath:lab.file('encrypted'), passphrase:true,
    }]}, {requestSecret: async request => { requests.push(request); return lab.passphrase; }});
    expect(requests).toMatchObject([{kind:'passphrase',hopIndex:1,
      endpoint:{host:'127.0.0.1',port:lab.ports.noSftp,username:'lab'}}]);
    await expect(ssh.ensureSftp()).rejects.toMatchObject({code:'ssh_channel_unavailable'});
    expect(await run(ssh, 'php -v')).toBe(0);
  });

  test('T04 isolated local SSH agent signs for the selected user, no agent forwarding', async () => {
    const socket = process.platform === 'win32' ? '\\\\.\\pipe\\synclab-' + randomUUID() :
      path.join(os.tmpdir(),'sa-' + randomUUID());
    const key = utils.parseKey(lab.read('client'));
    let requests = 0;
    const sockets = new Set();
    const server = net.createServer(stream => {
      sockets.add(stream);
      stream.on('error', () => stream.destroy());
      stream.on('close', () => sockets.delete(stream));
      const protocol = new AgentProtocol(false);
      protocol.on('error', () => stream.destroy());
      protocol.on('identities', req => protocol.getIdentitiesReply(req,[key]));
      protocol.on('sign', (req, selected, data) => {
        if (!key.getPublicSSH().equals(selected.getPublicSSH())) return protocol.failureReply(req);
        requests++;
        protocol.signReply(req, key.sign(data));
      });
      stream.pipe(protocol).pipe(stream);
    });
    try {
      server.listen(socket);
      await once(server,'listening');
      const ssh = await connect('full',{password:undefined,agent:socket,agentForward:true});
      expect(requests).toBe(1);
      expect(await run(ssh,'test -z "$SSH_AUTH_SOCK"')).toBe(0);
    } finally {
      for (const peer of sockets) peer.destroy();
      await new Promise(resolve=>server.close(resolve));
      if (process.platform !== 'win32') await fs.rm(socket,{force:true});
    }
  });

  test('T05 rejects a changed jump or target key without requesting an alternative route', async () => {
    const hop = {...lab.ssh(),port:lab.ports.full};
    for (const target of [0,1]) {
      let count = 0;
      await expect(connect('hop',{hop},{verifyHostKey:async (...args) =>
        count++ !== target && lab.auth.verifyHostKey(...args)
      })).rejects.toMatchObject({failureId:'host-key.rejected'});
      expect(count).toBe(target+1);
    }
  });

  test.each([
    ['full',       'available',  'available',  'available',  'available'],
    ['single',     'available',  'available',  'available',  'available'],
    ['noForward',  'available',  'available',  'available',  'unavailable'],
    ['execOnly',   'unavailable','available',  'unavailable','available'],
    ['shellOnly',  'unavailable','unavailable','available',  'available'],
    ['noSftp',     'unavailable','available',  'available',  'available'],
    ['sftpOnly',   'available',  'unavailable','unavailable','unavailable'],
  ])('T06 independent diagnostics %s', async (kind,sftp,exec,shell,forwarding) => {
    const client = await connect(kind);
    const states = await testSsh(client, lab.cwd, lab.db());
    expect(states).toEqual({transport:'available', authentication:'available',hostKey:'available',
      sftp,exec,shell,forwarding,workingDirectory:shell==='available'?'available':'unknown'});
    expect(client.isClosed()).toBe(false);
  }, 20000);

  test('T07 distinguishes login directories and an unavailable path', async () => {
    const client = await connect('differentRoot');
    const sub = await client.ensureSftp();
    expect(await call(sub,'realpath','.')).toBe('/home/lab/remote/public');
    const shell = await client.shell(80,24);
    try {
      expect((await prepareShell(shell,lab.cwd)).ok).toBe(true);
      expect((await prepareShell(shell,lab.cwd + '/not-present')).ok).toBe(false);
    } finally { closeShell(shell); }
  });

  test('T32 no-CLI host can still open the database through direct-tcpip', async () => {
    const client = await connect('noCli');
    expect(await run(client, '! command -v mysql')).toBe(0);
    const {host, port} = lab.db();
    const channel = await client.forward(host,port);
    try {
      const first = once(channel,'data');
      channel.resume();
      const [packet] = await first;
      expect(packet.length).toBeGreaterThan(5);
      expect(packet[4]).toBe(10); // MySQL initial handshake protocol version
    } finally { closeShell(channel); }
  });

  test('T08 independent terminals, UTF-8, ANSI, window size, control keys, pager and PHP', async () => {
    const ssh = await connect();
    const [a,b,sftp] = await Promise.all([ssh.shell(80,24),ssh.shell(80,24),ssh.ensureSftp()]);
    expect((await prepareShell(a,lab.cwd)).ok).toBe(true);
    expect((await prepareShell(b,lab.cwd)).ok).toBe(true);
    const filter = new TerminalOutput();
    let output = '';
    b.on('data',bytes=>{output = (output + filter.write(bytes)).slice(-8192);});
    b.resume();
    async function waitFor(text) {
      for (let i=0;i<100 && !output.includes(text);i++) await new Promise(r=>setTimeout(r,25));
      expect(output.includes(text)).toBe(true);
    }
    const aClosed = once(a,'close');
    a.resume();
    a.write('\x04');
    await aClosed;
    b.setWindow(31,89,0,0);
    b.write("printf '\\033[31mрусский\\033[0m\\n'; stty size\r");
    await waitFor('31 89');
    expect(output.includes('\x1b[31mрусский\x1b[0m')).toBe(true);
    b.write('sleep 10\r');
    await new Promise(r=>setTimeout(r,120));
    b.write('\x03');
    b.write('less index.php\r');
    await waitFor('demo');
    b.write('q');
    b.write('pwd\r');
    await waitFor(lab.cwd);
    expect((await call(sftp,'stat',lab.cwd+'/index.php')).size).toBeGreaterThan(0);
    expect(await run(ssh,'php -l '+lab.cwd+'/index.php')).toBe(0);
    closeShell(b);
  }, 20000);

  test('T50 a busy descriptor cannot be evicted, an idle channel can be released without a new login', async () => {
    const connects=jest.spyOn(require('ssh2').Client.prototype,'connect');
    try {
      const ssh = await connect('single');
      const firstSocket=ssh._client._sock;
      const [first,again] = await Promise.all([ssh.ensureSftp(),ssh.ensureSftp()]);
      expect(first).toBe(again);
      const fd = await call(first,'open',lab.cwd+'/index.php','r');
      expect(ssh.releaseIdleSftp()).toBe(false);
      await expect(ssh.exec('pwd')).rejects.toMatchObject({code:'ssh_channel_unavailable',
        message:expect.stringMatching(/MaxSessions.*SFTP.*Close an unused channel/)});
      expect((await call(first,'fstat',fd)).size).toBeGreaterThan(0);
      await call(first,'close',fd);
      expect(await run(ssh,'pwd')).toBe(0);
      expect(ssh.hasSftp).toBe(false);
      expect(await ssh.ensureSftp()).not.toBe(first);
      expect(ssh._client._sock).toBe(firstSocket);
      expect(connects).toHaveBeenCalledTimes(1);
    } finally {connects.mockRestore();}
  });

  test.each([[true,222],[1,127],[148,148],[false,230]])('T02 limitOpenFilesOnRemote %s', async (limit,n) => {
    const ssh = await connect('full',{limitOpenFilesOnRemote:limit});
    const sftp = await ssh.ensureSftp();
    const target = lab.cwd + '/index.php';
    const handles = await Promise.all(Array.from({length:n},()=>call(sftp,'open',target,'r')));
    let ready = false;
    const next = call(sftp,'open',target,'r').then(handle=>{ready=true;return handle;});
    if (limit===false) await next;
    expect(ready).toBe(limit===false);
    await call(sftp,'close',handles.pop());
    handles.push(await next);
    await Promise.all(handles.map(handle=>call(sftp,'close',handle)));
    await expect(call(sftp,'open',target+'.missing','r')).rejects.toBeDefined();
    expect(ssh.releaseIdleSftp()).toBe(true);
  }, 15000);
});
