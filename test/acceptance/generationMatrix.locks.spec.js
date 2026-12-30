'use strict';
const {run,until}=require('./generationMatrix.fixture');
const {uploadFile,sync2Remote}=require('../../src/fileHandlers/transfer');
const {remoteBackupsProvider}=require('../../src/modules/remoteBackups');
const restore=require('../../src/commands/commandRemoteBackupsRestore').default.handleCommand;
const monitor=require('../../src/modules/fileActivityMonitor').default;
const {Projects}=require('../../src/access/registry');
const {localPathKey}=require('../../src/helper/localPaths');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
jest.setTimeout(30000);

suite('T44 lock scope on one OpenSSH endpoint',()=>{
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
