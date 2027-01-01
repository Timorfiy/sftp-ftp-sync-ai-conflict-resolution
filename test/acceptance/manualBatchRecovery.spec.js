'use strict';
// Real Local handlers, disk receipts and a single-use loopback FTP service.
// Reload copies of committed records. The live operation is never replayed.
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {scenario,ui}=require('./networkLifecycle.fixture');
const {Journal,Trace,withTrace}=require('../../src/access/trace');
const {withActivityInvocation,withActivityOrigin,activityStore}=require('../../src/modules/activity');
const {digest}=require('../../src/access/storage');
const handlers=require('../../src/fileHandlers/transfer');
const conflict=require('../../src/fileHandlers/transfer/conflictCheck');

const names=['first.txt','second.txt','third.txt'];
const bytes=name=>'synthetic file '+name;
const root='/site/';
const states=row=>row.items.map(step=>step.state).sort().join(',');

afterEach(()=>{
  jest.restoreAllMocks();
  activityStore.reset();
  ui.decide=undefined;
});

async function prepare(f,downloads=[]){
  await f.connect();
  for(const name of names){
    await f.write(name,bytes(name));
    if(downloads.includes(name)){
      await f.manualUpload(name);
      await fs.unlink(f.file(name));
    }
  }
  await f.p.journal.clearCompleted();
  ui.decide=(_message,_details,buttons)=>buttons[0];
}

function checkpoints(f){
  const saved=[];
  const journal=f.p.journal;
  const original=journal.save.bind(journal);
  jest.spyOn(journal,'save').mockImplementation(async(row,...args)=>{
    await original(row,...args);
    const file=row.operationId+'.record';
    const data=await fs.readFile(path.join(f.p.folder.root,'activity',row.connectionId,file));
    const entry=JSON.parse(data.subarray(65).toString('utf8'));
    saved.push({file,data,entry});
  });
  return saved;
}

async function recover(f,packet){
  const base=path.join(f.storage,'recovered-'+randomUUID());
  const folder=path.join(base,'activity',f.p.connectionId);
  // Match the private journal even when the host uses a permissive umask.
  await fs.mkdir(folder,{recursive:true,mode:0o700});
  await fs.writeFile(path.join(folder,packet.file),packet.data,{flag:'wx',mode:0o600});
  const reopened=new Journal(base,f.p.connectionId);
  await reopened.load();
  const [entry]=reopened.entries();
  expect(entry).toMatchObject({operationId:packet.entry.operationId,batchId:packet.entry.batchId,
    source:'User',interrupted:true,ended:expect.any(Number)});
  await reopened.clearCompleted();
  expect(reopened.entries()).toHaveLength(1);
  return entry;
}

