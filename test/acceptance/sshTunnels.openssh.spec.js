// Real OpenSSH direct-tcpip and TLS-verified MySQL 8 sessions. Only a
// synthetic, read-only MySQL role is used. DBeaver is a separate check.
const fs = require('node:fs/promises');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {once} = require('node:events');
const {execFile} = require('node:child_process');
const {promisify} = require('node:util');
const {performance} = require('node:perf_hooks');
const {setTimeout: delay} = require('node:timers/promises');
const mysql = require('mysql2/promise');
const {loadLab} = require('./managedSshLab');
jest.mock('vscode',()=>{
  const base=require('../fixtures/liveConflict').editor();
  return {...base,CancellationTokenSource:require('./remoteTransfers.fixture').makeUi().CancellationTokenSource,
    window:{...base.window,showWarningMessage:jest.fn(async()=>{})}};
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fingerprint)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fingerprint,host,port),
}));
const vscode=require('vscode');
const {Project}=require('../../src/access/project');
const {inScope}=require('../../src/access/scope');
const {FolderStore,newConnection}=require('../../src/access/state');
const FileService=require('../../src/core/fileService').default;
const {Tunnels}=require('../../src/ssh/tunnels');
const {MysqlAdapter}=require('../../src/mysql/adapter');
const {databaseSecret}=require('../../src/mysql/settings');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const report=process.env.SFTP_SYNC_TUNNEL_REPORT;
const sleepCycles=50;
const memoryBudget=128*1024*1024;

async function until(test) {
  for(let i=0;i<200;++i) {
    if(await test())return;
    await delay(10);
  }
  throw new Error('Temporary connection did not reach the expected state.');
}
function timing(values) {
  const sorted=values.slice().sort((a,b)=>a-b);
  return {median:(sorted[Math.floor((values.length-1)/2)]+sorted[Math.floor(values.length/2)])/2,
    p95:sorted[Math.ceil(values.length*0.95)-1],max:sorted.at(-1)};
}

