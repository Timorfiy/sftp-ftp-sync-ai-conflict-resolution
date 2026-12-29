// Real loopback listeners and TCP clients. Channel generation, late replies
// and backpressure are controlled independently of the real OpenSSH suite.
const net = require('node:net');
const {randomUUID,createHash} = require('node:crypto');
const {PassThrough} = require('node:stream');
const {once} = require('node:events');
const {setTimeout: delay} = require('node:timers/promises');
jest.mock('vscode',()=>({window:{showWarningMessage:jest.fn(async()=>{})}}));
const vscode = require('vscode');
const {Tunnels,validTunnelHost} = require('../../src/ssh/tunnels');
const {inScope} = require('../../src/access/scope');

function description(overrides={}) {
  return {id:randomUUID(),name:'Read session',host:'mysql.test',port:3306,localPort:0,bind:'127.0.0.1',...overrides};
}
function channel() {
  const stream=new PassThrough({highWaterMark:4096});
  stream.close=jest.fn(()=>stream.destroy());
  stream.on('error',()=>{});
  return stream;
}
function makeProject() {
  const owned=new Set();
  const client={isClosed:()=>false,forward:jest.fn(async()=>channel())};
  const p={
    generation:1, targetId:randomUUID(), label:'Synthetic · DEV', sshConnected:true, sshClient:client,
    policy:{tunnels:[]}, active:true, refresh:jest.fn(), openSsh:jest.fn(),
    assertLive(generation) {
      if(!p.active || generation!==p.generation)throw Object.assign(new Error('Revoked.'),{code:'session_revoked'});
    },
    register(family,ai,close) {
      const row={family,ai,close};
      owned.add(row);
      return ()=>owned.delete(row);
    },
    revokeAi(){ for(const row of [...owned])if(row.ai)row.close(); },
    disconnect(){ ++p.generation; p.sshConnected=false; for(const row of [...owned])row.close(); },
    owned,
  };
  return p;
}
async function waitFor(fn) {
  for(let i=0;i<200;++i) {
    if(fn())return;
    await delay(5);
  }
  throw new Error('Expected tunnel lifecycle transition.');
}