describe('T56 manual Local batch receipts',()=>{
  test.each([
    ['uploadFolder',[],{}],
    ['downloadFolder',names,{}],
    ['sync2Remote',[],{}],
    ['sync2Local',names,{}],
    ['sync2Remote',names.slice(1),{bothDiretions:true}],
  ])('%s keeps pending, confirmed and unattempted files after interruption (%j)',async(action,downloads,options)=>{
    await scenario({},async f=>{
      await prepare(f,downloads);
      const saved=checkpoints(f);
      const plan=jest.spyOn(Trace.prototype,'plan');
      await withActivityInvocation('selection',()=>handlers[action](f.uri(''),options));
      expect(plan).toHaveBeenCalledTimes(1);
      const underway=saved.filter(packet=>packet.entry.status==='pending');
      expect(states(underway[0].entry)).toBe('not_sent,not_sent,not_sent');
      const [done]=f.p.journal.entries();
      expect(done.status).toBe('completed');
      expect(done.items.map(item=>item.path).sort()).toEqual(names.map(name=>root+name));
      for(const name of names){
        const remote=root+name;
        const source=await f.box.read(remote);
        expect(source.toString()).toBe(bytes(name));
        expect(await fs.readFile(f.file(name),'utf8')).toBe(bytes(name));
        expect(done.items.find(step=>step.path===remote)).toMatchObject({state:'confirmed',sha256:digest(source)});
      }
      const count=f.count('STOR','RETR');
      for (const [original,status,restored] of [
        ['not_sent,not_sent,not_sent','cancelled','not_sent,not_sent,not_sent'],
        ['not_sent,not_sent,sending','unknown','not_sent,not_sent,unknown'],
        ['confirmed,not_sent,not_sent','partial','confirmed,not_sent,not_sent'],
        ['confirmed,not_sent,sending','unknown','confirmed,not_sent,unknown'],
      ]){
        const packet=underway.find(p=>states(p.entry)===original);
        expect(packet).toBeDefined();
        const entry=await recover(f,packet);
        expect(entry.status).toBe(status);
        expect(states(entry)).toBe(restored);
        expect(entry.items.map(step=>step.path)).toEqual(done.items.map(step=>step.path));
      }
      expect(f.count('STOR','RETR')).toBe(count);
    });
  },30000);

  test.each([false,true].flatMap(a=>[false,true].map(b=>[a,b])))(
    'a failed Local publication is never a successful folder, ambiguous=%s existing=%s',async (ambiguous,existing)=>{
    await scenario({},async f=>{
      await prepare(f,names);
      if(existing)await f.write(names[1],'previous local');
      const local=f.service.getLocalFileSystem();
      const commit=existing?local.renameAtomic.bind(local):fs.link;
      jest.spyOn(existing?local:fs,existing?'renameAtomic':'link').mockImplementation(async(from,to)=>{
        if(path.basename(to)!==names[1])return commit(from,to);
        if(ambiguous)await commit(from,to);
        throw Object.assign(new Error('Synthetic local commit failure'),{code:ambiguous?'EIO':'EACCES'});
      });
      await expect(handlers.downloadFolder(f.uri(''))).rejects.toThrow();
      const [entry]=f.p.journal.entries();
      expect(entry.status).toBe(ambiguous?'unknown':'partial');
      expect(entry.items).toHaveLength(3);
      for(const name of names){
        const row=entry.items.find(step=>step.path===root+name);
        expect(row.state).toBe(name!==names[1]?'confirmed':ambiguous?'unknown':'refused');
        if(name!==names[1]||ambiguous)expect(await fs.readFile(f.file(name),'utf8')).toBe(bytes(name));
        else if(existing)expect(await fs.readFile(f.file(name),'utf8')).toBe('previous local');
        else await expect(fs.stat(f.file(name))).rejects.toMatchObject({code:'ENOENT'});
      }
    });
  });

  test('an ordinary single file needs no additional plan or folder receipt',async()=>{
    await scenario({},async f=>{
      await f.connect();
      const name=names[0];
      await f.write(name,bytes(name));
      const plan=jest.spyOn(Trace.prototype,'plan');
      await f.manualUpload(name);
      await fs.unlink(f.file(name));
      await handlers.downloadFile(f.uri(name));
      expect(plan).not.toHaveBeenCalled();
      expect(await fs.readFile(f.file(name),'utf8')).toBe(bytes(name));
      expect(f.p.journal.entries()).toHaveLength(2);
      for(const entry of f.p.journal.entries()){
        expect(entry).toMatchObject({status:'completed',items:[{path:root+name,state:'confirmed',sha256:digest(bytes(name))}]});
      }
    });
  });

  test.each(['downloadFile','downloadFolder'].flatMap(action=>['create','replace','dirty'].map(kind=>[action,kind])))(
    'T44 %s preserves %s changes made during download',async(action,kind)=>{
      await scenario({},async f=>{
        await f.connect();
        const name='active.txt',file=f.file(name),docs=ui.workspace.textDocuments,save=jest.fn();
        await f.box.seed(root+name,'service bytes');
        if(kind!=='create')await f.write(name,'before');
        let changed=false;
        const mark=Trace.prototype.mark;
        jest.spyOn(Trace.prototype,'mark').mockImplementation(async function(target,state,...args){
          await mark.call(this,target,state,...args);
          if(target!==root+name||state!=='sending'||changed)return;
          changed=true;
          if(kind==='dirty')ui.workspace.textDocuments=[{fileName:file,uri:f.uri(name),isDirty:true,save}];
          else await f.write(name,'new local version');
        });
        try{
          await expect(handlers[action](f.uri(action==='downloadFile'?name:''))).rejects.toThrow();
          expect(changed).toBe(true);
          expect(save).not.toHaveBeenCalled();
          expect(await fs.readFile(file,'utf8')).toBe(kind==='dirty'?'before':'new local version');
          expect((await fs.readdir(f.folder)).filter(n=>n.endsWith('.tmp'))).toEqual([]);
          expect(f.p.journal.entries()[0]).toMatchObject({items:[{state:'refused'}]});
        }finally{ui.workspace.textDocuments=docs;}
      });
    });

  test.each(['upload','download'])('%s keeps mixed file and folder selections on a single receipt',async action=>{
    await scenario({},async f=>{
      await f.connect();
      await fs.mkdir(f.file('nested'));
      await handlers.uploadFolder(f.uri('nested'));
      const selected=['top.txt','nested/a.txt','nested/b.txt'];
      for(const name of selected){
        await f.write(name,bytes(name));
        if(action==='download'){
          await f.manualUpload(name);
          await fs.unlink(f.file(name));
        }
      }
      await f.p.journal.clearCompleted();
      const plan=jest.spyOn(Trace.prototype,'plan');
      await withActivityInvocation('selection',()=>Promise.all(
        ['top.txt','nested'].map(name=>handlers[action](f.uri(name)))));
      expect(plan).toHaveBeenCalledTimes(2);
      expect(f.p.journal.entries()).toHaveLength(1);
      const [entry]=f.p.journal.entries();
      expect(entry).toMatchObject({status:'completed',batchId:expect.any(String)});
      expect(entry.items.map(step=>step.path).sort()).toEqual(selected.map(name=>root+name).sort());
      expect(entry.items.every(step=>step.state==='confirmed')).toBe(true);
    });
  });

  test('a previously planned AI transfer adds no second plan',async()=>{
    await scenario({},async f=>{
      await prepare(f);
      const trace=new Trace(f.p.journal,f.p.traceTarget(),'AI','upload_files',()=>{}, {},names.map(name=>root+name));
      await trace.start();
      const plan=jest.spyOn(trace,'plan');
      await withTrace(trace,()=>handlers.uploadFolder(f.uri('')));
      await trace.finish('completed');
      expect(plan).not.toHaveBeenCalled();
      expect(trace.entry.items).toHaveLength(3);
      expect(trace.entry.items.every(step=>step.state==='confirmed')).toBe(true);
    });
  });

  test('a large folder reaches the queue with one durable plan, before any file opens',async()=>{
    await scenario({},async f=>{
      await f.connect();
      const selected=Array.from({length:75},(_,n)=>'item-'+String(n).padStart(3,'0')+'.txt');
      await Promise.all(selected.map(name=>f.write(name)));
      const save=jest.spyOn(f.p.journal,'save');
      const plan=jest.spyOn(Trace.prototype,'plan');
      const copy=path.join(f.storage,'snapshot-'+randomUUID());
      const create=f.service.createTransferScheduler.bind(f.service);
      let writes;
      jest.spyOn(f.service,'createTransferScheduler').mockImplementation((...args)=>{
        const scheduler=create(...args);
        scheduler.run=async()=>{
          writes=save.mock.calls.length;
          await fs.cp(path.join(f.p.folder.root,'activity'),path.join(copy,'activity'),{recursive:true});
          throw new Error('Stopped before dispatch');
        };
        return scheduler;
      });
      await expect(handlers.uploadFolder(f.uri(''))).rejects.toThrow('Stopped before dispatch');
      expect(plan).toHaveBeenCalledTimes(1);
      expect(writes).toBe(1);
      expect(f.count('STOR')).toBe(0);
      const reopened=new Journal(copy,f.p.connectionId);
      await reopened.load();
      const [entry]=reopened.entries();
      expect(entry).toMatchObject({status:'cancelled',interrupted:true});
      expect(entry.items.map(step=>step.path).sort()).toEqual(selected.map(name=>root+name));
      expect(entry.items.every(step=>step.state==='not_sent')).toBe(true);
    });
  });

  test('review sees the durable plan first, cancellation leaves all known files unattempted',async()=>{
    await scenario({},async f=>{
      await prepare(f);
      const before=f.count('STOR');
      const seen=[];
      const original=conflict.createConflictLifecycle;
      jest.spyOn(conflict,'createConflictLifecycle').mockImplementation((ctx,automatic)=>({
        ...original(ctx,automatic),
        async beforeFileTransfer(item){
          const [row]=f.p.journal.entries();
          const file=path.join(f.p.folder.root,'activity',row.connectionId,row.operationId+'.record');
          const entry=JSON.parse((await fs.readFile(file)).subarray(65).toString('utf8'));
          seen.push(states(entry));
          if(item.targetFsPath.endsWith(names[1]))throw new conflict.UploadConflictAbortError();
        },
      }));
      await handlers.uploadFolder({
        config:{...f.p.config,conflictCheck:true},fileService:f.service,connectionLabel:'test',
        target:{localFsPath:f.folder,remoteFsPath:'/site'},
      });
      expect(seen).toEqual(names.map(()=>'not_sent,not_sent,not_sent'));
      expect(f.count('STOR')).toBe(before);
      const [entry]=f.p.journal.entries();
      expect(entry.status).toBe('cancelled');
      expect(states(entry)).toBe('not_sent,not_sent,not_sent');
    });
  });

  test('a failed traversal retains the discovered work and excludes ignored names',async()=>{
    await scenario({},async f=>{
      await prepare(f);
      const local=f.service.getLocalFileSystem();
      const original=local.ensureAccurateMtime.bind(local);
      jest.spyOn(local,'ensureAccurateMtime').mockImplementation(async entry=>{
        if(entry.name===names[1])throw new Error('Synthetic metadata failure');
        return original(entry);
      });
      await expect(handlers.uploadFolder(f.uri(''),{ignore:name=>name.endsWith(names[2])})).rejects.toThrow();
      expect(f.count('STOR')).toBe(0);
      expect(f.p.journal.entries()).toMatchObject([{status:'failed',items:[{path:root+names[0],state:'not_sent'}]}]);
    });
  });

  test('creating an absent directory does not confirm its failed download',async()=>{
    await scenario({},async f=>{
      await f.connect();
      await fs.mkdir(f.file('incoming'));
      await f.write('incoming/file.txt','synthetic');
      await f.manualUpload('incoming/file.txt');
      await fs.unlink(f.file('incoming/file.txt'));
      await fs.rmdir(f.file('incoming'));
      await f.p.journal.clearCompleted();
      jest.spyOn(fs,'link').mockRejectedValueOnce(
        Object.assign(new Error('Read only'),{code:'EACCES'}));
      await expect(handlers.downloadFolder(f.uri('incoming'))).rejects.toThrow();
      expect(f.p.journal.entries()).toMatchObject([{status:'partial',items:[
        {path:'/site/incoming',state:'confirmed'},{path:'/site/incoming/file.txt',state:'refused'},
      ]}]);
      expect(await fs.readdir(f.file('incoming'))).toEqual([]);
    });
  });
});

