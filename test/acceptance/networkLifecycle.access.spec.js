'use strict';
const fs=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {scenario,until,ui,report}=require('./networkLifecycle.fixture');
const {validateCall}=require('../../src/mcp/tools');
const {Journal}=require('../../src/access/trace');
const {RemoteView}=require('../../src/remote/explorer');
const Tree=require('../../src/modules/remoteExplorer/treeDataProvider').default;
const UResource=require('../../src/core/uResource').default;
const monitor=require('../../src/modules/fileActivityMonitor').default;
const observe={started:new Date().toISOString(),manual:[],activity:[],actions:[]};
jest.setTimeout(30000);
afterAll(async()=>{observe.finished=new Date().toISOString();await report('access',observe);});

test.each(['sending','confirmed','finish'])('T11 journal rename denied at %s preserves the known outcome and deduplicates',async phase=>{
  await scenario({mode:'ftp'},async f=>{
    const sdk=await f.sdk(),file='state.txt',requestId=randomUUID();
    await f.write(file);
    await f.connect();
    const save=f.p.journal.save.bind(f.p.journal);
    let injected=false;
    f.p.journal.save=async entry=>{
      const selected=phase==='finish'?entry.ended:entry.items.some(item=>item.state===phase);
      if(injected || !selected)return save(entry);
      const target=path.join(f.p.folder.root,'activity',f.p.connectionId,entry.operationId+'.record');
      const rename=fs.rename;
      const refusal=jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
        if(to!==target)return rename(from,to);
        injected=true;
        throw Object.assign(new Error('Synthetic disk quota'),{code:'ENOSPC'});
      });
      try {await save(entry);} finally {refusal.mockRestore();}
    };
    const first=await sdk.upload(file,{requestId});
    expect(injected).toBe(true);
    const repeat=await sdk.upload(file,{requestId});
    expect(repeat.operationId).toBe(first.operationId);
    await f.p.journal.flush();
    const reopened=new Journal(f.p.folder.root,f.p.connectionId);
    await reopened.load();
    const entry=reopened.entries().find(row=>row.requestId===requestId);
    if(phase==='sending') {
      expect(first.uploaded).toBe(0);
      expect(f.count('STOR')).toBe(0);
      expect(entry.items[0].state).toBe('not_sent');
      expect(await f.box.exists('/site/'+file)).toBe(false);
    } else {
      for (const result of [first,repeat])expect(result).toMatchObject({
        ok:true,uploaded:1,terminal:true,warnings:['activity_write_failed'],
      });
      expect(f.count('STOR')).toBe(1);
      expect((await f.box.read('/site/'+file)).toString()).toBe(file);
      expect(entry).toMatchObject({status:'completed',items:[{state:'confirmed'}]});
      if(phase==='confirmed')expect(entry.warning).toBe('activity_write_failed');
    }
    observe.activity.push({phase,stores:f.count('STOR'),repeatSameId:repeat.operationId===first.operationId,
      uploaded:first.uploaded,journal:entry.status,item:entry.items[0].state,warning:first.warnings?.[0]});
  });
});