describe('Personal SSH tunnel lifecycle',()=>{
  let project,registry,sockets,listeners;
  const connect=async tunnel=>{
    const sock=net.createConnection({host:tunnel.bind,port:tunnel.localPort,allowHalfOpen:true});
    sock.on('error',()=>{});
    sockets.push(sock);
    await once(sock,'connect');
    return sock;
  };
  const server=async (host,port=0)=>{
    const listener=net.createServer(sock=>sock.end('other process'));
    listener.listen({host,port,exclusive:true,ipv6Only:host==='::1'});
    await once(listener,'listening');
    listeners.push(listener);
    return listener.address().port;
  };
  beforeEach(()=>{
    project=makeProject();
    registry=new Tunnels();
    sockets=[];
    listeners=[];
    jest.clearAllMocks();
  });
  afterEach(async()=>{
    registry.dispose();
    for(const sock of sockets)sock.destroy();
    await Promise.all(listeners.map(listener=>new Promise(resolve=>listener.close(resolve))));
    await delay(5);
    expect(project.owned.size).toBe(0);
  });

  test('T10 T16 no implicit sign-in, no AI control and no listener from a denied call',async()=>{
    project.sshConnected=false;
    await expect(registry.start(project,description())).rejects.toMatchObject({code:'session_required'});
    expect(project.openSsh).not.toHaveBeenCalled();
    project.sshConnected=true;
    const target=description();
    await inScope({ai:true},async()=>{
      await expect(registry.start(project,target)).rejects.toMatchObject({code:'user_required'});
      expect(registry.list(project)).toEqual([]);
    });
    const running=await registry.start(project,target);
    await inScope({ai:true},async()=>{
      await expect(registry.stop(project,target.id)).rejects.toMatchObject({code:'user_required'});
      expect(registry.list(project)).toEqual([]);
    });
    expect(registry.list(project)).toEqual([running]);
    expect(project.sshClient.forward).not.toHaveBeenCalled();
  });

  test.each([
    {bind:'0.0.0.0'},{bind:'::'},{bind:'localhost'},{bind:'127.0.0.2'},{bind:'::ffff:127.0.0.1'},
    {host:'/tmp/socket'},{host:'localhost:3306'},{host:'host\nother'},{host:'mysql://server'},
    {host:'*'},{host:'db?.example'},{host:'db#name'},{host:'db%2eexample'},{host:'db\\name'},
    {host:'user@server'},{host:'db\u202e.example'},{host:'127.1'},{host:'[::1]:3306'},{host:''},
    {port:0},{port:65536},{localPort:-1},{localPort:65536},{localPort:1.5},{password:'forbidden'},
  ])('T30 invalid or non-loopback definition is refused before listen',async data=>{
    const listen=jest.spyOn(net.Server.prototype,'listen');
    try {
      await expect(registry.start(project,description(data))).rejects.toMatchObject({code:'invalid_tunnel'});
      expect(listen).not.toHaveBeenCalled();
    } finally {listen.mockRestore();}
  });

  test('T30 names and bare destination addresses are valid independently of the listener family',()=>{
    for (const host of ['db','mysql.test','localhost','127.0.0.1','::1','2001:db8::1']) {
      expect(validTunnelHost(host)).toBe(true);
    }
  });

  test('T30 port contention preserves the prior listener and never silently falls back',async()=>{
    const port=await server('127.0.0.1');
    await expect(registry.start(project,description({localPort:port}))).rejects.toMatchObject({code:'port_in_use'});
    expect(registry.list(project)).toEqual([]);
    const sock=await connect({bind:'127.0.0.1',localPort:port});
    expect((await once(sock,'data'))[0].toString()).toBe('other process');
    sock.end();
  });

  test('T30 fixed local port binds one exact address and a reused ID never crosses projects',async()=>{
    const other=makeProject();
    const spec=description();
    const first=await registry.start(project,spec);
    await registry.stop(project,spec.id);
    const chosen=await registry.start(project,{...spec,localPort:first.localPort});
    expect(chosen.localPort).toBe(first.localPort);
    const second=await registry.start(other,spec);
    expect(second.localPort).not.toBe(chosen.localPort);
    if(['linux','win32'].includes(process.platform)) {
      expect(await server('127.0.0.2',chosen.localPort)).toBe(chosen.localPort);
    }
    await registry.stop(other,second.id);
    expect(other.owned.size).toBe(0);
    expect(registry.list(project)).toEqual([chosen]);
    expect(project.sshClient.forward).not.toHaveBeenCalled();
  });

  test('T30 one channel per client, fixed destination, copy-ready address, read-only status',async()=>{
    const settings=description();
    const tunnel=await registry.start(project,settings);
    expect(tunnel.address).toBe('127.0.0.1:'+tunnel.localPort);
    expect(tunnel.localPort).toBeGreaterThan(0);
    expect(tunnel).not.toHaveProperty('host');
    const changed=project.refresh.mock.calls.length;
    registry.list(project)[0].clients=99;
    expect(registry.list(project)[0].clients).toBe(0);
    expect(project.refresh).toHaveBeenCalledTimes(changed);
    expect(project.sshClient.forward).not.toHaveBeenCalled();
    await expect(registry.start(project,settings)).rejects.toMatchObject({code:'tunnel_running'});
    settings.host='other.example';
    settings.port=22;
    const a=await connect(tunnel), b=await connect(tunnel);
    await waitFor(()=>registry.list(project)[0].clients===2);
    expect(project.sshClient.forward.mock.calls.map(args=>args.slice(0,2))).toEqual([
      ['mysql.test',3306],['mysql.test',3306],
    ]);
    const reply=once(a,'data');
    a.write('hello');
    expect((await reply)[0].toString()).toBe('hello');
    project.revokeAi();
    expect(registry.list(project)[0].clients).toBe(2);
    await registry.stop(makeProject(),settings.id);
    expect(registry.list(project)[0].clients).toBe(2);
    a.end();
    b.end();
    await registry.stop(project,settings.id);
    expect(registry.list(project)).toEqual([]);
    await registry.stop(project,settings.id);
    expect(await server('127.0.0.1',tunnel.localPort)).toBe(tunnel.localPort);
  });

  test('T30 ninth client is rejected without opening a channel or closing active peers',async()=>{
    const tunnel=await registry.start(project,description());
    const held=await Promise.all(Array.from({length:8},()=>connect(tunnel)));
    await waitFor(()=>registry.list(project)[0].clients===8);
    for(let i=0;i<2;++i){
      const extra=await connect(tunnel);
      extra.resume();
      await waitFor(()=>extra.readableEnded||extra.destroyed);
    }
    expect(project.sshClient.forward).toHaveBeenCalledTimes(8);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(held.every(sock=>!sock.destroyed)).toBe(true);
    held[0].destroy();
    await waitFor(()=>registry.list(project)[0].clients===7);
    await connect(tunnel);
    await waitFor(()=>registry.list(project)[0].clients===8);
    expect(project.sshClient.forward).toHaveBeenCalledTimes(9);
  });

  test('T30 a channel opening after stop closes without attaching to a replacement tunnel',async()=>{
    const late=channel();
    let finish;
    project.sshClient.forward.mockImplementationOnce(()=>new Promise(resolve=>{finish=resolve;}));
    const descriptionA=description();
    const old=await registry.start(project,descriptionA);
    const socket=await connect(old);
    await waitFor(()=>!!finish);
    const closed=new Promise(resolve=>socket.once('close',resolve));
    socket.resume();
    await registry.stop(project,old.id);
    await closed;
    const current=await registry.start(project,descriptionA);
    finish(late);
    await waitFor(()=>late.close.mock.calls.length===1);
    expect(registry.list(project)).toEqual([current]);
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  test('T30 one channel error closes only its client and hides the raw diagnostic',async()=>{
    const tunnel=await registry.start(project,description());
    const failed=channel();
    project.sshClient.forward.mockResolvedValueOnce(failed);
    const first=await connect(tunnel), second=await connect(tunnel);
    await waitFor(()=>registry.list(project)[0].clients===2);
    first.resume();
    failed.emit('error',new Error('Synthetic raw diagnostic'));
    await waitFor(()=>first.destroyed && registry.list(project)[0].clients===1);
    expect(failed.close).toHaveBeenCalledTimes(1);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
    expect(vscode.window.showWarningMessage.mock.calls[0][0]).not.toContain('Synthetic raw diagnostic');
    const reply=once(second,'data');
    second.write('still open');
    expect((await reply)[0].toString()).toBe('still open');
  });

  test('T11 T41 disconnect while listen is pending leaves no resources',async()=>{
    const waiting=registry.start(project,description());
    project.disconnect();
    await expect(waiting).rejects.toMatchObject({code:'session_revoked'});
    expect(registry.list(project)).toEqual([]);
    expect(project.owned.size).toBe(0);
  });

  test('T30 full-duplex backpressure preserves bytes, including late data after local FIN',async()=>{
    const tunnel=await registry.start(project,description());
    const socket=await connect(tunnel);
    socket.pause();
    const data=Buffer.alloc(4*1024*1024,23);
    socket.end(data);
    await delay(30);
    let bytes=0;
    const hash=createHash('sha256');
    socket.on('data',chunk=>{bytes+=chunk.length;hash.update(chunk);});
    const end=once(socket,'end');
    socket.resume();
    await end;
    expect(bytes).toBe(data.length);
    expect(hash.digest('hex')).toBe(createHash('sha256').update(data).digest('hex'));
    await waitFor(()=>registry.list(project)[0].clients===0);
  },10000);
});