describe('T56 manual Sync deletions',()=>{
  async function seed(f,remote){
    await f.connect();
    ui.decide=(_message,_details,buttons)=>buttons[0];
    for(const name of ['extra.txt','missing.txt']){
      await f.write(name,bytes(name));
      if((name==='extra.txt')===remote){
        await f.manualUpload(name);
        await fs.unlink(f.file(name));
      }
    }
    await f.p.journal.clearCompleted();
  }
  const run=(f,remote)=>handlers[remote?'sync2Remote':'sync2Local'](f.uri(''),{delete:true});

  test.each([true,false])('plan both removal and transfer before deleting, server=%s',async remote=>{
    await scenario({},async f=>{
      await seed(f,remote);
      const saved=checkpoints(f);
      const plan=jest.spyOn(Trace.prototype,'plan');
      await withActivityInvocation('selection',()=>run(f,remote));
      expect(plan).toHaveBeenCalledTimes(1);
      expect(states(saved[0].entry)).toBe('not_sent,not_sent');
      const partial=saved.find(p=>states(p.entry)==='confirmed,not_sent');
      const row=await recover(f,partial);
      expect(row.status).toBe('partial');
      expect(row.items).toEqual(expect.arrayContaining([
        {path:'/site/extra.txt',state:'confirmed'},{path:'/site/missing.txt',state:'not_sent'}]));
      expect(states(f.p.journal.entries()[0])).toBe('confirmed,confirmed');
      expect((await f.box.read('/site/missing.txt')).toString()).toBe(bytes('missing.txt'));
      await expect(fs.stat(f.file('extra.txt'))).rejects.toMatchObject({code:'ENOENT'});
      await expect(f.box.read('/site/extra.txt')).rejects.toThrow();
    });
  });

  test.each([true,false])('nothing is dispatched when the plan fails, server=%s',async remote=>{
    await scenario({},async f=>{
      await seed(f,remote);
      const start=f.count('DELE','STOR','RETR');
      jest.spyOn(Trace.prototype,'plan').mockRejectedValueOnce(new Error('No storage available'));
      await expect(run(f,remote)).rejects.toThrow();
      expect(f.count('DELE','STOR','RETR')).toBe(start);
      const content=remote?await f.box.read('/site/extra.txt'):await fs.readFile(f.file('extra.txt'));
      expect(content.toString()).toBe(bytes('extra.txt'));
    });
  });

  test.each([true,false])('nested delete records children first and preserves new Local files, server=%s',async remote=>{
    await scenario({},async f=>{
      await f.connect();
      ui.decide=(_message,_details,buttons)=>buttons[0];
      await fs.mkdir(f.file('unused'));
      await f.write('unused/child.txt');
      if(remote){
        await handlers.uploadFolder(f.uri('unused'));
        await fs.unlink(f.file('unused/child.txt'));
        await fs.rmdir(f.file('unused'));
      }
      await f.p.journal.clearCompleted();
      const saved=checkpoints(f);
      const plan=Trace.prototype.plan;
      jest.spyOn(Trace.prototype,'plan').mockImplementation(async function(paths){
        await plan.call(this,paths);
        if(!remote)await f.write('unused/late.txt');
      });
      if(remote)await run(f,true);
      else {
        await expect(run(f,false)).rejects.toThrow();
        expect(await fs.readdir(f.file('unused'))).toEqual(['late.txt']);
      }
      expect(states(saved[0].entry)).toBe('not_sent,not_sent');
      const partial=saved.find(p=>states(p.entry)==='confirmed,not_sent').entry;
      expect(partial.items).toEqual(expect.arrayContaining([
        {path:'/site/unused/child.txt',state:'confirmed'},{path:'/site/unused',state:'not_sent'}]));
      expect(f.p.journal.entries()[0].status).toBe(remote?'completed':'partial');
    });
  });

  test('recheck source absence after the durable intent, immediately before deleting',async()=>{
    await scenario({},async f=>{
      await seed(f,true);
      const mark=Trace.prototype.mark;
      let restored=false;
      jest.spyOn(Trace.prototype,'mark').mockImplementation(async function(name,state,...args){
        await mark.call(this,name,state,...args);
        if(name==='/site/extra.txt'&&state==='sending'){
          await f.write('extra.txt','new local file');
          restored=true;
        }
      });
      await expect(run(f,true)).rejects.toThrow();
      expect(restored).toBe(true);
      expect((await f.box.read('/site/extra.txt')).toString()).toBe(bytes('extra.txt'));
      expect(f.count('DELE')).toBe(0);
      expect(states(f.p.journal.entries()[0])).toBe('not_sent,refused');
    });
  });
});