test.each(['before','confirmed','middle','unconfirmed','refused'])('T29 T56 Local cancellation at %s keeps actual transfer outcomes',async phase=>{
  await scenario({mode:phase==='refused'?'sftp':'ftp'},async f=>{
    const sdk=await f.sdk(),remote=await f.connect();
    const files=phase==='middle'?['first.txt','current.txt','future.txt']:['current.txt'];
    for(const file of files)await f.write(file);
    if(phase==='refused')f.box.denyWrite('/site/current.txt');
    const requestId=randomUUID(),key=f.current(),request={...key,requestId,paths:files};
    let release,paused=false;
    const gate=new Promise(resolve=>{release=resolve;});
    const save=f.p.journal.save.bind(f.p.journal);
    f.p.journal.save=async(entry,index)=>{
      await save(entry,index);
      const step=entry.items[index];
      const state=phase==='before'?'sending':phase==='refused'?'refused':'confirmed';
      if(!paused&&phase!=='unconfirmed'&&step?.path==='/site/current.txt'&&step.state===state){
        paused=true;
        await gate;
      }
    };
    if(phase==='unconfirmed'){
      const put=remote.put.bind(remote);
      jest.spyOn(remote,'put').mockImplementationOnce(async(input,name,options)=>{
        // Deliver only a prefix on the actual loopback transfer, then lose
        // the acknowledgement at the transport adapter boundary.
        await put(require('node:stream').Readable.from([Buffer.from('curr')]),name,options);
        paused=true;
        await gate;
        throw Object.assign(new Error('Lost reply'),{code:'ETIMEDOUT'});
      });
    }
    const pending=sdk.call('upload_files',request);
    let operationId;
    try{
      await until(()=>paused,'selected transfer checkpoint');
      operationId=f.p.journal.entries().find(row=>row.requestId===requestId).operationId;
      const stop=await sdk.call('files_cancel',{...key,operationId});
      expect(stop.operationId).toBe(operationId);
    }finally{release();}
    const receipt=await pending;
    const final=await sdk.call('uploads_wait',{...key,operationId});
    const duplicate=await sdk.call('upload_files',request);
    expect(receipt.operationId).toBe(operationId);
    expect(duplicate).toEqual(final);
    expect(final.terminal).toBe(true);
    await f.p.journal.flush();
    const journal=new Journal(f.p.folder.root,f.p.connectionId);
    await journal.load();
    const entry=journal.entries().find(row=>row.requestId===requestId);
    const uploaded=phase==='middle'?2:phase==='confirmed'?1:0;
    expect(final.uploaded).toBe(uploaded);
    expect(f.count('STOR')).toBe(phase==='unconfirmed'?1:uploaded);
    for(const file of files.slice(0,uploaded))expect(String(await f.box.read('/site/'+file))).toBe(file);
    if(phase==='unconfirmed'){
      expect(String(await f.box.read('/site/current.txt'))).toBe('curr');
      expect(final.files).toMatchObject([{status:'failed',message:expect.stringMatching(/not confirmed.*verify/i)}]);
      expect(entry).toMatchObject({status:'unknown',items:[{state:'unknown'}]});
    }else if(phase==='refused'){
      expect(f.count('OPEN_WRITE')).toBe(1);
      expect(await f.box.exists('/site/current.txt')).toBe(false);
      expect(final.files).toMatchObject([{status:'failed'}]);
      expect(entry).toMatchObject({status:'failed',items:[{state:'refused'}]});
    }else if(phase==='confirmed'){
      expect(final.files.every(item=>item.status==='uploaded')).toBe(true);
      expect(entry).toMatchObject({status:'completed',items:[{state:'confirmed'}]});
    }else{
      expect(await f.box.exists('/site/'+files.at(-1))).toBe(false);
      expect(final.files.find(item=>item.path===files.at(-1)).status).toBe('cancelled');
      expect(entry.status).toBe(phase==='middle'?'partial':'cancelled');
      expect(entry.cancelledItems).toBe(1);
    }
    observe.actions.push({case:'cancel-'+phase,stores:f.count('STOR','OPEN_WRITE'),uploaded:final.uploaded,
      sameOutcome:true,status:entry.status,states:entry.items.map(step=>step.state)});
  });
});

test('T11 disconnect during approval prevents a late decision from creating a file',async()=>{
  await scenario({mode:'sftp',remote:true},async f=>{
    f.p.policy.askChanges=true;
    const sdk=await f.sdk(),file='never.txt';
    await f.connect();
    const request={...f.current(),requestId:randomUUID(),path:file,mode:'create',content:'must not appear'};
    const pending=await sdk.call('remote_write',request);
    expect(pending.status).toBe('awaitingApproval');
    const panel=ui.panels.at(-1);
    expect(panel.active).toBe(true);
    await f.p.disconnect();
    await until(()=>!panel.active && !f.p.pendingCount,'closed approval');
    panel.choose('run');
    expect((await sdk.call('remote_write',request)).error.code).toBe('session_revoked');
    expect(f.count('OPEN_WRITE')).toBe(0);
    expect(await f.box.exists('/site/'+file)).toBe(false);
    expect(f.p.journal.entries()[0]).toMatchObject({status:'cancelled',items:[{state:'not_sent'}]});
    observe.actions.push({case:'approval',openWrite:0,late:'session_revoked'});
  });
});

