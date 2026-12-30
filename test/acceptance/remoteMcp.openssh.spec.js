// Real OpenSSH, two independent SDK processes and a live host. The editor UI
// surface and its local draft state are isolated test doubles in this suite.
const path = require('node:path');
const fs = require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
jest.mock('vscode',()=>{
  const gui=require('./remoteTransfers.fixture').makeUi();
  const base=require('../fixtures/liveConflict').editor();
  return {...base,...gui,workspace:base.workspace,window:{...base.window,...gui.window}};
});
jest.mock('../../src/core/remote-client/hostKeyStore',()=>({
  checkHostKey:async(host,port,fp)=>require('./managedSshLab').loadLab().auth.verifyHostKey(fp,host,port),
}));
const {connectedFixture}=require('./remoteTransfers.fixture');
const {loadLab}=require('./managedSshLab');
const {serve}=require('../fixtures/mcpHost');
const {MCP_CONFIG_ENV}=require('../../src/mcp/conflictContract');
const {RemoteMcp}=require('../../src/mcp/remote');
const {remoteFiles}=require('../../src/remote/files');
const {encodeText,encodingKey}=require('../../src/remote/text');
const {digest}=require('../../src/access/storage');
const {fileActions}=require('../../src/access/state');
const FileService=require('../../src/core/fileService').default;
const {listManagedBackups}=require('../../src/core/backup');
const suite=process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
suite('Managed Remote MCP via the universal entry point and OpenSSH',()=>{
  let fx,bridge,p,one,two,base,context,clients;
  async function connect(){
    const transport=new StdioClientTransport({
      command:process.execPath,args:[process.env.SFTP_TEST_SERVER || path.resolve(__dirname,'../../dist/mcp-server.js')],
      env:{[MCP_CONFIG_ENV]:JSON.stringify(bridge.ipc.builtin),HOME:fx.root,USERPROFILE:fx.root,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},
      stderr:'pipe',
    });
    const client=new Client({name:'remote-qa',version:'1'});
    clients.push(client);
    await client.connect(transport);
    return async (name,input={})=>{
      const response=await client.callTool({name,arguments:input});
      const data=response.structuredContent;
      expect(require('../fixtures/mcpText').textReply(response.content)).toEqual(data);
      expect(response.isError===true).toBe(data.ok===false&&data.terminal!==false);
      return data;
    };
  }
  beforeEach(async()=>{
    clients=[];
    fx=await connectedFixture(require('vscode'));
    const lab=loadLab(), config={...lab.ssh(),protocol:'sftp',remotePath:fx.publicDir,
      profiles:{Other:{remotePath:fx.publicDir+'/alternate'}},backup:{
      enabled:true,location:'local',versions:2,onDelete:true,folder:'backups',
    }};
    const service=new FileService(fx.source,fx.source,config);
    fx.docs.list=()=>[];
    bridge=await serve({service,storage:fx.storage,handlers:{remote:new RemoteMcp(fx.docs)},legacy:false,remote:true});
    p=bridge.project;
    p.policy.aiAccess='onConnect';
    p.policy.files=[{path:'.',actions:[...fileActions]}];
    p.policy.askChanges=false;
    p.policy.privateDirectory=fx.privateDir;
    one=await connect();
    two=await connect();
    base={workspace:bridge.bucket,connectionId:p.connectionId};
    expect((await one('remote_list',{...base,path:'.'})).error.code).toBe('session_required');
    expect(p.filesConnected).toBe(false);
    await p.explicit('files');
    context={...base,sessionId:(await one('get_capabilities',base)).sessionId};
    expect(context.sessionId).toBeTruthy();
  },30000);
  afterEach(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await bridge?.dispose();
    if(fx)await fx.dispose();
  });
  const call=(name,args)=>one(name,{...context,...args});
  const mutate=(name,args)=>call(name,{requestId:randomUUID(),...args});
  const seed=(file,bytes)=>remoteFiles(fx.project).write(file,bytes,{mode:'create',createParents:true});
  const bytes=async file=>(await remoteFiles(fx.project).read(file,16*1024*1024)).bytes;

  test.each(['utf-8','utf-8-bom','windows-1251'])('T19 T20 T21 T48 exact text and revision handling for %s',async variant=>{
    const encoding=variant==='utf-8-bom'?'utf-8':variant,bom=variant==='utf-8-bom';
    const name='Мой файл.php', original='начало\r\nпривет\nфиниш';
    p.saved.encoding=encoding;
    await seed(name,encodeText(original,encoding,bom));
    const first=await call('remote_read',{path:name,maxBytes:2});
    expect(first).toMatchObject({ok:true,status:'completed',result:{encoding,bom,content:'н',eof:false}});
    const id=first.result.revision;
    const wrong=await two('remote_read',{...context,path:name,offset:first.result.nextOffset,expectedRevision:id});
    expect(wrong.ok).toBe(false);
    const pieces=[first.result.content];
    let cursor=first.result.nextOffset;
    while(cursor!==null){
      const page=await call('remote_read',{path:name,offset:cursor,maxBytes:5,expectedRevision:id});
      expect(page.ok).toBe(true);
      pieces.push(page.result.content);
      cursor=page.result.nextOffset;
    }
    expect(pieces.join('')).toBe(original);
    const edit={path:name,expectedRevision:id,edits:[{oldText:'привет',newText:'добрый день'}]};
    const dry=await mutate('remote_patch',{...edit,dryRun:true});
    expect(dry).toMatchObject({ok:true,result:{status:'ready',replacement:'safe',wouldChange:true,backupRequired:true}});
    expect(await bytes(name)).toEqual(encodeText(original,encoding,bom));
    expect((await mutate('remote_patch',{...edit,edits:[...edit.edits,{oldText:'рив',newText:'x'}]})).error.code).toBe('overlapping_edits');
    const noop=await mutate('remote_write',{path:name,mode:'replace',content:original,expectedRevision:id});
    expect(noop).toMatchObject({ok:true,result:{status:'unchanged',backupCreated:false}});
    fx.blocked.add(name);
    expect((await mutate('remote_patch',edit)).error.code).toBe('dirty_remote_buffer');
    fx.blocked.clear();
    if(encoding==='windows-1251'){
      const invalid=await mutate('remote_write',{path:name,mode:'replace',content:'🤖',expectedRevision:id});
      expect(invalid.error.code).toBe('encoding_unrepresentable');
    }
    const change=await mutate('remote_patch',edit);
    expect(change).toMatchObject({ok:true,result:{status:'patched',backupCreated:true,replacement:'safe'}});
    expect(await bytes(name)).toEqual(encodeText(original.replace('привет','добрый день'),encoding,bom));
    const copies=await listManagedBackups({config:p.config,remoteFs:fx.sftp,localBasePath:p.service.baseDir,remoteMode:true},fx.publicDir+'/'+name);
    expect(copies).toHaveLength(1);
    expect(copies[0].sha256).toBe(digest(encodeText(original,encoding,bom)));
    expect((await mutate('remote_patch',edit)).error.code).toBe('stale_revision');
    const replace=await mutate('remote_write',{path:name,mode:'replace',content:original,expectedRevision:change.result.revision});
    expect(replace).toMatchObject({ok:true,result:{status:'updated',backupCreated:true,replacement:'safe'}});
    expect(await bytes(name)).toEqual(encodeText(original,encoding,bom));
    const newFile='новый файл.txt';
    const created=await mutate('remote_write',{path:newFile,mode:'create',content:original});
    expect(created).toMatchObject({ok:true,result:{status:'created',encoding}});
    expect(await bytes(newFile)).toEqual(encodeText(original,encoding,false));
    p.saved.encodings[encodingKey(p,name)]=encoding==='utf-8'?'windows-1251':'utf-8';
    expect((await call('remote_read',{path:name,expectedRevision:id,offset:first.result.nextOffset})).error.code).toBe('stale_revision');
  },35000);

  test.each(['utf-8','windows-1251'])('T19 only the %s decoding changes between two pages',async encoding=>{
    const name='reading.txt';
    const other=encoding==='utf-8'?'windows-1251':'utf-8';
    const original=encodeText('Данные\r\nРаздел 2',encoding,false);
    p.saved.encoding=encoding;
    await seed(name,original);
    const first=await call('remote_read',{path:name,maxBytes:2});
    // The response limit is UTF-8 bytes. The next offset is in the
    // original file, where this Cyrillic character may be a single byte.
    expect(first.result.content).toBe('Д');
    expect(first.result.nextOffset).toBe(encoding==='utf-8'?2:1);
    const next={path:name,offset:first.result.nextOffset,expectedRevision:first.result.revision};
    const change=encodingKey(p,name);
    const invoke=jest.spyOn(p.sshClient.sftp,'invoke');
    try {
      p.saved.encodings[change]=other;
      const refused=await call('remote_read',next);
      expect(refused).toMatchObject({ok:false,error:{code:'stale_revision'}});
      expect(refused.result?.content).toBeUndefined();
      expect(invoke).not.toHaveBeenCalled();
    } finally {delete p.saved.encodings[change];invoke.mockRestore();}
    expect(await bytes(name)).toEqual(original);
  },25000);

  test('T19 T41 switching roots between pages invalidates both directory and text continuations',async()=>{
    const name='sample.txt';
    await seed(name,Buffer.from('Original root data'));
    await seed('alternate/'+name,Buffer.from('Other root content'));
    const first=await call('remote_read',{path:name,maxBytes:2});
    const listing=await call('remote_list',{path:'.',limit:1});
    expect(listing.result.cursor).toBeTruthy();
    const pages=[
      ['remote_read',{path:name,offset:first.result.nextOffset,expectedRevision:first.result.revision}],
      ['remote_list',{path:'.',limit:1,cursor:listing.result.cursor}],
    ];
    p.service.reloadWatcher=jest.fn();
    await p.switchProfile('Other',false);
    expect(p.config.remotePath).toBe(fx.publicDir+'/alternate');
    p.policy.aiAccess='onConnect';
    p.policy.files=[{path:'.',actions:[...fileActions]}];
    for(const [tool,input] of pages)expect((await call(tool,input)).ok).toBe(false);
    expect(p.filesConnected).toBe(false);
    await p.explicit('files');
    const previous=context;
    context={...base,sessionId:(await one('get_capabilities',base)).sessionId};
    expect(context.sessionId).not.toBe(previous.sessionId);
    for(const [tool,input] of pages){
      expect((await one(tool,{...previous,...input})).ok).toBe(false);
      const denied=await call(tool,input);
      expect(denied.ok).toBe(false);
      expect(denied.result?.entries).toBeUndefined();
      expect(denied.result?.content).toBeUndefined();
    }
    expect((await call('remote_read',{path:name})).result.content).toBe('Other root content');
  },30000);

  test('T19 Remote conflicts pin text pages to one authorized saved version and exchange',async()=>{
    const file='conflict.txt';
    const original=Buffer.from('first line\nsecond line\n');
    await seed(file,original);
    let stamp=1;
    fx.docs.list=()=>[{targetId:p.targetId,profile:p.profile,path:file,status:'conflict',stamp}];
    fx.docs.savedConflict=async()=>Buffer.from('working copy');
    const list=await call('conflicts_list');
    const id=list.conflicts[0].conflictId;
    const input={conflictId:id,side:'remote',maxBytes:5};
    const first=await call('conflicts_read',input);
    expect(first.content).toBe('first');
    const same={...input,offset:first.nextOffset,maxBytes:65536};
    const other=await two('conflicts_read',{...context,...same});
    expect(other.ok).toBe(false);
    const files=remoteFiles(fx.project);
    const known=await files.stat(file,true);
    await files.write(file,Buffer.from('replacement bytes\n'),{mode:'replace',expectedRevision:known.revision});
    const sftp=p.sshClient;
    const invoke=jest.spyOn(sftp.sftp,'invoke');
    try {
      const remaining=await call('conflicts_read',same);
      expect(first.content+remaining.content).toBe(original.toString());
      expect(remaining.revision).toBe(first.revision);
      expect(invoke).not.toHaveBeenCalled();
      stamp++;
      expect((await call('conflicts_read',same)).error.code).toBe('not_found');
    } finally {invoke.mockRestore();}
  },25000);

  test('T17 T18 T19 T39 protected paths, cursor owner, search and metadata-only access',async()=>{
    for(const [name,text] of [['one.php','word\nword\nword'],['two.php','word'],['nested/three.php','more words']]){
      await seed(name,Buffer.from(text));
    }
    const list=await call('remote_list',{path:'.',limit:1});
    expect(list.result.entries).toHaveLength(1);
    const next={path:'.',limit:1,cursor:list.result.cursor};
    expect((await two('remote_list',{...context,...next})).ok).toBe(false);
    expect((await call('remote_list',next)).result.entries).toHaveLength(1);
    expect((await call('remote_list',next)).error.code).toBe('cursor_expired');
    let page=await call('remote_search',{path:'.',query:'word',limit:2});
    expect(page.result.matches).toHaveLength(2);
    expect(page.result.partial).toBe(true);
    const cursor=page.result.cursor;
    expect((await call('remote_search',{path:'.',query:'other',limit:2,cursor})).ok).toBe(false);
    const matches=page.result.matches.slice();
    while(page.result.cursor){
      page=await call('remote_search',{path:'.',query:'word',limit:2,cursor:page.result.cursor});
      matches.push(...page.result.matches);
    }
    expect(matches).toHaveLength(5);
    for(const file of ['..','./one.php','/one.php','file://x','a/%2e%2e/b','.env','dir/.git/config','bitrix/.settings.php','bitrix/php_interface/dbconn.php']){
      const blocked=await call('remote_stat',{path:file,hash:true});
      expect(blocked.ok).toBe(false);
      expect(JSON.stringify(blocked)).not.toContain(file);
    }
    await p.changePolicy({...p.policy,files:[{path:'.',actions:['metadata']}]});
    expect((await call('remote_stat',{path:'one.php'})).result).not.toHaveProperty('sha256');
    expect((await call('remote_stat',{path:'one.php',hash:true})).ok).toBe(false);
    expect((await call('remote_search',{path:'.',query:'word'})).ok).toBe(false);
    expect((await call('remote_read',{path:'one.php'})).ok).toBe(false);
    expect((await two('upload_files',{...context,paths:['missing.txt'],requestId:randomUUID()})).error.code).toBe('local_files_disabled');
  },30000);

  test('T22 T24 remote creation, collisions, move, rename, delete and no implicit overwrite',async()=>{
    const args={mode:'create',path:'sub/site.css',content:'a{}',createParents:true};
    const created=await mutate('remote_write',args);
    expect(created).toMatchObject({ok:true,result:{status:'created',backupCreated:false}});
    expect((await mutate('remote_write',args)).ok).toBe(false);
    const pair={files:[{from:args.path,to:'other/layout.css'}],expectedRevisions:{[args.path]:created.result.revision}};
    expect((await mutate('move_files',{...pair,dryRun:true})).result.files[0].status).toBe('ready');
    const moved=await mutate('move_files',pair);
    expect(moved).toMatchObject({ok:true,result:{files:[{status:'moved'}]}});
    const second=moved.result.files[0];
    expect(await mutate('move_files',pair)).toMatchObject({ok:true,result:{files:[{status:'alreadyMoved',revision:second.revision}]}});
    const renamed=await mutate('rename_files',{files:[{from:second.to,to:'other/New.css'}],expectedRevisions:{[second.to]:second.revision}});
    expect(renamed).toMatchObject({ok:true,result:{files:[{status:'renamed'}]}});
    const last=renamed.result.files[0];
    const missing=await mutate('delete_files',{paths:[last.to]});
    expect(missing.error.code).toBe('expected_revisions_required');
    const deletion={paths:[last.to],expectedRevisions:{[last.to]:last.revision}};
    const done=await mutate('delete_files',deletion);
    expect(done).toMatchObject({ok:true,result:{files:[{status:'deleted',backupCreated:true}]}});
    expect(await remoteFiles(fx.project).stat(last.to)).toBeUndefined();
    await p.revoke();
    expect((await call('remote_list',{path:'.'})).error.code).toBe('session_revoked');
    expect(p.filesConnected).toBe(true);
  },30000);
  test('T19 T20 T23 T27 ambiguous patch, binary data and credentials split between pages',async()=>{
    await seed('blob.dat',Buffer.from([0,1,2,3]));
    const bin=await call('remote_stat',{path:'blob.dat',hash:true});
    expect(bin.result.revision).toBeTruthy();
    expect((await mutate('remote_write',{path:'blob.dat',mode:'replace',content:'no',expectedRevision:bin.result.revision})).error.code)
      .toBe('binary_unsupported');
    const empty=await mutate('remote_write',{path:'empty.txt',mode:'create',content:''});
    expect(empty).toMatchObject({ok:true,result:{status:'created'}});
    expect(await bytes('empty.txt')).toHaveLength(0);
    expect((await call('remote_read',{path:'empty.txt'})).result).toMatchObject({content:'',eof:true,size:0});
    await seed('text.txt',Buffer.from('aaaba'));
    const read=await call('remote_read',{path:'text.txt'});
    const bad=await mutate('remote_patch',{path:'text.txt',expectedRevision:read.result.revision,edits:[{oldText:'aa',newText:'b'}]});
    expect(bad.error.code).toBe('ambiguous_edit');
    expect((await bytes('text.txt')).toString()).toBe('aaaba');
    const cleared=await mutate('remote_write',{path:'text.txt',mode:'replace',content:'',expectedRevision:read.result.revision});
    expect(cleared).toMatchObject({ok:true,result:{status:'updated',backupCreated:true}});
    expect(await bytes('text.txt')).toHaveLength(0);
    const {RedactionScope}=require('../../src/security/redaction');
    const scope=new RedactionScope();
    try {
      const secret=randomUUID();
      scope.register(secret);
      const original=Buffer.from('a'.repeat(65529)+secret+'end');
      await seed('blocked.txt',original);
      const denied=await call('remote_read',{path:'blocked.txt',maxBytes:65536});
      expect(denied.error.code).toBe('protected_content');
      expect(JSON.stringify(denied).includes(secret.slice(0,6))).toBe(false);
      const search=await call('remote_search',{path:'.',query:'end'});
      expect(search.result.matches).toHaveLength(0);
      expect(search.result.partial).toBe(true);
      expect(digest(await bytes('blocked.txt'))).toBe(digest(original));
    } finally {scope.dispose();}
  },25000);

  test('T51 bounded reads use a single snapshot or independent ranges and never rescan per page',async()=>{
    const full=process.env.SFTP_SYNC_TEXT_BENCH==='full';
    const rounds=full?20:1;
    const sizes=full?[10240,102400,1048576,33554432]:[10240,2097153];
    const data={platform:process.platform,node:process.version,rounds,started:new Date().toISOString(),rows:[]};
    const summarize=rows=>{
      const values=rows.slice().sort((a,b)=>a-b);
      return {median:(values[Math.floor((values.length-1)/2)]+values[Math.floor(values.length/2)])/2,
        p95:values[Math.ceil(.95*values.length)-1],max:values[values.length-1]};
    };
    for(const size of sizes){
      const name='size-'+size+'.txt';
      await seed(name,Buffer.alloc(size,97));
      const sftp=p.sshClient;
      await sftp.ensureSftp(p.guard());
      const socket=sftp._client._sock;
      const spy=jest.spyOn(sftp.sftp,'invoke');
      const samples=[];
      try{
        for(let i=0;i<rounds;i++){
          spy.mockClear();
          const before=process.memoryUsage().rss;
          const rx=socket.bytesRead,tx=socket.bytesWritten;
          const started=performance.now();
          const pageBytes=size>2097152?16384:4096;
          const first=await call('remote_read',{path:name,maxBytes:pageBytes});
          const firstMs=performance.now()-started;
          expect(first.ok).toBe(true);
          const initialCalls=spy.mock.calls.length;
          expect(first.result.content.length).toBe(pageBytes);
          const large=size>2097152;
          const offset=large?size-pageBytes:first.result.nextOffset;
          const follow=await call('remote_read',{path:name,maxBytes:pageBytes,offset,
            ...(large?{}:{expectedRevision:first.result.revision})});
          const elapsed=performance.now()-started;
          expect(follow.ok).toBe(true);
          expect(follow.result.content.length).toBe(pageBytes);
          const more=spy.mock.calls.length-initialCalls;
          if(large){
            expect(first.result).toMatchObject({revision:null,editable:false,consistency:'independent_range'});
            expect(follow.result.eof).toBe(true);
            expect(socket.bytesRead-rx).toBeLessThan(256*1024);
          }else{
            expect(follow.result.revision).toBe(first.result.revision);
            expect(more).toBe(0);
          }
          samples.push({firstMs,elapsed,rx:socket.bytesRead-rx,tx:socket.bytesWritten-tx,
            firstCalls:initialCalls,more,peakRSS:process.resourceUsage().maxRSS*1024,rssGrowth:process.memoryUsage().rss-before});
        }
      }finally{spy.mockRestore();}
      const summary=Object.fromEntries(Object.keys(samples[0]).map(k=>[k,summarize(samples.map(s=>s[k]))]));
      data.rows.push({size,summary,samples});
    }
    if(full){
      data.ended=new Date().toISOString();
      await fs.writeFile(path.join(process.env.SFTP_SYNC_TEST_LAB,'remote-text-measurements.json'),JSON.stringify(data,null,2));
    }
  },180000);
});
