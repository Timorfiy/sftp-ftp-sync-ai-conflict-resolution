'use strict';
const {EventEmitter, once} = require('node:events');
const {randomBytes} = require('node:crypto');
const net = require('node:net');
const {Server, utils} = require('ssh2');
const startSftp = require('../fixtures/sftpServer');
const SSHClient = require('../../src/core/remote-client/sshClient').default;
const {SftpSession} = require('../../src/ssh/sftpSession');
const {changeDirectory} = require('../../src/ssh/shell');
const {TerminalOutput} = require('../../src/ssh/terminalOutput');
const {inScope} = require('../../src/access/scope');
const {withFileDispatch} = require('../../src/core/fs/dispatch');

const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
const auth = {verifyHostKey:async()=>true,requestSecret:async()=>undefined};
const call = (obj, method, ...args) => new Promise((resolve,reject) =>
  obj[method](...args,(err,result)=>err ? reject(err) : resolve(result)));

async function listen(server) {
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return {host:'127.0.0.1',port:server.address().port,username:'lab',connectTimeout:2000};
}

async function keyboard() {
  const otp = randomBytes(8).toString('hex');
  const password = randomBytes(24).toString('hex');
  let accepted = false;
  const peers = new Set();
  const server = new Server({hostKeys:[utils.generateKeyPairSync('ed25519').private]}, peer => {
    peer.on('error',()=>{});
    peers.add(peer);
    peer.once('close',()=>peers.delete(peer));
    peer.on('authentication',ctx=>{
      if(ctx.method!=='keyboard-interactive')return ctx.reject(['keyboard-interactive']);
      ctx.prompt([{prompt:'Verification code: ',echo:false},{prompt:'Password: ',echo:false}],answers=>{
        accepted = answers[0]===otp && answers[1]===password;
        if(accepted)ctx.accept();else ctx.reject();
      });
    });
  });
  const option = {...await listen(server),interactiveAuth:true,password};
  const client = new SSHClient(option);
  return {client, option, otp, accepted:()=>accepted, close:async()=>{
    client.end();
    for(const peer of peers) peer.end();
    await new Promise(resolve=>server.close(resolve));
  }};
}

test('T04 a first hidden OTP is always interactive, human response time is not network time', async () => {
  const fixture = await keyboard();
  const prompts = [];
  try {
    await fixture.client.connectTransport({...fixture.option,connectTimeout:500},{
      async verifyHostKey(){await delay(550);return true;},
      async requestSecret(request){prompts.push(request);await delay(550);return fixture.otp;},
    });
    expect(fixture.accepted()).toBe(true);
    expect(prompts).toEqual([{kind:'interactive-answer',persist:false,prompt:'[127.0.0.1]: Verification code:'}]);
  } finally {await fixture.close();}
});

test('T04 cancelling MFA never supplies the stored password as an answer', async () => {
  const fixture = await keyboard();
  try {
    await expect(fixture.client.connectTransport(fixture.option,auth)).rejects.toThrow('cancelled');
    expect(fixture.accepted()).toBe(false);
    expect(fixture.client.isClosed()).toBe(true);
  } finally {await fixture.close();}
});

test.each(['verifyHostKey','requestSecret'])('T11 emergency disconnect preempts pending %s', async which => {
  const fixture = await keyboard();
  let resolveWaiting, reportStart;
  const wait = new Promise(resolve => {resolveWaiting=resolve;});
  const started = new Promise(resolve => {reportStart=resolve;});
  try {
    const operation = fixture.client.connectTransport(fixture.option, {
      ...auth,[which]:()=>{reportStart();return wait;},
    });
    await started;
    fixture.client.end();
    await expect(operation).rejects.toMatchObject({code:'ssh_disconnected'});
    resolveWaiting(which==='verifyHostKey'?true:fixture.otp);
    await delay(50);
    expect(fixture.accepted()).toBe(false);
    expect(fixture.client.isClosed()).toBe(true);
  } finally {await fixture.close();}
});

