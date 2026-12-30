// Optional T51 measurements. Use the private synthetic managedSshLab only.
// Set SFTP_TEST_SERVER to the candidate stdio bundle and SFTP_ARCHIVE_SEARCH_REPORT
// to an unused JSON path. Run Jest with --runInBand under node --expose-gc.
const path=require('node:path');
const fs=require('node:fs/promises');
const {setTimeout:delay}=require('node:timers/promises');
const {performance}=require('node:perf_hooks');
const {once}=require('node:events');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode',()=>{
  const ui=require('./remoteTransfers.fixture').makeUi();
  const base=require('../fixtures/liveConflict').editor();
  return {...base,...ui,commands:{executeCommand:async()=>{}},workspace:base.workspace,window:{...base.window,...ui.window}};
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:jest.fn(()=>[])}));
const {connectedFixture}=require('./remoteTransfers.fixture');
const {loadLab}=require('./managedSshLab');
const {serve}=require('../fixtures/mcpHost');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {RemoteMcp}=require('../../src/mcp/remote');
const {remoteFiles}=require('../../src/remote/files');
const {digest,readPrivate,writePrivate}=require('../../src/access/storage');
const {fileActions}=require('../../src/access/state');
const FileService=require('../../src/core/fileService').default;
const {SFTPFileSystem}=require('../../src/core/fs');
const {RemoteBackupsProvider}=require('../../src/modules/remoteBackups/remoteBackupsProvider');
const {backupContext,checkedBackupSource}=require('../../src/modules/remoteBackups/backupItem');
const {backupPrivateRoot,initBackupCatalog}=require('../../src/core/backupCatalog');
const {getAllFileService}=require('../../src/modules/serviceManager');
const report=process.env.SFTP_ARCHIVE_SEARCH_REPORT;
const server=process.env.SFTP_TEST_SERVER;
const suite=report && server && process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
const MiB=1024*1024;
const smoke=process.env.SFTP_ARCHIVE_SEARCH_SMOKE==='1';
const sizes=smoke?[100]:[100,10000,100000], rounds=smoke?1:20;
const policy={sizes,rounds,warmups:1,hostGrowth:128*MiB,stdioGrowth:64*MiB,files:1000,bytes:20*MiB,
  seconds:15,matches:100,readDirPackets:3,sampleMs:5,versions:100};
const hash=async name=>digest(await fs.readFile(name));
const meter=path.join(__dirname,'remoteArchiveSearch.meter.cjs');
const sources=['src/mcp/search.ts','src/mcp/remoteText.ts','src/mcp/remote.ts','src/core/backup.ts',
  'src/core/backupCatalog.ts','src/access/storage.ts','src/modules/remoteBackups/remoteBackupsProvider.ts',
  'src/modules/remoteBackups/backupItem.ts','src/remote/io.ts','src/remote/directory.ts','src/remote/session.ts',
  'src/ssh/sftpSession.ts'];
async function manifest() {
  const result={server:await hash(server),test:await hash(__filename),meter:await hash(meter)};
  for (const name of sources)result[name]=await hash(path.resolve(name));
  return result;
}
function summary(rows) {
  return Object.fromEntries(Object.keys(rows[0]).map(key=>{
    const values=rows.map(row=>row[key]).sort((a,b)=>a-b);
    const n=values.length;
    return [key,{median:(values[Math.floor((n-1)/2)]+values[Math.floor(n/2)])/2,
      p95:values[Math.ceil(n*0.95)-1],max:values.at(-1)}];
  }));
}

