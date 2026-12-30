'use strict';
// Linux OpenSSH in a unique UUID directory, real histories, Journal and
// Activity review. Simulate editor input, storage failures, loss of a server
// reply, and restarts at specific points between the durable writes.
const {randomUUID}=require('node:crypto');
const {Readable}=require('node:stream');
const fs=require('node:fs/promises');
const path=require('node:path');
const {setTimeout:delay}=require('node:timers/promises');
const {using,A,B,C,binary}=require('./backupMatrix.fixture');
const {ProjectControls}=require('../../src/access/controls');
const {reservePaths}=require('../../src/access/locks');
const {digest}=require('../../src/access/storage');
const {Journal,Trace,withTrace,needsReview}=require('../../src/access/trace');
const localFs=require('../../src/core/localFs').default;
const {initBackupCatalog,prepareBackup,protectRestoreSource,deleteManagedBackup,releaseReviewedBackup,
  checkBackupLocation}=require('../../src/core/backup');
const {remoteFiles}=require('../../src/remote/files');
const {renameRemote}=require('../../src/fileHandlers/rename');
const {handleCtxFromUri}=require('../../src/fileHandlers/createFileHandler');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const pairs=['Local','Remote'].flatMap(mode=>['local','remote'].map(location=>[mode,location]));
jest.setTimeout(30000);

async function restart(f,replaceJournal=false) {
  await f.p.journal.flush();
  const recovered=new Journal(f.p.folder.root,f.p.connectionId);
  await recovered.load();
  initBackupCatalog(f.catalog);
  if(replaceJournal)f.p.journal=recovered;
  return recovered.entries().find(row=>row.action==='restore');
}

async function review(f,entry) {
  f.ui.decisions.push(rows=>rows.find(row=>row.review));
  const decide=f.ui.decide;
  f.ui.decide=()=> 'Mark Reviewed';
  try {await ProjectControls.prototype.history.call({},f.p,entry.operationId);}
  finally {f.ui.decide=decide;}
}

async function physicalCopies(f) {
  const {fs,root}=await checkBackupLocation(f.context(),true);
  return (await fs.list(root)).map(item=>item.name).sort();
}

function denyIntent(f) {
  const journal=f.p.journal,save=journal.save.bind(journal);
  let attempts=0;
  jest.spyOn(journal,'save').mockImplementation(async record=>{
    if(record.items.some(step=>step.backupPending && step.state==='not_sent')) {
      ++attempts;
      throw Object.assign(new Error('Unavailable Activity record'),{code:'ENOSPC'});
    }
    return save(record);
  });
  return ()=>attempts;
}

async function move(f,from,to) {
  if(!f.remote) {
    const ctx=handleCtxFromUri(f.ui.Uri.file(f.local(from)));
    return renameRemote(ctx,{newRemotePath:f.absolute(to)});
  }
  await f.p.run(f.p.config,'move',f.absolute(from),async()=>{
    const api=remoteFiles(f.p),stat=await api.stat(from,true);
    await api.move(from,to,stat.revision);
  });
}