describe('T44 T56 Sync only changes the planned destination',()=>{
  const cases=['create','replace','delete'].flatMap(kind=>[false,true].map(remote=>[kind,remote]));
  test.each(cases)('%s preserves a newer version after the durable intent, server=%s',async(kind,remote)=>{
    await scenario({},async f=>{
      await f.connect();
      ui.decide=(_message,_details,buttons)=>buttons[0];
      const file='release.txt', target='/site/'+file;
      const source='planned contents',latest='changed independently during sync';
      if((remote&&kind!=='delete')||(!remote&&kind!=='create'))await f.write(file,remote?source:'old');
      if((remote&&kind!=='create')||(!remote&&kind!=='delete'))await f.box.seed(target,remote?'old':source);
      f.box.clearOperations();
      let changed=0;
      const mark=Trace.prototype.mark;
      jest.spyOn(Trace.prototype,'mark').mockImplementation(async function(name,state,...args){
        await mark.call(this,name,state,...args);
        if(name!==target||state!=='sending'||changed++)return;
        if(remote)await f.box.seed(target,latest);
        else await f.write(file,latest);
      });
      await expect(handlers[remote?'sync2Remote':'sync2Local'](f.uri(''),{delete:kind==='delete'})).rejects.toThrow();
      expect(changed).toBe(1);
      const bytes=remote?await f.box.read(target):await fs.readFile(f.file(file));
      expect(bytes.toString()).toBe(latest);
      expect(f.count('STOR','DELE')).toBe(0);
      const [entry]=f.p.journal.entries();
      expect(entry.status).not.toBe('completed');
      expect(entry.items).toMatchObject([{path:target,state:'refused'}]);
    });
  });

  test.each(['replace','delete'])('%s does not remove a dirty Local document',async kind=>{
    await scenario({},async f=>{
      await f.connect();
      ui.decide=(_message,_details,buttons)=>buttons[0];
      const file='active.txt',save=jest.fn(),docs=ui.workspace.textDocuments;
      await f.write(file,'saved');
      if(kind==='replace')await f.box.seed('/site/'+file,'server version');
      const plan=Trace.prototype.plan;
      jest.spyOn(Trace.prototype,'plan').mockImplementation(async function(paths){
        await plan.call(this,paths);
        ui.workspace.textDocuments=[{fileName:f.file(file),uri:f.uri(file),isDirty:true,save}];
      });
      try{
        await expect(handlers.sync2Local(f.uri(''),{delete:kind==='delete'})).rejects.toThrow();
        expect(await fs.readFile(f.file(file),'utf8')).toBe('saved');
        expect(save).not.toHaveBeenCalled();
      }finally{ui.workspace.textDocuments=docs;}
    });
  });
});