// This test has its own UUID root. Only the extension writes data. The
// server-side loop duplicates an existing synthetic fixture locally.
async function copies(fx,relative,initial,stop,remove=false) {
  const archive=relative.includes('/');
  const dir=(archive?fx.privateDir:fx.publicDir)+'/'+relative;
  if(!/^\/home\/lab\/bench\/(?:public|private)\/[a-f0-9-]{36}\/(?:[a-z0-9-]+|archive\/[a-f0-9]{64})$/.test(dir) ||
      !Number.isInteger(initial)||!Number.isInteger(stop)||initial<1||stop>100000||initial>=stop) {
    throw new Error('Invalid synthetic fixture scope.');
  }
  const create=archive?'touch($p)':'copy("'+dir+'/seed.txt",$p)';
  const action=remove?'if(is_file($p)&&!unlink($p))exit(3);':'if(file_exists($p)||!'+create+')exit(2);';
  const suffix=archive?'bak':relative==='file-limit'?'zip':'txt';
  const loop='for($i='+initial+';$i<'+stop+';++$i){$p=sprintf("'+dir+'/r%06d.'+suffix+'",$i);'+action+'}';
  const channel=await fx.sftp.getClient().exec("php -r '"+loop+"'");
  const exit=once(channel,'close');
  channel.resume();
  channel.stderr.resume();
  expect((await exit)[0]).toBe(0);
}