suite.each(['local','remote'])('T24 T56 Local overwrite with %s backups',location=>{
  test('T44 R16 restoring siblings into a missing subtree reserves the first absent parent',()=>
    using({mode:'Local',stage:false,location},async f=>{
      const base='removed',inside=base+'/folder';
      const fileA=inside+'/first.txt',fileB=inside+'/second.txt';
      await f.fx.sftp.mkdir(f.absolute(base));
      await f.fx.sftp.mkdir(f.absolute(inside));
      for (const [file,body] of [[fileA,A],[fileB,B]]){
        await f.put(file,body);
        await f.manual(file);
      }
      const [copyA]=await f.items(fileA,true),[copyB]=await f.items(fileB,true);
      await f.fx.sftp.rmdir(f.absolute(inside),false);
      await f.fx.sftp.rmdir(f.absolute(base),false);
      const server=await f.current(),ensure=server.ensureDir.bind(server);
      let start,release,attempts=0;
      const waiting=new Promise(resolve=>{start=resolve;});
      const proceed=new Promise(resolve=>{release=resolve;});
      jest.spyOn(server,'ensureDir').mockImplementation(async target=>{
        if(target===f.absolute(inside)&&++attempts===1){start();await proceed;}
        return ensure(target);
      });
      const owner=f.restore(copyA);
      let refused;
      try{
        await Promise.race([waiting,owner.then(()=>{throw Error('Missing fixture barrier');})]);
        refused=await f.restore(copyB).then(()=>false,error=>error.code);
      }finally{release();await owner;}
      expect({refused,attempts}).toEqual({refused:'path_busy',attempts:1});
      expect(await f.bytes(fileA)).toEqual(A);
      expect(await f.copyBytes(copyB)).toEqual(B);
      await f.restore(copyB);
      expect(await f.bytes(fileB)).toEqual(B);
      expect(attempts).toBe(1);
    }));

  test('R13 unavailable backup receipt is a warning, with no phantom ID or duplicate upload',()=>
    using({mode:'Local',stage:false,location},async f=>{
      const file='optional.txt';
      await f.put(file,A);
      const before=await physicalCopies(f);
      const observed=denyIntent(f);
      const result=await f.p.run(f.p.config,'upload file',f.absolute(file),()=>f.put(file,B));
      expect(observed()).toBe(1);
      expect(result.warnings).toMatchObject([{failureId:'backup.overwrite-failed'}]);
      expect(await f.bytes(file)).toEqual(B);
      expect(await physicalCopies(f)).toEqual(before);
      const entry=f.p.journal.entries().find(row=>row.action==='upload file');
      expect(entry).toMatchObject({status:'completed',items:[{state:'confirmed'}]});
      expect(entry.items[0].backupId).toBeUndefined();
      expect(needsReview(entry)).toBe(false);
      expect(f.operations.filter(row=>row.name==='open' && row.value!=='r' && row.path===f.absolute(file))).toHaveLength(2);
    }));
});