test.each(['connecting','metadata'].flatMap(phase=>['create','save','delete','open'].map(change=>[phase,change])))(
  'T44 Download File keeps the initial destination while %s, local %s',async(phase,change)=>{
    await scenario({manual:false},async f=>{
      const file='early.txt',path=f.file(file),remote=await f.connect();
      await f.box.seed('/site/'+file,'service version');
      if(change!=='create')await f.write(file,'previous');
      let changed=false;
      const update=async()=>{
        if(changed)return;
        changed=true;
        if(change==='delete')await fs.unlink(path);
        else await f.write(file,'user saved a new version');
      };
      if(phase==='connecting'){
        const connect=f.service.getRemoteFileSystem.bind(f.service);
        jest.spyOn(f.service,'getRemoteFileSystem').mockImplementationOnce(async(...args)=>{
          await update();
          return connect(...args);
        });
      }else{
        const stat=remote.lstat.bind(remote);
        jest.spyOn(remote,'lstat').mockImplementation(async name=>{
          if(name==='/site/'+file)await update();
          return stat(name);
        });
      }
      const run=()=>handlers.downloadFile(f.uri(file));
      await expect(change==='open'?withActivityOrigin('open',run):run()).rejects.toThrow();
      expect(changed).toBe(true);
      if(change==='delete')await expect(fs.stat(path)).rejects.toMatchObject({code:'ENOENT'});
      else expect(await fs.readFile(path,'utf8')).toBe('user saved a new version');
      expect(f.count('RETR','STOR')).toBe(0);
      expect(f.p.journal.entries().every(item=>item.status!=='completed')).toBe(true);
    });
  });