test('T11 confirm remote bytes, disconnect before client delivery, no response or replay in a fresh session',async()=>{
  await scenario({mode:'ftp'},async f=>{
    const sdk=await f.sdk(),file='late.txt',requestId=randomUUID();
    await f.write(file);
    await f.connect();
    const save=f.p.journal.save.bind(f.p.journal);
    let unlock,held=false;
    const paused=new Promise(resolve=>{unlock=resolve;});
    f.p.journal.save=async entry=>{
      await save(entry);
      if(!held && entry.ended && entry.items[0]?.state==='confirmed') {
        held=true;
        await paused;
      }
    };
    const pending=sdk.upload(file,{requestId});
    try {
      await until(()=>held,'confirmed state before result delivery');
      expect((await f.box.read('/site/'+file)).toString()).toBe(file);
      await f.p.disconnect();
    } finally {unlock();}
    const stale=await pending;
    expect(stale.error.code).toBe('session_revoked');
    expect(stale.result).toBeUndefined();
    expect(stale.files).toBeUndefined();
    expect(f.p.journal.entries()[0].status).toBe('completed');
    await f.p.journal.clearCompleted();
    const stored=new Journal(f.p.folder.root,f.p.connectionId);
    await stored.load();
    expect(stored.entries()).toMatchObject([{requestId,interrupted:true,status:'completed',items:[{state:'confirmed'}]}]);
    await f.connect();
    const repeated=await sdk.upload(file,{requestId});
    expect(repeated.error.code).toBe('verification_required');
    expect(f.count('STOR')).toBe(1);
    observe.actions.push({case:'lateAnswer',stores:1,afterReconnect:repeated.error.code,late:stale.error.code});
  });
});

test.each(['ftp','ftps','sftp'])('T13 Automatic %s does not repeat interrupted writes, a later event is separate',async mode=>{
  await scenario({mode,manual:false,watch:true},async f=>{
    const file='cut.txt',fresh='later.txt',requestId=randomUUID();
    const sdk=await f.sdk();
    await f.write(file,'interrupted payload');
    await f.write(fresh);
    await f.connect();
    f.box.disconnect('upload');
    const accepted=await sdk.upload(file,{requestId});
    await until(()=>f.metrics.lost.length>0 && !f.p.pendingCount,'closed automatic transfer');
    const entry=f.p.journal.entries().find(row=>row.requestId===requestId);
    expect(entry).toMatchObject({status:'unknown',items:[{state:'unknown'}]});
    expect(accepted.uploaded??0).toBe(0);
    expect(f.count('OPEN_WRITE','STOR')).toBe(1);
    expect((await f.box.read('/site/'+file)).toString()).toBe('inte');
    const duplicate=await sdk.upload(file,{requestId});
    expect(duplicate.error.code).toBe('verification_required');
    expect(f.box.connectionCount).toBe(1);
    await f.event(fresh);
    await until(async()=>await f.box.exists('/site/'+fresh) && !f.p.pendingCount,'new permitted event');
    expect(f.box.connectionCount).toBe(2);
    expect((await f.box.read('/site/'+fresh)).toString()).toBe(fresh);
    expect((await f.box.read('/site/'+file)).toString()).toBe('inte');
    expect(f.count('OPEN_WRITE','STOR')).toBe(2);
    observe.actions.push({case:'interrupted',mode,partialBytes:4,attempts:1,newEvent:1,repeated:duplicate.error.code});
  });
});