test('T03 no untrusted alternative address, agent forwarding, callback or debug field reaches ssh2', async () => {
  const server = await startSftp();
  const option = {
    host:'127.0.0.1',port:server.port,...server.sandbox.credentials,connectTimeout:1500,
    hostname:'other.invalid',user:'other',agentForward:true,forceIPv6:true,localAddress:'127.0.0.2',
    authHandler:jest.fn(),hostVerifier:jest.fn(),hostHash:'hex',debug:jest.fn(),
    algorithms:{kex:undefined,agentForward:true},
  };
  const ssh = new SSHClient(option);
  const connect = jest.spyOn(ssh._client,'connect');
  try {
    await ssh.connect(option,auth);
    const supplied = connect.mock.calls[0][0];
    for(const key of ['hostname','user','agentForward','forceIPv6','localAddress','authHandler','hostHash','debug']) {
      expect(key in supplied).toBe(false);
    }
    expect(supplied.hostVerifier).not.toBe(option.hostVerifier);
    expect(supplied.algorithms).toEqual({});
    expect(server.peers).toEqual(['127.0.0.1']);
  } finally {ssh.end();await server.close();}
});

test('T13 a stalled SSH handshake expires on its own network budget', async () => {
  const sockets = new Set();
  const server = net.createServer(peer=>{sockets.add(peer);peer.on('error',()=>{});});
  const option = {...await listen(server),password:'synthetic',connectTimeout:120};
  const client = new SSHClient(option);
  try {
    await expect(client.connectTransport(option,auth)).rejects.toMatchObject({code:'ssh_timeout'});
    expect(client.isClosed()).toBe(true);
  } finally {
    client.end();
    for(const peer of sockets)peer.destroy();
    await new Promise(resolve=>server.close(resolve));
  }
});

test.each([0,100])('T13 silent drop and keepalive %i ms', async keepalive => {
  const fixture = await startSftp();
  const peers = new Set();
  let drop = false;
  const server = net.createServer(local=>{
    const host = net.connect(fixture.port,'127.0.0.1');
    for(const peer of [local,host]){
      peers.add(peer);
      peer.on('error',()=>peer.destroy());
    }
    local.on('data',data=>{if(!drop)host.write(data);});
    host.on('data',data=>{if(!drop)local.write(data);});
  });
  const settings = {...await listen(server), ...fixture.sandbox.credentials, keepalive};
  const ssh = new SSHClient(settings);
  const lost = jest.fn();
  ssh.onDisconnected(lost);
  try {
    await ssh.connect(settings,auth);
    drop = true;
    const start = Date.now();
    while(Date.now()-start < (keepalive?2200:550) && !ssh.isClosed()) await delay(15);
    expect(ssh.isClosed()).toBe(keepalive>0);
    expect(lost).toHaveBeenCalledTimes(keepalive?1:0);
    if(keepalive) expect(Date.now()-start).toBeLessThan(2200);
  } finally {
    ssh.end();
    for(const peer of peers)peer.destroy();
    await new Promise(resolve=>server.close(resolve));
    await fixture.close();
  }
});

test('T13 a missed wake-up interval invalidates the session before a command or a forwarding request', async () => {
  const server = await startSftp();
  const option = {host:'127.0.0.1',port:server.port,...server.sandbox.credentials};
  const ssh = new SSHClient(option);
  const changed = jest.fn();
  ssh.onDisconnected(changed);
  try {
    await ssh.connectTransport(option,auth);
    const exec = jest.spyOn(ssh._client,'exec');
    const forward = jest.spyOn(ssh._client,'forwardOut');
    const now = Date.now();
    jest.spyOn(Date,'now').mockReturnValue(now+70000);
    await expect(ssh.exec('pwd')).rejects.toMatchObject({code:'ssh_disconnected'});
    await expect(ssh.forward('127.0.0.1',3306)).rejects.toMatchObject({code:'ssh_disconnected'});
    expect(exec).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledTimes(1);
  } finally {jest.restoreAllMocks();ssh.end();await server.close();}
});