suite('Personal loopback tunnel on actual OpenSSH',()=>{
  jest.setTimeout(30000);
  let lab,root,registry,projects,sockets,connections;
  beforeEach(async()=>{
    lab=loadLab();
    root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'ssh-tunnel-'));
    registry=new Tunnels();
    projects=[];sockets=new Set();connections=new Set();
    vscode.window.showWarningMessage.mockClear();
  });
  afterEach(async()=>{
    registry.dispose();
    for(const connection of connections)connection.destroy();
    for(const socket of sockets)socket.destroy();
    for(const project of projects) {
      project.dispose();
      await project.folder.flush();
      expect(project.busy).toBe(0);
    }
    await fs.rm(root,{recursive:true,force:true});
    jest.restoreAllMocks();
  });

  async function setup(kind='full') {
    const workspace=path.join(root,randomUUID());
    await fs.mkdir(workspace);
    const store=new FolderStore(path.join(root,'private'),workspace,{get:()=>undefined,update:async()=>{}});
    const config={...lab.ssh(kind),protocol:'sftp',name:'Lab',remotePath:lab.cwd,profiles:{
      DEV:{remotePath:'/home/lab/dev/public'}, PROD:{remotePath:'/home/lab/prod/public'},
    }};
    const service=new FileService(workspace,workspace,config);
    const saved=newConnection('Reader','a'.repeat(64),'DEV');
    store.state.connections.push(saved);
    const project=new Project(service,store,saved,{
      changed:()=>{},canUse:()=>true,legacyCredential:()=>false,secrets:{get:async()=>undefined},
    },false);
    projects.push(project);
    project.policy.aiAccess='disabled';
    await project.explicit('ssh');
    return project;
  }

  function definition(project,options={}) {
    const db=lab.db('reader');
    const spec={id:randomUUID(),name:'Read session',host:db.host,port:db.port,bind:'127.0.0.1',localPort:0,...options};
    project.policy.tunnels.push(spec);
    return spec;
  }

  async function local(tunnel) {
    const socket=net.createConnection({host:tunnel.bind,port:tunnel.localPort,allowHalfOpen:true});
    sockets.add(socket);
    socket.setNoDelay(true);
    socket.on('error',()=>{});
    socket.once('close',()=>sockets.delete(socket));
    await once(socket,'connect');
    return socket;
  }

  async function login(stream) {
    // The TCP socket is already connected. The original host remains the
    // identity to verify against the synthetic server certificate.
    try {
      const conn=await mysql.createConnection({...lab.db('reader'),connectTimeout:3000,stream});
      conn.on('error',()=>{});
      connections.add(conn);
      return conn;
    } catch (error) {
      stream.destroy();
      throw new Error('Synthetic MySQL login failed (' + (error.code||'unknown') + ').');
    }
  }

  async function check(conn) {
    const [rows]=await conn.query('SELECT CONNECTION_ID() AS peer, 6 * 7 AS value');
    expect(rows[0].value).toBe(42);
    const [status]=await conn.query("SHOW SESSION STATUS LIKE 'Ssl_cipher'");
    expect(status[0].Value.length).toBeGreaterThan(0);
    return rows[0].peer;
  }

  async function portFree(tunnel) {
    const test=net.createServer(socket=>socket.destroy());
    try {
      test.listen({host:tunnel.bind,port:tunnel.localPort,exclusive:true,ipv6Only:tunnel.bind==='::1'});
      await once(test,'listening');
    } finally { if(test.listening)await new Promise(resolve=>test.close(resolve)); }
  }

  async function listenerAddresses(tunnel) {
    // Restrict the OS query to this test process and the allocated port.
    // No outgoing attempt to a non-loopback address is needed.
    const {stdout}=await promisify(execFile)('powershell.exe',[
      '-NoProfile','-NonInteractive','-Command',
      'Get-NetTCPConnection -State Listen -OwningProcess '+process.pid+' -LocalPort '+tunnel.localPort+
      ' -ErrorAction Stop | Select-Object -ExpandProperty LocalAddress',
    ],{windowsHide:true,timeout:10000});
    return stdout.trim().split(/\s+/);
  }

  test.each(['127.0.0.1','::1'])('T30 T32 %s only, automatic port, concurrent TLS clients, independent of AI',async bind=>{
    const project=await setup();
    const client=project.sshClient;
    const spy=jest.spyOn(client,'forward');
    const listen=jest.spyOn(net.Server.prototype,'listen');
    const tunnel=await registry.start(project,definition(project,{bind}));
    const listener=listen.mock.contexts[0];
    const actual=listener.address();
    expect(actual).toMatchObject({address:bind,port:tunnel.localPort});
    expect(tunnel.address).toBe((bind==='::1'?'[::1]':bind)+':'+actual.port);
    expect(listen.mock.calls[0][0]).toMatchObject({host:bind,ipv6Only:bind==='::1',exclusive:true});
    expect(tunnel.localPort).toBeGreaterThan(0);
    listen.mockRestore();
    if(process.platform==='win32')expect(await listenerAddresses(tunnel)).toEqual([bind]);
    expect(spy).not.toHaveBeenCalled();
    const a=await login(await local(tunnel)), b=await login(await local(tunnel));
    const first=await check(a);
    expect(await check(b)).not.toBe(first);
    expect(registry.list(project)[0].clients).toBe(2);
    expect(spy).toHaveBeenCalledTimes(2);
    await project.revoke();
    expect(await check(a)).toBe(first);
    expect(registry.list(project)[0].clients).toBe(2);
    await registry.stop(project,tunnel.id);
    expect(registry.list(project)).toEqual([]);
    expect(listener.listening).toBe(false);
    await until(()=>client.channels.size===0);
    expect(project.sshConnected).toBe(true);
    expect(project.busy).toBe(0);
    await portFree(tunnel);
  });

  test('T30 T34 Stop leaves a live Read Only transaction on the built-in adapter in the same SSH session',async()=>{
    const project=await setup();
    const adapter=new MysqlAdapter();
    const cfg=lab.db('reader');
    const db={databaseId:randomUUID(),alias:'Reader',host:cfg.host,port:cfg.port,username:cfg.user,
      schema:cfg.database,tls:true,caPath:lab.file('ssh/ca.pem'),policy:'readOnly'};
    project.secretStorage.get=async name=>name===databaseSecret(project,db)?cfg.password:undefined;
    project.policy.databases.push(db);
    project.policy.aiAccess='manual';
    await project.grant();
    const owner=randomUUID(),checkAccess=project.guard(project.generation,true);
    const actor={owner,ownerSignal:project.aiSignal,signal:project.aiSignal,check:checkAccess,
      beforeSend:async()=>checkAccess(),confirmed:async()=>checkAccess(),refused:async()=>{}};
    const send=async input=>{
      const requestId=randomUUID();
      const pages=await inScope({...actor,service:project.service,ai:true},()=>adapter.execute(project,db,
        {requestId,databaseId:db.databaseId,...input},{...actor,operationId:requestId}));
      return pages[0];
    };
    try {
      const tunnel=await registry.start(project,definition(project));
      const client=project.sshClient;
      const external=await login(await local(tunnel));
      const externalId=await check(external);
      const {transactionId}=await send({action:'begin'});
      expect(transactionId).toBeTruthy();
      const read={sql:'SELECT CONNECTION_ID()',transactionId};
      const peer=(await send(read)).rows[0][0];
      expect(Number(peer)).toBeGreaterThan(0);
      expect(Number(peer)).not.toBe(externalId);
      await registry.stop(project,tunnel.id);
      await until(()=>client.channels.size===1);
      await portFree(tunnel);
      const again=await send(read);
      expect(again.transactionId).toBe(transactionId);
      expect(again.rows[0][0]).toBe(peer);
      expect((await send({action:'rollback',transactionId})).transactionState).toBe('rolledBack');
      await until(()=>client.channels.size===0 && project.busy===0);
      expect(project.sshClient===client).toBe(true);
    } finally { adapter.dispose(); }
  });

  test('T30 stopping a live query and half-closed sockets leaves a direct database channel and second tunnel alive',async()=>{
    const project=await setup(), client=project.sshClient;
    const tunnel=await registry.start(project,definition(project));
    const other=await registry.start(project,definition(project,{name:'Separate'}));
    const raw=await local(tunnel);
    const external=await login(raw);
    const observations=[];
    for (const [name,stream] of [['TCP',raw],['TLS',external.connection.stream]]) {
      for (const kind of ['end','close','error']) stream.on(kind,()=>observations.push(name+':'+kind));
    }
    const different=await login(await local(other));
    const db=lab.db('reader');
    const direct=await login(await client.forward(db.host,db.port));
    const directId=await check(direct);
    const peer=await check(external);
    let status='pending';
    const query=external.query('SELECT SLEEP(4)').then(()=>{status='completed';},()=>{status='interrupted';});
    await until(async()=>{
      const [rows]=await direct.execute('SELECT COUNT(*) AS n FROM information_schema.processlist WHERE id=? AND command=?',[peer,'Query']);
      return Number(rows[0].n)===1;
    });
    const half=await local(tunnel);
    await once(half,'data');
    half.end();
    half.resume();
    const start=performance.now();
    await registry.stop(project,tunnel.id);
    await until(()=>status!=='pending').catch(()=>{
      throw new Error('Pending query after stop. Events: '+ JSON.stringify(observations));
    });
    await query;
    expect(status).toBe('interrupted');
    expect(performance.now()-start).toBeLessThan(2000);
    await until(()=>half.destroyed||half.readableEnded);
    expect(registry.list(project)).toMatchObject([{id:other.id,clients:1}]);
    expect(await check(direct)).toBe(directId);
    expect(await check(different)).not.toBe(directId);
    await portFree(tunnel);
    await registry.stop(project,other.id);
    await until(()=>client.channels.size===1);
    expect(await check(direct)).toBe(directId);
  });

  test('T06 T30 denied forwarding does not disconnect the existing file channel or reconnect automatically',async()=>{
    const project=await setup('noForward');
    const client=project.sshClient;
    const channel=await client.ensureSftp();
    const tunnel=await registry.start(project,definition(project));
    const socket=await local(tunnel);
    socket.resume();
    await until(()=>socket.readableEnded||socket.destroyed);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('SSH forwarding failed'));
    expect(registry.list(project)[0].clients).toBe(0);
    expect(project.sshClient===client).toBe(true);
    const current=await new Promise((resolve,reject)=>channel.realpath('.',(error,result)=>error?reject(error):resolve(result)));
    expect(current).toBe('/home/lab');
    await registry.stop(project,tunnel.id);
    expect(client.hasSftp).toBe(true);
    await portFree(tunnel);
  });

  test('T30 actual OpenSSH refuses a ninth client locally, then reuses a released slot',async()=>{
    const project=await setup();
    const client=project.sshClient;
    const tunnel=await registry.start(project,definition(project));
    const peers=await Promise.all(Array.from({length:8},async()=>login(await local(tunnel))));
    expect(registry.list(project)[0].clients).toBe(8);
    expect(new Set(await Promise.all(peers.map(check))).size).toBe(8);
    const ninth=await local(tunnel);
    ninth.resume();
    await until(()=>ninth.readableEnded||ninth.destroyed);
    expect(client.channels.size).toBe(8);
    await peers[0].end();
    await until(()=>registry.list(project)[0].clients===7).catch(()=>{
      throw new Error('After client FIN, live clients/channels: '+registry.list(project)[0].clients+'/'+client.channels.size);
    });
    const next=await login(await local(tunnel));
    expect(await check(next)).toBeGreaterThan(0);
    expect(vscode.window.showWarningMessage).toHaveBeenCalledTimes(1);
    await registry.stop(project,tunnel.id);
    await until(()=>client.channels.size===0);
  });

  test.each(['disconnect','switch','loss','dispose'])('T11 T41 T47 %s releases owned clients and never automatically restarts',async action=>{
    const project=await setup();
    const tunnel=await registry.start(project,definition(project));
    const client=project.sshClient;
    const conn=await login(await local(tunnel));
    expect(await check(conn)).toBeGreaterThan(0);
    if(action==='switch') await project.switchProfile('PROD',false);
    else if(action==='disconnect') await project.disconnect();
    else if(action==='loss') client._client._sock.destroy();
    else registry.dispose();
    await until(()=>registry.list(project).length===0);
    await until(()=>client.channels.size===0);
    await portFree(tunnel);
    if(action!=='dispose') {
      await project.explicit('ssh');
      expect(registry.list(project)).toEqual([]);
    }
  });

  const cycles=report ? test : test.skip;
  cycles('T30 T38 fifty tunnel lifecycles release listeners, sockets and channels', async()=>{
    const project=await setup(),client=project.sshClient;
    const spec=definition(project);
    const runs=[];
    const time=new Date().toISOString();
    let baseline;
    for(let i=-5;i<sleepCycles;i++) {
      const t0=performance.now();
      const tunnel=await registry.start(project,spec);
      const t1=performance.now();
      const connection=await login(await local(tunnel));
      await check(connection);
      const t2=performance.now();
      await registry.stop(project,tunnel.id);
      const t3=performance.now();
      connection.destroy();
      connections.delete(connection);
      await until(()=>!sockets.size&&!client.channels.size&&!client.pending.size);
      expect(registry.list(project)).toHaveLength(0);
      expect(project.busy).toBe(0);
      await portFree(tunnel);
      if(i===-1) {global.gc?.(); baseline=process.memoryUsage().rss;}
      if(i>=0)runs.push({startMs:t1-t0,queryMs:t2-t1,stopMs:t3-t2,cleanupMs:performance.now()-t2,rss:process.memoryUsage().rss});
    }
    global.gc?.();
    const result={surface:'Real OpenSSH + MySQL 8 via TLS on TCP loopback, simulated editor UI. No VSIX assertion.',
      started:time,finished:new Date().toISOString(),node:process.version,platform:process.platform,
      warmup:5,cycles:runs.length,memoryBudget,initialRSS:baseline,finalRSS:process.memoryUsage().rss,
      activeTunnels:registry.list(project).length,sockets:sockets.size,channels:client.channels.size,
      pendingChannels:client.pending.size,busy:project.busy,manualGC:!!global.gc,runs};
    result.summary=Object.fromEntries(['startMs','queryMs','stopMs','cleanupMs','rss'].map(key=>[key,timing(runs.map(row=>row[key]))]));
    await fs.writeFile(report,JSON.stringify(result,null,2),{flag:'wx',mode:0o600});
    expect(result.finalRSS-result.initialRSS).toBeLessThan(memoryBudget);
  },120000);
});