test.each(['ftp','ftps','sftp'].flatMap(mode=>[false,true].map(manual=>[mode,manual])))(
  'T42 external events during a silent %s loss and after disconnect, Manual=%s',async(mode,manual)=>{
    await scenario({mode,manual,quiet:true,watch:true,keepalive:150,timeout:850},async f=>{
      const send=async name=>{await f.write(name);await f.event(name);};
      await f.connect();
      f.relay.cut();
      await send('during.txt');
      await until(()=>f.metrics.lost.length>0 && !f.p.pendingCount && f.relay.metrics.closedAt>0,'unanswered event released',9000);
      expect(f.relay.metrics.afterCut).toBeGreaterThan(0);
      expect(f.count('STOR','OPEN_WRITE')).toBe(0);
      expect(f.relay.metrics.accepted).toBe(1);
      f.relay.restore();
      await send('later.txt');
      if(manual){
        await delay(350);
        expect(f.relay.metrics.accepted).toBe(1);
        await f.connect();
        await delay(350);
        expect(f.count('STOR','OPEN_WRITE')).toBe(0);
      }else{
        await until(async()=>await f.box.exists('/site/later.txt')&&!f.p.pendingCount,'automatic event after network recovery');
        expect(f.count('STOR','OPEN_WRITE')).toBe(1);
      }
      const before=f.count('STOR','OPEN_WRITE'),connections=f.relay.metrics.accepted;
      await f.p.disconnect();
      await send('blocked.txt');
      await delay(400);
      expect(f.relay.metrics.accepted).toBe(connections);
      await f.connect();
      await delay(400);
      expect(f.count('STOR','OPEN_WRITE')).toBe(before);
      await send('fresh.txt');
      await until(async()=>await f.box.exists('/site/fresh.txt')&&!f.p.pendingCount,'fresh event after explicit sign-in');
      expect(f.count('STOR','OPEN_WRITE')).toBe(before+1);
      for(const name of ['during.txt','blocked.txt'])expect(await f.box.exists('/site/'+name)).toBe(false);
      observe.actions.push({case:'silent watcher',mode,manual,discarded:2,newTransfers:before+1});
    });
  });

async function allTools(f,sdk) {
  const operationId=randomUUID(),conflictId=randomUUID(),databaseId=randomUUID();
  const file='approval.txt',query={path:file};
  const item={conflictId,expectedRevision:1};
  const cases={
    conflicts_list:{},conflicts_get:{conflictId},conflicts_read:{conflictId,side:'local'},conflicts_diff:{conflictId},
    conflicts_submit_local:{...item,expectedLocalSha256:null,content:'fixture'},
    conflicts_acknowledge_local:{...item,expectedLocalSha256:'a'.repeat(64)},
    conflicts_resolve:{...item,action:'cancel'},conflicts_wait:item,
    upload_files:{paths:[file]},uploads_wait:{operationId},
    delete_files:{paths:[file],dryRun:true},rename_files:{files:[{from:file,to:'next.txt'}],dryRun:true},
    move_files:{files:[{from:file,to:'sub/next.txt'}],dryRun:true},files_wait:{operationId},files_cancel:{operationId},
    remote_list:{path:'.'},remote_stat:query,remote_read:query,remote_search:{path:'.',query:'fixture'},
    remote_write:{...query,mode:'create',content:'test',dryRun:true},
    remote_patch:{...query,expectedRevision:'unavailable',edits:[{oldText:'before',newText:'after'}],dryRun:true},
    ssh_actions:{},ssh_exec:{command:'pwd'},ssh_wait:{operationId},ssh_output:{operationId,stream:'stdout'},ssh_cancel:{operationId},
    db_list:{},db_query:{databaseId,sql:'SELECT 1'},db_transaction:{databaseId,action:'begin'},db_wait:{operationId},db_cancel:{operationId},
  };
  const open={conflicts_workspaces:{},get_documentation:{},get_configuration_schema:{section:'watcher',protocol:'sftp'},
    validate_configuration:{configuration:{protocol:'sftp',host:'example.invalid',username:'lab',remotePath:'/site'}},
    get_capabilities:f.base};
  const names=(await sdk.client.listTools()).tools.map(tool=>tool.name).sort();
  expect(names).toHaveLength(36);
  expect(Object.keys({...open,...cases}).sort()).toEqual(names);
  const responses={};
  for (const [name,args] of Object.entries(open)) {
    const data=await sdk.call(name,args);
    expect(data.ok).toBe(true);
    if(name==='get_capabilities') {
      expect(data.state).toBe('disconnected');
      expect(data.sessionId).toBeUndefined();
      expect(data.files).toEqual([]);
    }
    responses[name]='local';
  }
  for(const [name,args] of Object.entries(cases)) {
    const input={...f.base,...args};
    validateCall(name,input);
    const data=await sdk.call(name,input);
    expect({name,code:data.error?.code}).toEqual({name,code:'session_required'});
    expect(data.operationId).toBeUndefined();
    responses[name]=data.error.code;
  }
  return responses;
}