test('T02 SFTP reserves descriptor slots before requests, releases errors and cancels queued opens', async () => {
  class Raw extends EventEmitter {
    constructor(){super();this.requests=[];}
    open(path,cb){this.requests.push({path,cb});}
    opendir(path,cb){this.requests.push({path,cb});}
    close(_fd,cb){cb();}
    end(){this.emit('close');}
  }
  const raw = new Raw(), other = new Raw();
  const limited = new SftpSession(raw,1,()=>true), unlimited = new SftpSession(other,false,()=>true);
  const requests = Array.from({length:129},(_,i)=>call(limited.api,'open',i).catch(e=>e));
  const otherRequests = Array.from({length:129},(_,i)=>call(unlimited.api,'open',i));
  expect(raw.requests).toHaveLength(127);
  expect(other.requests).toHaveLength(129);
  raw.requests[0].cb(new Error('synthetic failure'));
  await Promise.resolve();
  expect(raw.requests[127].path).toBe(127);
  const descriptor = Buffer.alloc(4);
  raw.requests[1].cb(null,descriptor);
  await call(limited.api,'close',descriptor);
  expect(raw.requests[128].path).toBe(128);
  const queued = call(limited.api,'opendir','blocked');
  limited.end();
  await expect(queued).rejects.toMatchObject({code:'sftp_channel_closed'});
  expect(raw.requests).toHaveLength(129);
  raw.requests.slice(2).forEach(item=>item.cb(null,Buffer.alloc(1)));
  other.requests.forEach(item=>item.cb(null,Buffer.alloc(1)));
  await Promise.all([...requests,...otherRequests]);
  unlimited.end();
  expect(limited.inUse).toBe(false);
  expect(unlimited.inUse).toBe(false);
});

test('T11 queued SFTP opens use their own scope after a slot is released and stop promptly on revoke', async () => {
  const raw = new EventEmitter();
  raw.open = jest.fn((_file,cb) => cb(null,Buffer.alloc(1)));
  raw.close = (_handle,cb) => cb();
  const session = new SftpSession(raw,127,()=>true);
  const handles = await Promise.all(Array.from({length:127},()=>call(session.api,'open','fixture')));
  const controller = new AbortController();
  let valid = true;
  const scope = {signal:controller.signal,check:()=>{if(!valid)throw new Error('revoked');}};
  const queued = inScope(scope,()=>call(session.api,'open','blocked'));
  valid = false;
  await call(session.api,'close',handles.pop());
  await expect(queued).rejects.toThrow('revoked');
  handles.push(await call(session.api,'open','fixture'));
  valid = true;
  const cancelled = inScope(scope,()=>call(session.api,'open','blocked'));
  controller.abort();
  await expect(cancelled).rejects.toMatchObject({code:'sftp_channel_closed'});
  const delayed = withFileDispatch(() => {
    if (!valid) throw new Error('dirty_local_buffer');
  }, () => call(session.api,'open','changed'));
  valid = false;
  await call(session.api,'close',handles.pop());
  await expect(delayed).rejects.toThrow('dirty_local_buffer');
  await Promise.all(handles.map(handle=>call(session.api,'close',handle)));
  expect(raw.open).toHaveBeenCalledTimes(128);
  expect(session.inUse).toBe(false);
  session.dispose();
});

test('T27 split control strings cannot change title, hyperlinks, shell integration or clipboard', () => {
  const visible = 'Русский \x1b[31mred\x1b[0m\x1b[?1049h\x1b[2J';
  const blocked = '\x1b]0;title\x07\x1b]2;name\x1b\\\x1b]52;x;data\x07' +
    '\x1b]8;;command:blocked\x1b\\\x1b]633;A\x07\x1bPpayload\x1b\\' +
    '\x9d8;;url\x9c\x1b[23t\x1b[6n\x1b[?1c';
  const bytes = Buffer.from(visible+blocked+'OK\r\n');
  for(let width=1;width<=bytes.length;width++){
    const filter = new TerminalOutput();let output = '';
    for(let i=0;i<bytes.length;i+=width)output += filter.write(bytes.subarray(i,i+width));
    expect(output).toBe(visible+'OK\r\n');
  }
  expect(changeDirectory("/a b'O")).toBe("cd '/a b'\\''O'");
  expect(()=>changeDirectory('/a\rb')).toThrow('absolute POSIX path');
  expect(()=>changeDirectory('relative')).toThrow('absolute POSIX path');
});
