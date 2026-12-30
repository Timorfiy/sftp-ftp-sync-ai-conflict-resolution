'use strict';
// Linux OpenSSH in a unique UUID directory, real histories, Journal and
// Activity review. The only simulated components are editor input and loss
// of one successful server reply at the file adapter boundary.
const {randomUUID}=require('node:crypto');
const {Readable}=require('node:stream');
const {setTimeout:delay}=require('node:timers/promises');
const {using,A,B,C,binary}=require('./backupMatrix.fixture');
const {ProjectControls}=require('../../src/access/controls');
const {reservePaths}=require('../../src/access/locks');
const {digest}=require('../../src/access/storage');
const {Journal,Trace}=require('../../src/access/trace');
const localFs=require('../../src/core/localFs').default;
const {initBackupCatalog,prepareBackup,deleteManagedBackup,releaseReviewedBackup}=require('../../src/core/backup');
const {remoteFiles}=require('../../src/remote/files');
const {renameRemote}=require('../../src/fileHandlers/rename');
const {handleCtxFromUri}=require('../../src/fileHandlers/createFileHandler');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const pairs=['Local','Remote'].flatMap(mode=>['local','remote'].map(location=>[mode,location]));
jest.setTimeout(30000);

async function restart(f) {
  await f.p.journal.flush();
  const recovered=new Journal(f.p.folder.root,f.p.connectionId);
  await recovered.load();
  initBackupCatalog(f.catalog);
  return recovered.entries().find(row=>row.action==='restore');
}

async function review(f,entry) {
  f.ui.decisions.push(rows=>rows.find(row=>row.review));
  const decide=f.ui.decide;
  f.ui.decide=()=> 'Mark Reviewed';
  try {await ProjectControls.prototype.history.call({},f.p,entry.operationId);}
  finally {f.ui.decide=decide;}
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

suite.each(pairs)('T24 T56 %s with %s backups',(mode,location)=>{
  const fixture=(options,work)=>using({mode,location,versions:1,...options},work);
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