async function editorOffline(f,remote) {
  const tree=new Tree(remote?new RemoteView({add(){}},{list:()=>[]}):undefined);
  const root=(await tree.getChildren()).find(row=>row.resource.remoteId===f.service.id);
  const nodes=await tree.getChildren(root);
  if(remote)expect(nodes.map(node=>node.managed.kind)).toEqual(['changeList','connect']);
  else expect(nodes).toHaveLength(0);
  const preview=UResource.makeResource({remote:{host:'127.0.0.1',port:f.server.port},remoteId:f.service.id,fsPath:'/site/approval.txt'});
  await expect(tree.provideTextDocumentContent(preview.uri,{})).rejects.toBeDefined();
  if(!remote) {
    await f.event('approval.txt');
    monitor.init();
    try {ui.saved({uri:f.uri('approval.txt')});await delay(10);} finally {monitor.destory();}
    await expect(f.manualUpload('approval.txt')).rejects.toMatchObject({code:'session_required'});
  }
}

test.each([['ftp',false],['ftps',false],['sftp',false],['sftp',true]])
('T10 %s Remote=%s no implicit sign-in from all 36 tools, preview, tree, hook or watcher before and after a loss',async(mode,remote)=>{
  const hooks=remote?undefined:{preUpload:'node hook.js'};
  await scenario({mode,remote,hooks,watch:!remote},async f=>{
    const sdk=await f.sdk(),file='approval.txt';
    await f.write(file,'authorized fixture');
    await f.write('hook.js',"require('node:fs').appendFileSync('marker.log','1');");
    let reviews=0;
    ui.decide=(_msg,_opts,buttons)=>{reviews++;return buttons[0];};
    try {
      const row={mode,remote};
      for(const phase of ['cold','afterLoss']) {
        const before=f.box.connectionCount,reads=f.metrics.reads,prompts=reviews;
        const calls=f.box.operations.length;
        const responses=await allTools(f,sdk);
        await editorOffline(f,remote);
        expect(f.box.connectionCount).toBe(before);
        expect(f.box.operations).toHaveLength(calls);
        expect(f.metrics.reads).toBe(reads);
        expect(reviews).toBe(prompts);
        expect(f.p.filesConnected).toBe(false);
        row[phase]={responses,loginAttempts:f.box.connectionCount-before,secretReads:f.metrics.reads-reads,
          serverRequests:f.box.operations.length-calls,hookApprovals:reviews-prompts};
        if(phase==='afterLoss')break;
        expect(f.metrics.reads).toBe(0);
        await expect(fs.stat(f.file('marker.log'))).rejects.toMatchObject({code:'ENOENT'});
        await f.connect();
        expect(f.metrics.secretHits).toBe(1);
        const context=f.current();
        if(remote) {
          const created=await sdk.call('remote_write',{...context,requestId:randomUUID(),
            path:file,mode:'create',content:'authorized fixture'});
          expect({ok:created.ok,reason:created.error?.code}).toEqual({ok:true});
        } else {
          expect((await sdk.upload(file)).uploaded).toBe(1);
          expect(await fs.readFile(f.file('marker.log'),'utf8')).toBe('1');
        }
        expect((await f.box.read('/site/'+file)).toString()).toBe('authorized fixture');
        expect(f.count('STOR','OPEN_WRITE')).toBe(1);
        await f.server.disconnectClients();
        await until(()=>f.metrics.lost.length===1,'manual loss');
        expect((await sdk.call('conflicts_list',context)).error.code).toBe('session_revoked');
      }
      expect(f.box.connectionCount).toBe(1);
      expect(f.count('STOR','OPEN_WRITE')).toBe(1);
      if(!remote)expect(await fs.readFile(f.file('marker.log'),'utf8')).toBe('1');
      await f.connect();
      expect(f.metrics.secretHits).toBe(2);
      expect((await sdk.call('get_capabilities',f.base)).state).toBe('granted');
      observe.manual.push({...row,verifiedLogins:f.metrics.secretHits,confirmedWrites:1});
    } finally {ui.decide=undefined;}
  });
});
