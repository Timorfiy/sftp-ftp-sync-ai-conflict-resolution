'use strict';
const {run,until}=require('./generationMatrix.fixture');
const {uploadFile,uploadFolder,sync2Remote}=require('../../src/fileHandlers/transfer');
const {renameRemote}=require('../../src/fileHandlers/rename');
const {remoteBackupsProvider}=require('../../src/modules/remoteBackups');
const restore=require('../../src/commands/commandRemoteBackupsRestore').default.handleCommand;
const monitor=require('../../src/modules/fileActivityMonitor').default;
const {Projects}=require('../../src/access/registry');
const {localPathKey}=require('../../src/helper/localPaths');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
jest.setTimeout(30000);

suite('T44 lock scope on one OpenSSH endpoint',()=>{
  test.each(['delete_files','rename_files','move_files'])('T17 exact POSIX source names in one Local %s batch',tool=>run(async f=>{
    const owner=await f.add('Primary');
    const client=await f.client();
    const names=['File.txt','file.txt','e\u0301.txt','é.txt'];
    for (const name of names)await f.seed(owner,name,Buffer.from('server '+name));
    const files=names.map((from,i)=>({from,to:(tool==='move_files'?'moved/':'')+'item-'+i+'.txt'}));
    const args=tool==='delete_files'?{paths:names}:{files};
    const preview=await client.change(tool,owner.initial,{...args,dryRun:true});
    expect(preview.files.map(item=>item.status)).toEqual(names.map(()=>'ready'));
    expect(owner.writes).toHaveLength(0);
    const changed=await client.change(tool,owner.initial,args);
    expect(changed.ok).toBe(true);
    expect(changed.files.map(item=>item.path||item.from)).toEqual(names);
    for(const {from,to} of files){
      await expect(f.data(from)).rejects.toMatchObject({code:2});
      if(tool!=='delete_files')expect(String(await f.data(to))).toBe('server '+from);
    }
  }));

  test.each(['Save','Watcher'])('T42 L7 sibling %s events create one shared missing directory',origin=>run(async f=>{
    const owner=await f.add('Primary','DEV',{save:true});
    const first=await owner.text('together/one.txt','first');
    const second=await owner.text('together/two.txt','second');
    const hold=f.hold(owner.p,entry=>entry.items.some(item=>item.state==='sending'&&item.path===owner.site+'/together'));
    const dispatch=async uri=>{
      if(origin==='Save')f.ui.saved({uri});
      else await owner.event('together/'+require('node:path').basename(uri.fsPath));
    };
    monitor.init();
    try {
      await dispatch(first);
      await hold.waiting;
      await dispatch(second);
      await until(()=>owner.p.pendingCount===2||f.ui.errors.length>0,'overlapping automatic events');
      hold.release();
      await until(()=>!owner.p.pendingCount,'both automatic transfers finished');
      expect(f.ui.errors).toEqual([]);
      expect(owner.writes.filter(row=>row.name==='mkdir')).toHaveLength(1);
      expect(owner.writes.filter(row=>row.name==='open')).toHaveLength(2);
      expect(String(await f.data('together/one.txt'))).toBe('first');
      expect(String(await f.data('together/two.txt'))).toBe('second');
    } finally {hold.release();monitor.destory();}
  }));

  test('L6 simultaneous Local uploads cannot both create one missing folder',()=>run(async f=>{
    const owner=await f.add('Primary');
    const sibling=await f.add('Neighbour');
    const first=await owner.text('shared/pending/a.txt','first');
    const next=await sibling.text('shared/other/b.txt','second');
    const held=f.hold(owner.p,entry=>entry.items.some(item=>item.state==='sending' &&
      item.path.startsWith(owner.site+'/shared')));
    const pending=uploadFile(first);
    await held.waiting;
    let result;
    try {result=await uploadFile(next).then(()=>true,error=>error.code);}
    finally {held.release();}
    await pending;
    expect(result).toBe('path_busy');
    expect(sibling.writes).toHaveLength(0);
    await uploadFile(next);
    expect((await f.data('shared/pending/a.txt')).toString()).toBe('first');
    expect((await f.data('shared/other/b.txt')).toString()).toBe('second');
  }));

  test.each(['remote create','remote move','local move','local rename','local upload'])(
    'L5 %s reserves the first missing ancestor before dispatching mkdir',kind=>run(async f=>{
      const owner=await f.add('Primary','DEV',{remote:kind.startsWith('remote')});
      const sibling=await f.add('Neighbour','DEV',{remote:true});
      const first=await f.client();
      const second=await f.client();
      const parent='shared';
      const name='shared/pending/a.txt';
      const source='input.txt';
      const held=f.hold(owner.p,entry=>entry.items.some(item=>item.state==='sending' &&
        item.path.startsWith(owner.site+'/'+parent)));
      const start=async()=>{
        if(kind==='local upload'){
          await uploadFile(await owner.text(name,'initial'));
          return {ok:true};
        }
        if(kind==='remote create')return first.change('remote_write',owner.initial,{
          path:name,mode:'create',content:'initial',createParents:true});
        await f.seed(owner,source,'initial');
        if(kind==='local rename'){
          await renameRemote(owner.uri(source),{newLocalPath:owner.uri(name).fsPath});
          return {ok:true};
        }
        const args={files:[{from:source,to:name}]};
        if(kind==='remote move'){
          const snap=await first.call('remote_stat',owner.initial,{path:source,hash:true});
          args.expectedRevisions={[source]:snap.result.revision};
        }
        return first.change('move_files',owner.initial,args);
      };
      const pending=start();
      const reserve=await Promise.race([held.waiting.then(()=>true),pending.then(()=>false)]);
      expect(reserve).toBe(true);
      const competing=()=>second.change('remote_write',sibling.initial,{
        path:'shared/parallel/b.txt',mode:'create',content:'second',createParents:true});
      try {
        expect(await competing()).toMatchObject({ok:false,error:{code:'path_busy'}});
        expect(sibling.writes).toHaveLength(0);
        const independent=await second.change('remote_write',sibling.initial,{
          path:'other/c.txt',mode:'create',content:'separate',createParents:true});
        expect(independent.ok).toBe(true);
        expect(await f.names()).not.toContain(parent);
      } finally {held.release();}
      expect((await pending).ok).toBe(true);
      expect((await competing()).ok).toBe(true);
      const parents=[...owner.writes,...sibling.writes].filter(row=>row.name==='mkdir'&&row.path===owner.site+'/'+parent);
      expect(parents).toHaveLength(1);
      expect((await f.data(name)).toString()).toBe('initial');
      expect((await f.data('shared/parallel/b.txt')).toString()).toBe('second');
    }));

  test('L3 a folder conflict holds no path lock and rechecks the accepted remote bytes',()=>run(async f=>{
    const a=await f.add('Primary','DEV',{conflict:true});
    const sibling=await f.add('Second');
    const sdk=await f.client();
    await f.initialize();
    await f.fx.sftp.mkdir(a.site+'/work');
    await f.seed(a,'work/topic.txt','a different version on the server');
    await a.text('work/topic.txt','draft');
    const pending=uploadFolder(a.uri('work')).then(()=>true,error=>error.code);
    await until(async()=>{
      const {conflicts}=await sdk.call('conflicts_list',a.initial);
      return conflicts?.some(row=>row.status==='pending');
    },'waiting for the file decision');
    const item=(await sdk.call('conflicts_list',a.initial)).conflicts[0];
    const competitor=await sibling.text('work/other.txt','separate');
    const outcome=await uploadFile(competitor).then(()=>true,error=>error.code);
    const prepared=await sdk.change('conflicts_submit_local',a.initial,{
      conflictId:item.conflictId,expectedRevision:item.revision,
      expectedLocalSha256:item.local.sha256,content:'owner-merged'});
    expect(prepared.ok).toBe(true);
    const finished=await sdk.change('conflicts_resolve',a.initial,{
      conflictId:item.conflictId,expectedRevision:prepared.revision,action:'upload'});
    expect(finished.ok).toBe(true);
    expect(await pending).toBe(true);
    expect(outcome).toBe(true);
    expect((await f.data('work/other.txt')).toString()).toBe('separate');
    expect((await f.data('work/topic.txt')).toString()).toBe('owner-merged');
  }));

  test('L4 a rejected pre-upload hook never reserves a whole folder while awaiting approval',()=>run(async f=>{
    const a=await f.add('Primary');
    const sibling=await f.add('Second');
    await f.fx.sftp.mkdir(a.site+'/work');
    await a.text('work/topic.txt','draft');
    a.service._config.hooks={preUpload:'node --version'};
    const gate=f.barrier();
    f.ui.decide=async()=>{await gate.pause();return undefined;};
    const pending=uploadFolder(a.uri('work')).then(()=>true,()=>false);
    await gate.waiting;
    const competitor=await sibling.text('work/other.txt','separate');
    const outcome=await uploadFile(competitor).then(()=>true,error=>error.code);
    gate.release();
    expect(await pending).toBe(false);
    expect(outcome).toBe(true);
    expect(a.writes).toHaveLength(0);
    expect((await f.data('work/other.txt')).toString()).toBe('separate');
  }));

  test('L1 manual holder excludes manual writes, save, watcher, MCP, restoration and sync across roots',()=>run(async f=>{
    const a=await f.add('Primary','DEV',{backups:true});
    const same=await f.add('DifferentRoot','DEV',{save:true});
    const other=await f.add('Neighbour','SECOND');
    const remote=await f.add('RemoteRoot','DEV',{remote:true});
    const sdk=await f.client();
    const file='assets/item.txt';
    await f.fx.sftp.mkdir(a.site+'/assets');
    await f.seed(a,file,'previous');
    const source=await a.text(file,'baseline');
    await uploadFile(source);
    remoteBackupsProvider.setSelectedFile(a.service.id,a.site+'/'+file);
    const [backup]=await remoteBackupsProvider.getChildren();
    expect(backup).toBeDefined();
    const current=(await sdk.call('remote_stat',remote.initial,{path:file,hash:true})).result;
    await a.text(file,'approved');
    const alternative=await same.text(file,'competing bytes');
    const hold=f.hold(a.p,entry=>entry.action.startsWith('upload') && entry.items.some(item=>item.state==='sending'));
    const pending=uploadFile(source);
    await hold.waiting;
    const noDispatch=async work=>expect(work).rejects.toMatchObject({code:'path_busy'});
    await noDispatch(uploadFile(source));
    await noDispatch(uploadFile(alternative));
    f.ui.decide=(_text,_options,buttons)=>buttons[0];
    await noDispatch(sync2Remote(same.uri('assets')));
    await noDispatch(restore(backup));
    const local=await sdk.upload(same.initial,[file]);
    expect(local).toMatchObject({uploaded:0,files:[{status:'failed'}]});
    const result=await sdk.change('remote_write',remote.initial,{path:file,mode:'replace',
      content:'overlap',expectedRevision:current.revision});
    expect(result.error.code).toBe('path_busy');

    monitor.init();
    try {
      const collisions=()=>f.ui.errors.filter(code=>code==='path_busy').length;
      const before=collisions();
      f.ui.saved({uri:alternative});
      await until(()=>collisions()===before+1,'save collision');
      await same.event(file);
      await until(()=>collisions()===before+2,'watcher collision');
    } finally {monitor.destory();}
    expect(same.writes).toHaveLength(0);
    expect(remote.writes).toHaveLength(0);
    expect((await f.data(file)).toString()).toBe('baseline');
    await other.text('parallel.txt','independent');
    expect((await sdk.upload(other.initial,['parallel.txt'])).uploaded).toBe(1);
    expect((await f.data('parallel.txt','SECOND')).toString()).toBe('independent');
    hold.release();
    await pending;
    expect((await f.data(file)).toString()).toBe('approved');
    expect(a.writes).toHaveLength(2);
    // A refused contender cannot leave a permanent path reservation.
    await uploadFile(alternative);
    expect((await f.data(file)).toString()).toBe('competing bytes');
    expect(same.writes).toHaveLength(1);
  }));

  test('L2 a duplicate root in one data directory is refused until its owner closes',()=>run(async f=>{
    const metadata=new Map();
    const context={globalStorageUri:f.ui.Uri.file(f.fx.storage),secrets:{get:async()=>undefined},
      globalState:{get:key=>metadata.get(key),update:async(key,value)=>metadata.set(key,value)}};
    const folder={uri:f.ui.Uri.file(f.fx.source),name:'Same root',index:0};
    const key=localPathKey(folder.uri.fsPath);
    const first=new Projects(context),other=new Projects(context),next=new Projects(context);
    try {
      await first.add(folder);
      expect(typeof first.folders.get(key).release).toBe('function');
      await other.add(folder);
      expect(other.folders.get(key).failed).toBe('ambiguous_workspace');
      expect(other.folders.get(key).release).toBeUndefined();
      expect(other.all).toHaveLength(0);
      await first.dispose();
      await next.add(folder);
      expect(typeof next.folders.get(key).release).toBe('function');
      expect(next.folders.get(key).failed).toBeUndefined();
    } finally {await first.dispose();await other.dispose();await next.dispose();}
  }));
});