suite.each(pairs)('T24 T56 %s with %s backups',(mode,location)=>{
  const fixture=(options,work)=>using({mode,location,versions:1,...options},work);

  test.each(['decision','final'])('R17 retry a review after storage fails on its %s write',phase=>
    fixture({},async f=>{
      const file='review-retry.txt',name=f.absolute(file);
      await f.put(file,A);
      await f.manual(file);
      const [copy]=await f.items(file,true);
      const trace=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      await withTrace(trace,async()=>{
        await protectRestoreSource(f.context(),name,copy.id,copy.sha256);
        await trace.mark(name,'sending',copy.sha256,copy.id);
      });
      const receipt=await restart(f,true);
      expect(receipt.status).toBe('unknown');
      const save=f.p.journal.save.bind(f.p.journal);
      const denied=jest.spyOn(f.p.journal,'save').mockImplementation(async row=>{
        if(phase==='final'?row.reviewed:row.items.some(item=>item.releaseStarted)){
          throw Object.assign(new Error('Synthetic full disk'),{code:'ENOSPC'});
        }
        await save(row);
      });
      try {await expect(review(f,receipt)).rejects.toMatchObject({code:'ENOSPC'});}
      finally {denied.mockRestore();}
      const waiting=await restart(f,true);
      expect(needsReview(waiting)).toBe(true);
      expect(!!waiting.items[0].releaseStarted).toBe(phase==='final');
      expect((await f.versionsFor(file))[0].protected).toBe(phase==='decision');
      await f.p.journal.clearCompleted();
      await review(f,waiting);
      const done=await restart(f,true);
      expect(done).toMatchObject({reviewed:true,status:'unknown',operationId:receipt.operationId});
      expect(await f.copyBytes(copy)).toEqual(A);
      expect((await f.versionsFor(file))[0].protected).toBe(false);
    }));

  test.each(['source','rollback'].flatMap(kind=>['not_sent','refused','confirmed'].map(state=>[kind,state])))
    ('R10 crash with a protected %s at %s retains the exact outcome and an actionable review', (kind,state)=>
      fixture({},async f=>{
        const file='recovery.txt',name=f.absolute(file);
        const creating=kind==='source';
        await f.put(file,B);
        if(creating)await f.manual(file);
        else await f.put(file,C);
        const [source]=await f.items(file,creating);
        const trace=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
        await trace.plan([{path:name}]);
        const hold=await withTrace(trace,async()=>{
          const pinned=creating?await protectRestoreSource(f.context(),name,source.id,source.sha256)
            :await prepareBackup(f.context(),name,{expectedSha256:digest(C),restoreId:source.id});
          if(state!=='not_sent') {
            await trace.mark(name,'sending',source.sha256,pinned.id);
            if(state==='confirmed')await f.fx.sftp.put(Readable.from([B]),name,{flags:creating?'wx':'w'});
            await trace.mark(name,state,source.sha256);
          }
          return pinned;
        });
        // The interrupted process cannot run either finish handler. Recover
        // only from the actual durable files, without replaying the operation.
        const entry=await restart(f,true);
        expect(entry.items).toMatchObject([{state,backupId:hold.id,backupPending:true}]);
        if(state==='confirmed')expect(entry.status).toBe('completed');
        expect((await f.versionsFor(file)).find(copy=>copy.id===hold.id))
          .toMatchObject({protected:true,holdOwner:entry.operationId});
        expect(needsReview(entry)).toBe(true);
        await f.p.journal.clearCompleted();
        expect(f.p.journal.entries().some(row=>row.operationId===entry.operationId)).toBe(true);
        await expect(deleteManagedBackup(f.context(),name,source.id)).rejects.toMatchObject({code:'backup_protected'});
        await review(f,entry);
        const final=await restart(f,true);
        expect(final.reviewed).toBe(true);
        expect(final.status).toBe(entry.status);
        const recovered=await f.versionsFor(file);
        expect(recovered).toHaveLength(1);
        expect(recovered[0].protected).toBe(false);
        expect(recovered[0].holdOwner).toBeUndefined();
        expect(recovered[0].sourceHold).toBeUndefined();
        expect(await f.copyBytes(recovered[0])).toEqual(!creating && state==='confirmed'?C:B);
        if(creating && state!=='confirmed')await expect(f.bytes(file)).rejects.toMatchObject({code:2});
        else expect(await f.bytes(file)).toEqual(state==='confirmed'?B:C);
        await f.p.journal.clearCompleted();
        expect(f.p.journal.entries()).toHaveLength(0);
      }));

  test('R11 an older intent cannot release a newer hold on the same source ID',()=>
    fixture({},async f=>{
      const file='unique.txt',name=f.absolute(file);
      await f.put(file,B);
      await f.manual(file);
      const [copy]=await f.items(file,true);
      const original=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      await original.holdBackup(name,copy.id);
      // Aborted before the private catalog was touched. Another restore can
      // now reserve this same source and acquire its own independent receipt.
      const stale=await restart(f,true);
      const current=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      await withTrace(current,async()=>{
        await protectRestoreSource(f.context(),name,copy.id,copy.sha256);
        await current.mark(name,'sending',copy.sha256,copy.id);
      });
      await restart(f,true);
      const live=f.p.journal.entries().find(row=>row.operationId===current.entry.operationId);
      expect(live.status).toBe('unknown');
      await review(f,stale);
      expect(await f.versionsFor(file)).toMatchObject([{protected:true,holdOwner:live.operationId}]);
      await expect(protectRestoreSource(f.context(),name,copy.id,copy.sha256)).rejects.toMatchObject({code:'backup_protected'});
      await expect(deleteManagedBackup(f.context(),name,copy.id)).rejects.toMatchObject({code:'backup_protected'});
      await review(f,live);
      const [released]=await f.versionsFor(file);
      expect(released.protected).toBe(false);
      expect(released.holdOwner).toBeUndefined();
      expect(await f.copyBytes(released)).toEqual(B);
    }));

  test.each(['activity','catalog'])('R12 refusing the %s before restore leaves no new .bak or unusable hold',phase=>
    fixture({},async f=>{
      const file='quota.txt';
      await f.put(file,B);
      await f.put(file,C);
      const [source]=await f.items(file);
      const before=await physicalCopies(f);
      let denied=0;
      const observed=phase==='activity'?denyIntent(f):()=>denied;
      const rename=fs.rename;
      if(phase==='catalog')jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
        if(path.relative(f.catalog,to).startsWith('versions'+path.sep)) {
          ++denied;
          throw Object.assign(new Error('Unavailable backup index'),{code:'ENOSPC'});
        }
        return rename(from,to);
      });
      await expect(f.restore(source)).rejects.toBeDefined();
      expect(observed()).toBe(1);
      expect(await f.bytes(file)).toEqual(C);
      expect(await f.copyBytes(source)).toEqual(B);
      expect(await physicalCopies(f)).toEqual(before);
      expect(await f.versionsFor(file)).toMatchObject([{id:source.id,protected:false}]);
      const entry=await restart(f);
      if(entry) {
        expect(entry.items.some(step=>step.backupPending || step.backupId)).toBe(false);
        expect(needsReview(entry)).toBe(false);
      }
    }));

  test('R14 a completed unlock before a crash cannot prune newer history or block review after expiry',()=>
    fixture({versions:2},async f=>{
      const file='finished.txt',name=f.absolute(file);
      await f.put(file,A);
      await f.put(file,B);
      const [source]=await f.items(file);
      const trace=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      const id=await withTrace(trace,async()=>{
        const held=await prepareBackup(f.context(),name,{expectedSha256:digest(B),restoreId:source.id});
        await trace.mark(name,'sending',source.sha256,held.id);
        await f.fx.sftp.put(Readable.from([A]),name,{flags:'w'});
        await trace.mark(name,'confirmed',source.sha256);
        await held.finish('confirmed');
        return held.id;
      });
      const receipt=await restart(f,true);
      expect(receipt.items).toMatchObject([{state:'confirmed',backupId:id,backupPending:true}]);
      const copies=await f.versionsFor(file);
      expect(copies).toHaveLength(2);
      expect(copies.every(copy=>!copy.protected && !copy.holdOwner)).toBe(true);
      f.settings.backup.versions=1;
      const release=state=>releaseReviewedBackup(f.p.config,name,id,f.context(),state,receipt.operationId);
      for(const state of ['confirmed','not_sent','refused'])await release(state);
      expect(await f.versionsFor(file)).toEqual(copies);
      // The next real write legitimately expires the old ID at limit one.
      await f.put(file,C);
      const latest=await f.versionsFor(file);
      expect(latest).toMatchObject([{sha256:digest(A),protected:false}]);
      expect(latest[0].id).not.toBe(id);
      for(const state of ['unknown',undefined])await expect(release(state)).rejects.toMatchObject({code:'backup_unavailable'});
      await review(f,receipt);
      expect((await restart(f)).reviewed).toBe(true);
      expect(await f.versionsFor(file)).toEqual(latest);
      expect(await f.bytes(file)).toEqual(C);
    }));

  test('R15 a pre-pin intent survives a deleted source being replaced with a different version',()=>
    fixture({},async f=>{
      const file='changed.txt',name=f.absolute(file);
      await f.put(file,B);
      await f.manual(file);
      const [source]=await f.items(file,true);
      const trace=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      await trace.holdBackup(name,source.id);
      const receipt=await restart(f,true);
      await deleteManagedBackup(f.context(),name,source.id);
      await f.put(file,C);
      await f.manual(file);
      const [later]=await f.items(file,true);
      expect(later.id).not.toBe(source.id);
      await review(f,receipt);
      expect((await restart(f)).reviewed).toBe(true);
      expect(await f.items(file,true)).toEqual([later]);
      expect(await f.copyBytes(later)).toEqual(C);
    }));

  test('R3 lost exclusive create protects the sole deleted source through restart and review',()=>
    fixture({stage:false},async f=>{
      const file='deleted.bin',target=f.absolute(file);
      await f.put(file,binary);
      await f.manual(file);
      const [source]=await f.items(file,true);
      const server=await f.current(),open=server.open.bind(server);
      let opened=0;
      jest.spyOn(server,'open').mockImplementation(async(name,flags,...rest)=>{
        const fd=await open(name,flags,...rest);
        if(name!==target || flags!=='wx')return fd;
        ++opened;
        f.p.sshClient._client._sock.destroy();
        throw Object.assign(new Error('Lost OPEN reply'),{code:'ECONNRESET'});
      });
      await expect(f.restore(source)).rejects.toMatchObject({code:'outcome_unknown'});
      expect(opened).toBe(1);
      expect((await f.bytes(file)).length).toBe(0);
      for(let i=0;i<100 && f.p.filesConnected;i++)await delay(5);
      expect(f.p.filesConnected).toBe(false);
      const entry=await restart(f);
      expect(entry).toMatchObject({status:'unknown',items:[{state:'unknown',backupId:source.id}]});
      expect(await f.versionsFor(file)).toMatchObject([{protected:true,id:source.id}]);
      await expect(deleteManagedBackup(f.context(),target,source.id)).rejects.toMatchObject({code:'backup_protected'});
      expect(await f.copyBytes(source)).toEqual(binary);
      const signIn=jest.spyOn(f.p,'connect');
      if(location==='remote') {
        await expect(review(f,entry)).rejects.toMatchObject({code:'session_required'});
        expect((await restart(f)).reviewed).not.toBe(true);
        expect(signIn).not.toHaveBeenCalled();
        await f.connect();
      }
      await review(f,entry);
      if(location==='local')expect(signIn).not.toHaveBeenCalled();
      expect((await restart(f)).reviewed).toBe(true);
      expect(await f.versionsFor(file)).toMatchObject([{protected:false,id:source.id}]);
      expect(await f.copyBytes(source)).toEqual(binary);
    }));

  test('R4 rejected replacement keeps B at limit one, confirmed retry keeps rollback C',()=>
    fixture({},async f=>{
      const file='restore.txt';
      await f.put(file,B);
      await f.put(file,C);
      const [source]=await f.items(file);
      expect(await f.copyBytes(source)).toEqual(B);
      await f.fx.sftp.chmod(f.site,0o500);
      try {await expect(f.restore(source)).rejects.toBeDefined();}
      finally {await f.fx.sftp.chmod(f.site,0o750);}
      await restart(f);
      expect(await f.bytes(file)).toEqual(C);
      expect(await f.versionsFor(file)).toMatchObject([{id:source.id,protected:false}]);
      expect(await f.copyBytes(source)).toEqual(B);
      await f.restore(source);
      expect(await f.bytes(file)).toEqual(B);
      const remaining=await f.versionsFor(file);
      expect(remaining).toMatchObject([{sha256:digest(C),protected:false}]);
      expect(await f.copyBytes(remaining[0])).toEqual(C);
    }));

  test('R5 review follows the exact held ID across two moves and reuse of the original path',()=>
    fixture({versions:2},async f=>{
      const file='first.txt',target=f.absolute(file),moved='final.txt';
      for(const value of [A,B,C])await f.put(file,value);
      const chosen=(await f.items(file)).find(copy=>copy.sha256===digest(B));
      const server=await f.current(),publish=server.renameAtomic.bind(server);
      jest.spyOn(server,'renameAtomic').mockImplementationOnce(async(...args)=>{
        await publish(...args);
        throw Object.assign(new Error('Lost rename acknowledgement'),{code:'ECONNRESET'});
      });
      await expect(f.restore(chosen)).rejects.toMatchObject({code:'outcome_unknown'});
      const entry=await restart(f);
      const held=entry.items[0].backupId;
      expect((await f.versionsFor(file)).find(copy=>copy.id===held)).toMatchObject({protected:true,sha256:digest(C)});
      await move(f,file,'next.txt');
      await move(f,'next.txt',moved);
      await f.put(file,A);
      const other=await prepareBackup(f.context(),target,{expectedSha256:digest(A)});
      await other.finish('unknown');
      await restart(f);
      const release=reservePaths(f.p.config,[f.absolute(moved)]);
      try {await expect(review(f,entry)).rejects.toMatchObject({code:'path_busy'});}
      finally {release();}
      expect((await restart(f)).reviewed).not.toBe(true);
      await expect(releaseReviewedBackup(f.p.config,target,randomUUID(),f.context())).rejects.toMatchObject({code:'backup_unavailable'});
      expect(await f.versionsFor(file)).toMatchObject([{id:other.id,protected:true}]);
      await review(f,entry);
      expect((await restart(f)).reviewed).toBe(true);
      const retained=await f.versionsFor(moved);
      expect(retained.map(v=>v.id).sort()).toEqual([held,chosen.id].sort());
      expect(retained.every(copy=>!copy.protected)).toBe(true);
      expect(await f.versionsFor(file)).toMatchObject([{id:other.id,protected:true}]);
      expect(await f.bytes(file)).toEqual(A);
      expect(await f.bytes(moved)).toEqual(B);
    }));

  test('R6 review in reverse order defers pruning while another operation requires protection',()=>
    fixture({},async f=>{
      const file='pending.txt',path=f.absolute(file);
      await f.put(file,A);
      const first=await prepareBackup(f.context(),path,{expectedSha256:digest(A)});
      await first.finish('unknown');
      await f.put(file,B);
      const last=await prepareBackup(f.context(),path,{expectedSha256:digest(B)});
      await last.finish('unknown');
      await restart(f);
      await releaseReviewedBackup(f.p.config,path,last.id,f.context());
      const rows=await f.versionsFor(file);
      expect(rows.find(copy=>copy.id===first.id).protected).toBe(true);
      expect(rows.find(copy=>copy.id===last.id).protected).toBe(false);
      await expect(deleteManagedBackup(f.context(),path,last.id)).rejects.toMatchObject({code:'backup_protected'});
      await releaseReviewedBackup(f.p.config,path,first.id,f.context());
      expect(await f.versionsFor(file)).toMatchObject([{id:last.id,sha256:digest(B),protected:false}]);
    }));

  test('R7 verification refuses a damaged held copy, preserving the previous version and the open review',()=>
    fixture({},async f=>{
      const file='held.txt',path=f.absolute(file);
      await f.put(file,A);
      await f.put(file,B);
      const [old]=await f.versionsFor(file);
      const held=await prepareBackup(f.context(),path,{expectedSha256:digest(B)});
      await held.finish('unknown');
      const trace=new Trace(f.p.journal,f.p.traceTarget(),'User','restore',f.p.guard());
      await trace.mark(path,'sending',digest(C),held.id);
      await trace.finish('unknown');
      const selected=(await f.versionsFor(file)).find(copy=>copy.id===held.id);
      const writer=location==='local'?localFs:f.fx.sftp;
      const overwrite=bytes=>writer.put(Readable.from([bytes]),selected.backupPath,{flags:'w'});
      await overwrite(Buffer.alloc(B.length,82));
      const entry=await restart(f);
      await expect(review(f,entry)).rejects.toMatchObject({code:'backup_unavailable'});
      expect((await restart(f)).reviewed).not.toBe(true);
      expect((await f.versionsFor(file)).find(copy=>copy.id===held.id).protected).toBe(true);
      expect(await f.copyBytes(old)).toEqual(A);
      await overwrite(B);
      const connect=jest.spyOn(f.p,'connect');
      if(location==='local')await f.p.disconnect();
      await review(f,entry);
      if(location==='local')expect(connect).not.toHaveBeenCalled();
      expect((await restart(f)).reviewed).toBe(true);
      expect(await f.versionsFor(file)).toMatchObject([{id:held.id,protected:false}]);
    }));

  test('R8 an earlier pending operation cannot erase the source of a later refused restore',()=>
    fixture({},async f=>{
      const file='deferred.txt',name=f.absolute(file);
      await f.put(file,A);
      const old=await prepareBackup(f.context(),name,{expectedSha256:digest(A)});
      await old.finish('unknown');
      await f.put(file,B);
      await f.put(file,C);
      const source=(await f.items(file)).find(copy=>copy.sha256===digest(B));
      await f.fx.sftp.chmod(f.site,0o500);
      try {await expect(f.restore(source)).rejects.toBeDefined();}
      finally {await f.fx.sftp.chmod(f.site,0o750);}
      await restart(f);
      expect((await f.versionsFor(file)).length).toBeGreaterThan(1);
      await releaseReviewedBackup(f.p.config,name,old.id,f.context());
      expect(await f.versionsFor(file)).toMatchObject([{id:source.id,protected:false}]);
      expect(await f.bytes(file)).toEqual(C);
      expect(await f.copyBytes(source)).toEqual(B);
    }));

  test('R9 a refused create preserves the selected older source after a limit reduction',()=>
    fixture({versions:2},async f=>{
      const file='reduced.txt';
      await f.put(file,A);
      await f.put(file,B);
      await f.manual(file);
      const source=(await f.items(file,true)).find(copy=>copy.sha256===digest(A));
      f.settings.backup.versions=1;
      expect(f.p.config.backup.versions).toBe(1);
      await f.fx.sftp.chmod(f.site,0o500);
      try {await expect(f.restore(source)).rejects.toBeDefined();}
      finally {await f.fx.sftp.chmod(f.site,0o750);}
      expect(await f.versionsFor(file)).toMatchObject([{id:source.id,protected:false}]);
      expect(await f.copyBytes(source)).toEqual(A);
      await expect(f.bytes(file)).rejects.toMatchObject({code:2});
    }));
});