suite('Real Remote search and managed Backups cost',()=>{
  let fx,bridge,p,sdk,base,context,remote,results;
  let stdio=0,stdioPeak=0;
  const save=()=>fs.writeFile(report,JSON.stringify(results,null,2));
  const call=async (tool,args)=>{
    const response=await sdk.callTool({name:tool,arguments:args});
    const result=response.structuredContent;
    if(!result?.ok)throw new Error('Unexpected '+tool+' result ('+(result?.error?.code||'unknown')+').');
    return result;
  };
  const search=async input=>(await call('remote_search',{...context,...input})).result;
  const seed=(dir,bytes)=>remoteFiles(fx.project).write(dir+'/seed.txt',bytes,{mode:'create',createParents:true});
  const bind=async()=>{
    context={...base,sessionId:(await call('get_capabilities',base)).sessionId};
    expect(context.sessionId).toBeTruthy();
  };
  const login=async(withSdk=true)=>{
    await p.explicit('files');
    await p.sshClient.ensureSftp(p.guard());
    if(withSdk)await bind();
  };
  beforeAll(async()=>{
    const start={started:new Date().toISOString(),node:process.version,platform:process.platform,
      host:'Jest + actual extension Project, OpenSSH, SFTP and MCP. Editor UI and service lookup are test doubles.',
      client:'MCP SDK over stdio and actual extension IPC. The test preload sends only RSS values on stderr.',
      timing:'Monotonic milliseconds. No added latency in timed series. Warm reuses SSH. Fresh includes SSH + SFTP login and, only for search, capability discovery. Archive fresh also starts with an empty in-memory index cache. The SDK stays open.',
      network:'Encrypted SSH socket bytes. Public SFTP method calls exclude the initial login. Plaintext bytes come from read callbacks. Archive operations use no MCP calls.',
      memory:'RSS of the test host and the separate stdio process, sampled every 5 ms and at operation boundaries in the host. Growth measured after warmup and a host GC.',
      scope:'Remote has no 0.10.0 equivalent. This test is separate from the matched Local upload baseline.',
      sha256:await manifest(),policy,smoke,gc:!!global.gc,limits:[],series:[]};
    await fs.writeFile(report,JSON.stringify(start),{flag:'wx',mode:0o600});
    results=start;
    fx=await connectedFixture(require('vscode'));
    fx.docs.list=()=>[];
    const service=new FileService(fx.source,fx.source,{...loadLab().ssh(),protocol:'sftp',
      remotePath:fx.publicDir,backup:{enabled:true,location:'remote',versions:100,onDelete:true,folder:fx.privateDir+'/archive'}});
    getAllFileService.mockReturnValue([service]);
    for (const part of ['archive','stage']) {
      await fx.sftp.mkdir(fx.privateDir+'/'+part);
      await fx.sftp.chmod(fx.privateDir+'/'+part,0o700);
    }
    remote=new RemoteMcp(fx.docs);
    bridge=await serve({service,storage:fx.storage,handlers:{remote},legacy:false,remote:true});
    p=bridge.project;
    p.policy.aiAccess='onConnect';
    p.policy.files=[{path:'.',actions:[...fileActions]}];
    p.policy.privateBackupConfirmed=true;
    p.policy.privateBackupFolder=fx.privateDir+'/archive';
    p.policy.privateDirectory=fx.privateDir+'/stage';
    base={workspace:bridge.bucket,connectionId:p.connectionId};
    const transport=new StdioClientTransport({command:process.execPath,args:['--require',meter,server],
      env:{[MCP_CONFIG_ENV]:JSON.stringify(bridge.ipc.builtin),HOME:fx.root,USERPROFILE:fx.root,
        SFTP_SYNC_TEST_RSS:'1',SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},
      stderr:'pipe'});
    let tail='';
    transport.stderr.on('data',chunk=>{
      const lines=(tail+chunk).split('\n');
      tail=lines.pop().slice(-60);
      for (const line of lines) if(/^t51-rss=\d+$/.test(line)) {
        stdio=Number(line.slice(8));
        stdioPeak=Math.max(stdioPeak,stdio);
      }
    });
    sdk=new Client({name:'remote-t51',version:'1'});
    await sdk.connect(transport);
    await login();
    expect(stdio).toBeGreaterThan(0);
  },30000);
  afterAll(async()=>{
    await sdk?.close();
    await bridge?.dispose();
    await fx?.dispose();
    if(results) {
      results.finished=new Date().toISOString();
      results.stableSources=JSON.stringify(await manifest())===JSON.stringify(results.sha256);
      await save();
      expect(results.stableSources).toBe(true);
    }
  },30000);

  async function renew() {
    // Discard pending search cursors through the normal owner signal.
    await p.grant();
    await bind();
    for(let i=0;i<100 && p.sshClient.sftp.inUse;++i)await delay(5);
    expect(p.sshClient.sftp.inUse).toBe(false);
    expect(remote.searches.searches.size).toBe(0);
    expect(remote.snapshots.bytes).toBe(0);
  }

  async function measure(fresh,isSearch,work) {
    if(fresh)await p.disconnect();
    if(fresh && !isSearch)initBackupCatalog(backupPrivateRoot());
    const host=process.memoryUsage.rss(),child=stdio;
    let peak=host;
    stdioPeak=child;
    const sample=()=>{peak=Math.max(peak,process.memoryUsage.rss());};
    const timer=setInterval(sample,policy.sampleMs);
    const started=performance.now();
    const row={requests:0,open:0,read:0,readdir:0,entries:0,payload:0};
    let channel,invoke;
    try {
      if(fresh)await login(isSearch);
      row.loginMs=fresh?performance.now()-started:0;
      channel=p.sshClient.sftp;
      const socket=p.sshClient._client._sock;
      const rx=fresh?0:socket.bytesRead,tx=fresh?0:socket.bytesWritten;
      const rxReady=socket.bytesRead,txReady=socket.bytesWritten;
      invoke=channel.invoke;
      channel.invoke=function(name,method,args) {
        row.requests++;
        if(['open','read','readdir'].includes(name))++row[name];
        if(name==='read'||name==='readdir') {
          const next=args.at(-1);
          args[args.length-1]=function(error,value,...rest) {
            if(!error) {
              if(name==='read')row.payload+=value;
              else row.entries+=value.length;
            }
            return next.call(this,error,value,...rest);
          };
        }
        return invoke.call(this,name,method,args);
      };
      const first=()=>{
        row.firstMs=performance.now()-started;
        row.firstRx=socket.bytesRead-rx;
        row.firstTx=socket.bytesWritten-tx;
        row.firstRequests=row.requests;
        row.firstPayload=row.payload;
        sample();
      };
      const found=()=>{row.findDeletedMs=performance.now()-started;sample();};
      const validate=await work(first,found);
      row.elapsedMs=performance.now()-started;
      if(!isSearch) {
        // ssh2 can acknowledge CLOSE one turn after the stream delivers EOF.
        // Keep this cost distinct from the user-visible response.
        row.handlesAtEof=channel.handles.size;
        for(let i=0;i<200 && channel.inUse;++i)await delay(2);
        row.drainMs=performance.now()-started-row.elapsedMs;
        expect(channel.inUse).toBe(false);
      }
      row.rx=socket.bytesRead-rx;
      row.tx=socket.bytesWritten-tx;
      row.dataRx=socket.bytesRead-rxReady;
      row.dataTx=socket.bytesWritten-txReady;
      sample();
      row.peakHost=peak;
      row.peakStdio=stdioPeak;
      row.hostGrowth=peak-host;
      row.stdioGrowth=stdioPeak-child;
      row.handles=channel.handles.size;
      validate(row);
      return row;
    } finally {
      if(invoke)channel.invoke=invoke;
      clearInterval(timer);
    }
  }

  async function series(kind,count,work,details={}) {
    const isSearch=kind!=='archive';
    const entry={kind,count,...details,warm:[],fresh:[]};
    results.series.push(entry);
    for (const fresh of [false,true]) {
      const name=fresh?'fresh':'warm';
      for (let i=-policy.warmups;i<rounds;i++) {
        if(isSearch && !fresh)await renew();
        const row=await measure(fresh,isSearch,work);
        if(i<0) {
          global.gc?.();
          entry[name+'Baseline']={host:process.memoryUsage.rss(),stdio,detail:process.memoryUsage()};
        } else entry[name].push(row);
      }
      if(isSearch)await renew();
      global.gc?.();
      const start=entry[name+'Baseline'];
      const growth={host:process.memoryUsage.rss()-start.host,stdio:stdio-start.stdio};
      entry[name+'Final']=process.memoryUsage();
      entry[name+'Retained']=growth;
      entry[name+'Summary']=summary(entry[name]);
      await save();
    }
    for (const growth of [entry.warmRetained,entry.freshRetained]) {
      expect(growth.host).toBeLessThan(policy.hostGrowth);
      expect(growth.stdio).toBeLessThan(policy.stdioGrowth);
    }
  }

  test('T51 skipped binary files consume the same search read budget',async()=>{
    const dir='bad-bytes';
    await seed(dir,Buffer.alloc(2*MiB,0));
    await copies(fx,dir,1,11);
    const input={path:dir,query:'not present',limit:100};
    await series('byteLimit',11,async first=>{
      const page=await search(input);
      first();
      const last=page.cursor?await search({...input,cursor:page.cursor}):undefined;
      return row=>{
        expect(page.matches).toHaveLength(0);
        expect(row.firstPayload).toBe(policy.bytes);
        expect(page).toMatchObject({reason:'byte_limit',partial:true,bytes:row.firstPayload,scanned:10});
        expect(last).toMatchObject({scanned:1,bytes:2*MiB,partial:true,reason:'omitted_entries'});
        expect(last.cursor).toBeUndefined();
        expect(row.payload).toBe(22*MiB);
      };
    },{fileBytes:2*MiB,fixture:'11 x .txt filled with NUL (binary)'});
  },180000);

  test('T51 first two search pages only read authorized matches and a bounded directory prefix',async()=>{
    const dir='directories';
    const template=Buffer.from('ordinary synthetic text\n'.repeat(7)+'find-me\n');
    await seed(dir,template);
    let previous=1;
    try {
      for(const count of sizes) {
        await copies(fx,dir,previous,count);
        previous=count;
        const query={path:dir,query:'find-me',limit:5};
        await series('search',count,async first=>{
          const a=await search(query);
          first();
          const b=await search({...query,cursor:a.cursor});
          return row=>{
            for(const page of [a,b]) {
              expect(page).toMatchObject({partial:true,reason:'page_limit',scanned:5,bytes:5*template.length});
              expect(page.matches).toHaveLength(5);
              expect(page.cursor).toBeTruthy();
            }
            const answers=[...a.matches,...b.matches];
            expect(new Set(answers.map(hit=>hit.path)).size).toBe(10);
            expect(answers.every(hit=>hit.line===8 && hit.snippet==='find-me')).toBe(true);
            expect(row.readdir).toBeLessThanOrEqual(policy.readDirPackets);
            expect(row.entries).toBeLessThanOrEqual(300);
            expect(row.firstPayload).toBe(5*template.length);
            expect(row.payload).toBe(10*template.length);
            expect(row.open).toBe(10);
          };
        },{fileBytes:template.length,limit:5});
      }
    } finally { await copies(fx,dir,1,sizes.at(-1),true); }
  },600000);

  test('T51 full result page continues inside one snapshot without another read',async()=>{
    const dir='lines',template=Buffer.from('needle\n'.repeat(200));
    await seed(dir,template);
    const query={path:dir,query:'needle',limit:100};
    await series('snapshot',1,async first=>{
      const a=await search(query);
      first();
      const b=await search({...query,cursor:a.cursor});
      return row=>{
        expect(a.matches).toHaveLength(policy.matches);
        expect(b.matches).toHaveLength(policy.matches);
        expect(a.reason).toBe('page_limit');
        expect([...a.matches,...b.matches].every((hit,i)=>hit.line===i+1)).toBe(true);
        expect(b.cursor).toBeUndefined();
        expect(b.bytes).toBe(0);
        expect(row.firstRequests).toBe(row.requests);
        expect(row.payload).toBe(template.length);
        expect(row.handles).toBe(0);
      };
    },{fileBytes:template.length,limit:100});
  },120000);

  test('T51 1,000 file and 15 second limits leave a usable cursor, revoked cursors do not read',async()=>{
    await renew();
    const dir='file-limit';
    await seed(dir,Buffer.from('fixture'));
    try {
      await copies(fx,dir,1,1001);
      const input={path:dir,query:'absent',limit:100};
      await series('fileLimit',1001,async first=>{
        const page=await search(input);
        first();
        const next=await search({...input,cursor:page.cursor});
        return ()=>{
          expect(page).toMatchObject({partial:true,reason:'file_limit',scanned:policy.files});
          expect(page.cursor).toBeTruthy();
          expect(next.scanned).toBe(1);
          expect(next.cursor).toBeUndefined();
        };
      },{fileBytes:7,fixture:'1 x text, 1,000 skipped by extension before reading'});
    } finally {await copies(fx,dir,1,1001,true);}

    await renew();
    await seed('deadline',Buffer.from('one\none\n'));
    const input={path:'deadline',query:'one',limit:1};
    const old=SFTPFileSystem.prototype.directoryPacket;
    const hold=policy.seconds*1000+100;
    SFTPFileSystem.prototype.directoryPacket=async function(...args) {
      SFTPFileSystem.prototype.directoryPacket=old;
      const actual=await old.apply(this,args);
      await delay(hold);
      return actual;
    };
    try {
      const measured=await measure(false,true,async first=>{
        const page=await search(input);
        first();
        const next=await search({...input,cursor:page.cursor});
        return row=>{
          expect(row.firstMs).toBeGreaterThanOrEqual(hold);
          expect(page).toMatchObject({partial:true,reason:'time_limit',scanned:0,bytes:0});
          expect(page.cursor).toBeTruthy();
          expect(next.matches[0].line).toBe(1);
          expect(next.cursor).toBeTruthy();
        };
      });
      results.limits.push({case:'timeLimit',holdAfterRealDirectoryPacketMs:hold,...measured});
    } finally {SFTPFileSystem.prototype.directoryPacket=old;}
    const {cursor}=await search(input);
    await p.revoke();
    await renew();
    const socket=p.sshClient._client._sock;
    const sent=socket.bytesWritten;
    const reply=await sdk.callTool({name:'remote_search',arguments:{...context,...input,cursor}});
    expect(reply.structuredContent.error.code).toBe('cursor_expired');
    expect(socket.bytesWritten).toBe(sent);
    results.limits.push({case:'revokedCursor',tx:socket.bytesWritten-sent,code:reply.structuredContent.error.code});
    await save();
  },120000);

  test('T51 Backups finds one deleted path and checks one chosen copy without walking the archive',async()=>{
    const file='history.dat',absolute=fx.publicDir+'/'+file;
    const hashes=new Set(),fileBytes=10240;
    await p.run(p.config,'fixture',absolute,async()=>{
      const files=remoteFiles(p);
      let expectedRevision;
      for (let i=0;i<policy.versions;i++) {
        const body=Buffer.alloc(fileBytes,i);
        hashes.add(digest(body));
        const plan=i?{mode:'replace',expectedRevision}:{mode:'create'};
        const saved=await files.write(file,body,plan);
        expect(saved.backupCreated).toBe(!!i);
        expectedRevision=saved.revision;
      }
      expect((await files.remove(file,expectedRevision)).backupCreated).toBe(true);
    });
    const store=digest(JSON.stringify([p.targetId,'remote',fx.privateDir+'/archive']));
    const index=path.join(backupPrivateRoot(),'index',store+'.state');
    const maxIndex=16*MiB;
    const checked=await readPrivate(index,maxIndex);
    expect(checked.histories).toHaveLength(1);
    expect(checked.histories[0]).toMatchObject({deleted:true,originalPath:absolute});
    const archive='archive/'+p.targetId;
    // Keep the 100 real copies and their target history untouched. The other
    // physical entries are unrelated objects. Scale the checked private index
    // independently with synthetic path metadata only, never fake versions.
    async function growIndex(count) {
      const histories=Array.from({length:count-1},(_,i)=>({
        id:'00000000-0000-4000-8000-'+String(i).padStart(12,'0'),
        originalPath:fx.publicDir+'/x'+i,deleted:false,
      }));
      histories.push(checked.histories[0]);
      await writePrivate(index,{target:p.targetId,histories},maxIndex);
      return (await fs.stat(index)).size;
    }
    let previous=policy.versions;
    const provider=new RemoteBackupsProvider();
    const select=fx.ui.window.showQuickPick;
    fx.ui.window.showQuickPick=async rows=>rows.find(item=>item.label===absolute);
    try {
      for(const count of sizes) {
        if(count>previous)await copies(fx,archive,previous,count);
        previous=count;
        const indexBytes=await growIndex(count);
        await series('archive',count,async(first,found)=>{
          await provider.showDeleted();
          found();
          const versions=await provider.getChildren();
          first();
          const chosen=versions[50];
          const verified=await p.run(p.config,'read backup',absolute,async()=>
            checkedBackupSource(await backupContext(p.service,p.config),chosen));
          return row=>{
            expect(versions).toHaveLength(policy.versions);
            expect(versions.every(entry=>entry.deleted && entry.originalPath===absolute && entry.size===fileBytes)).toBe(true);
            expect(new Set(versions.map(entry=>entry.sha256))).toEqual(hashes);
            expect(verified.sha256).toBe(chosen.sha256);
            expect(row.firstRequests).toBe(0);
            expect(row.readdir).toBe(0);
            expect(row.open).toBe(1);
            expect(row.payload).toBe(fileBytes);
            expect(row.handles).toBe(0);
          };
        },{fileBytes,indexBytes,privateHistories:count,verifiedVersions:policy.versions,
          supplementalObjects:count-policy.versions,syntheticIndexOnly:count-1});
      }
    } finally {
      fx.ui.window.showQuickPick=select;
      if(sizes.at(-1)>policy.versions)await copies(fx,archive,policy.versions,sizes.at(-1),true);
    }
  },600000);
});
