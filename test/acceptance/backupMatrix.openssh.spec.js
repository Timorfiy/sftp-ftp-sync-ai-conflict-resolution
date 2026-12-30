'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const {Readable}=require('node:stream');
const {using,A,B,C,binary}=require('./backupMatrix.fixture');
const {digest}=require('../../src/access/storage');
const {Journal}=require('../../src/access/trace');
const localFs=require('../../src/core/localFs').default;
const {checkBackupLocation,deleteManagedBackup,releaseReviewedBackup,createBackup}=require('../../src/core/backup');
const {createBackupUri,backupContentProvider}=require('../../src/modules/remoteBackups');
const {renameRemote}=require('../../src/fileHandlers/rename');
const {handleCtxFromUri}=require('../../src/fileHandlers/createFileHandler');
const {renameRemoteFile}=require('../../src/remote/fileActions');
const drop=require('../../src/commands/commandRemoteBackupsDelete').default.handleCommand;
const upath=require('../../src/core/upath').default;
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const pairs=['Local','Remote'].flatMap(mode=>['local','remote'].map(location=>[mode,location]));

jest.setTimeout(45000);

suite.each(['Local','Remote'])('T24 T44 %s first use of a private archive',mode=>{
  test('two simultaneous backups share one verified remote directory creation',()=>using({mode,location:'remote'},async f=>{
    for(const name of ['left.txt','right.txt'])await f.put(name,A);
    const remote=await f.current();
    const mkdir=remote.mkdir.bind(remote);
    let active=0,peak=0,calls=0;
    const spy=jest.spyOn(remote,'mkdir').mockImplementation(async dir=>{
      ++calls;
      peak=Math.max(peak,++active);
      try {
        await new Promise(resolve=>setTimeout(resolve,150));
        return await mkdir(dir);
      } finally {--active;}
    });
    const sent=await Promise.allSettled([f.put('left.txt',B),f.put('right.txt',C)]);
    spy.mockRestore();
    expect({calls,peak}).toEqual({calls:1,peak:1});
    expect(sent.map(row=>row.status)).toEqual(['fulfilled','fulfilled']);
    for(const [name,value] of [['left.txt',B],['right.txt',C]]){
      expect(await f.bytes(name)).toEqual(value);
      const versions=await f.versionsFor(name);
      expect(versions).toHaveLength(1);
      expect(await f.copyBytes(versions[0])).toEqual(A);
    }
  }));
});

async function denyBackup(f) {
  const {root}=await checkBackupLocation(f.context());
  if(f.p.config.backup.location==='local') {
    const put=localFs.put.bind(localFs);
    const deny=jest.spyOn(localFs,'put').mockImplementation((source,destination,...args)=>{
      if(destination.endsWith('.bak'))throw Object.assign(new Error('Synthetic quota'),{code:'ENOSPC'});
      return put(source,destination,...args);
    });
    return ()=>deny.mockRestore();
  }
  await f.fx.sftp.chmod(root,0o500);
  return ()=>f.fx.sftp.chmod(root,0o700);
}

suite.each(pairs)('T24 %s with %s copies',(mode,location)=>{
  const fixture=(extra,work)=>using({mode,location,...extra},work);

  test.each(['manual','MCP'])('D1 %s deletion never starts without a verified copy, then restores exactly B',driver=>
    fixture({versions:1},async f=>{
      for(const [name,body] of [['regular.txt',B],['binary.png',binary]]) {
        await f.put(name,A);
        await f.put(name,body);
        const [prior]=await f.versionsFor(name);
        expect(prior.sha256).toBe(digest(A));
        expect(await f.copyBytes(prior)).toEqual(A);
        expect(await f.bytes(name)).toEqual(body);
        const remove=()=>driver==='manual'?f.manual(name):f.mcp(name);
        if(driver==='MCP') {
          const dry=await f.mcp(name,true);
          expect(dry).toMatchObject({ok:true,item:{status:'ready',backupRequired:true}});
        }
        const release=await denyBackup(f);
        try {
          if(driver==='manual')await expect(remove()).rejects.toBeDefined();
          else expect((await remove()).ok).toBe(false);
          expect(f.unlinkCount(name)).toBe(0);
          expect(await f.bytes(name)).toEqual(body);
          expect(await f.copyBytes(prior)).toEqual(A);
        } finally {await release();}
        const result=await remove();
        if(driver==='MCP')expect(result).toMatchObject({ok:true,item:{status:'deleted',backupCreated:true}});
        else expect(f.ui.prompts.at(-1).detail).toContain('Verified '+location+' backup required');
        expect(f.unlinkCount(name)).toBe(1);
        await expect(f.bytes(name)).rejects.toMatchObject({code:2});
        await f.cycle();
        const deleted=await f.items(name,true);
        expect(deleted).toHaveLength(1);
        expect(deleted[0]).toMatchObject({sha256:digest(body),deleted:true,protected:false});
        expect(await f.copyBytes(deleted[0])).toEqual(body);
        await f.restore(deleted[0]);
        expect(await f.bytes(name)).toEqual(body);
        await expect(f.restore(deleted[0])).rejects.toThrow('new file');
        expect(await f.bytes(name)).toEqual(body);
      }
    }));

  test.each([{versions:0},{onDelete:false},{enabled:false}])('D2 no false delete coverage for %j',options=>
    fixture(options,async f=>{
      const file='no-copy.txt';
      await f.put(file,A);
      await f.put(file,B);
      expect(await f.mcp(file,true)).toMatchObject({ok:true,item:{status:'ready',backupRequired:false}});
      await f.manual(file);
      expect(f.ui.prompts.at(-1).detail).toMatch(/No (delete )?backup\. Cannot undo/);
      const kept=await f.versionsFor(file);
      expect(kept.map(copy=>copy.sha256)).toEqual(options.onDelete===false?[digest(A)]:[]);
      expect(f.unlinkCount(file)).toBe(1);
    }));

  test.each(['manual','MCP'])('D4 %s detects a new file revision during the local intent checkpoint',driver=>
    fixture({versions:1},async f=>{
      const file='changed-after-backup.txt';
      await f.put(file,B);
      const competing=Buffer.alloc(B.length,89);
      const journal=f.p.journal;
      const persist=journal.save.bind(journal);
      let injected=false;
      jest.spyOn(journal,'save').mockImplementation(async entry=>{
        await persist(entry);
        if(injected || !entry.items.some(item=>item.state==='sending' && item.backupId))return;
        const [copy]=await f.versionsFor(file);
        expect(await f.copyBytes(copy)).toEqual(B);
        await f.fx.sftp.put(Readable.from([competing]),f.absolute(file),{flags:'w'});
        injected=true;
      });
      const changed=driver==='manual'?await f.manual(file).then(()=>true,()=>false):(await f.mcp(file)).ok;
      expect(injected).toBe(true);
      expect(f.unlinkCount(file)).toBe(0);
      expect(changed).toBe(false);
      expect(await f.bytes(file)).toEqual(competing);
      expect((await f.versionsFor(file)).every(copy=>!copy.protected)).toBe(true);
    }));

  test('D5 same-size corruption after copying blocks deletion before unlink',()=>
    fixture({versions:1},async f=>{
      const file='verify.png';
      await f.put(file,binary);
      const storage=location==='local'?localFs:await f.current();
      const put=storage.put.bind(storage);
      let changed=0;
      jest.spyOn(storage,'put').mockImplementation(async (source,destination,...args)=>{
        await put(source,destination,...args);
        if(!destination.endsWith('.bak'))return;
        const writer=location==='local'?put:f.fx.sftp.put.bind(f.fx.sftp);
        await writer(Readable.from([Buffer.alloc(binary.length,47)]),destination,{flags:'w'});
        ++changed;
      });
      await expect(f.manual(file)).rejects.toBeDefined();
      expect(changed).toBe(1);
      expect(f.unlinkCount(file)).toBe(0);
      expect(await f.bytes(file)).toEqual(binary);
      expect(await f.versionsFor(file)).toHaveLength(0);
    }));

  test.each(['ok','refused','lost-ack','no-space'])('R1 restore B over C with A/B at limit 2, %s',scenario=>
    fixture({versions:2},async f=>{
      const file='restore.txt',absolute=f.absolute(file);
      for(const value of [A,B,C])await f.put(file,value);
      const versions=await f.items(file);
      const chosen=versions.find(copy=>copy.sha256===digest(B));
      expect(versions).toHaveLength(2);
      expect(await f.copyBytes(chosen)).toEqual(B);
      const remote=await f.current(),rename=remote.renameAtomic.bind(remote);
      let beforeAck;
      const hook=jest.spyOn(remote,'renameAtomic').mockImplementationOnce(async(from,to)=>{
        expect(to).toBe(absolute);
        const during=await f.versionsFor(file);
        const pending=during.find(copy=>copy.protected);
        const source=during.find(copy=>copy.id===chosen.id);
        beforeAck={total:during.length,previous:await f.copyBytes(source),rollback:await f.copyBytes(pending)};
        await expect(deleteManagedBackup(f.context(),absolute,chosen.id)).rejects.toMatchObject({code:'backup_protected'});
        await rename(from,to);
        if(scenario==='lost-ack') {
          f.p.sshClient._client._sock.destroy();
          throw Object.assign(new Error('Dropped acknowledgement'),{code:'ECONNRESET'});
        }
      });
      const restore=()=>f.restore(chosen);
      if(scenario==='no-space') {
        const release=await denyBackup(f);
        try {await expect(restore()).rejects.toBeDefined();}
        finally {await release();}
        expect(hook).not.toHaveBeenCalled();
        expect(await f.bytes(file)).toEqual(C);
        expect((await f.versionsFor(file)).map(row=>row.sha256).sort()).toEqual([digest(A),digest(B)].sort());
        expect(await f.copyBytes(chosen)).toEqual(B);
        return;
      }
      if(scenario==='refused') {
        await f.fx.sftp.chmod(f.site,0o500);
        try {await expect(restore()).rejects.toBeDefined();}
        finally {await f.fx.sftp.chmod(f.site,0o750);}
      } else if(scenario==='lost-ack')await expect(restore()).rejects.toMatchObject({code:'outcome_unknown'});
      else await restore();
      expect(beforeAck).toEqual({total:3,previous:B,rollback:C});
      expect(hook).toHaveBeenCalledTimes(1);
      expect(await f.bytes(file)).toEqual(scenario==='refused'?C:B);
      expect(f.unlinkCount(file)).toBe(0);
      await f.cycle();
      if(scenario==='lost-ack') {
        const recovered=new Journal(f.p.folder.root,f.p.connectionId);
        await recovered.load();
        const unknown=recovered.entries().find(row=>row.action==='restore');
        const all=await f.versionsFor(file);
        const held=all.find(copy=>copy.protected);
        expect(all).toHaveLength(3);
        expect(held.sha256).toBe(digest(C));
        expect(unknown).toMatchObject({status:'unknown',items:[{state:'unknown',backupId:held.id}]});
        await expect(deleteManagedBackup(f.context(),absolute,chosen.id)).rejects.toMatchObject({code:'backup_protected'});
        expect(await f.bytes(file)).toEqual(B);
        await releaseReviewedBackup(f.p.config,absolute,held.id,f.context());
        expect((await f.versionsFor(file)).some(copy=>copy.sha256===digest(A))).toBe(false);
      }
      const retained=await f.items(file);
      expect(retained.map(v=>v.sha256).sort()).toEqual([digest(B),digest(C)].sort());
      expect(retained.every(copy=>!copy.protected)).toBe(true);
      if(scenario==='refused') {
        await f.restore(retained.find(v=>v.sha256===digest(B)));
        expect(await f.bytes(file)).toEqual(B);
      }
      const rollback=(await f.items(file)).find(v=>v.sha256===digest(C));
      await f.restore(rollback);
      expect(await f.bytes(file)).toEqual(C);
    }));

  test('I1 same endpoint and folder, profile switch, move, former and recreated identities',()=>
    fixture({versions:2},async f=>{
      const file='same.txt',next='sub/next.txt';
      await f.put(file,A);
      await f.put(file,B);
      const dev=f.p.targetId;
      const [old]=await f.items(file);
      const preview=createBackupUri(old);
      expect(await backupContentProvider.provideTextDocumentContent(preview)).toBe(A.toString());
      await f.cycle('PROD');
      expect(f.p.config.remotePath).toBe(f.site);
      expect(f.p.targetId).not.toBe(dev);
      expect((await f.items(file))).toHaveLength(0);
      await expect(f.restore(old)).rejects.toBeDefined();
      await expect(drop(old)).rejects.toBeDefined();
      await expect(backupContentProvider.provideTextDocumentContent(preview)).rejects.toBeDefined();
      expect(await f.copyBytes(old)).toEqual(A);
      expect(await f.bytes(file)).toEqual(B);
      await f.put(file,C);
      await f.put(file,B);
      const prod=await f.items(file);
      expect(prod.map(row=>row.sha256).sort()).toEqual([digest(B),digest(C)].sort());
      for(const row of prod)expect(path.dirname(row.backupPath)).not.toBe(path.dirname(old.backupPath));
      await f.cycle('DEV');
      expect(f.p.targetId).toBe(dev);
      expect((await f.items(file)).map(row=>row.id)).toEqual([old.id]);
      const args={files:[{from:file,to:next}]};
      if(f.remote)args.expectedRevisions={[file]:await f.revision(file)};
      const result=await f.mutation('move_files',args);
      expect(result.ok).toBe(true);
      expect(await f.bytes(next)).toEqual(B);
      expect(await f.versionsFor(file)).toHaveLength(0);
      expect((await f.versionsFor(next)).map(row=>row.id)).toEqual([old.id]);
      expect(await f.mcp(next)).toMatchObject({ok:true,item:{status:'deleted'}});
      await f.cycle();
      const gone=await f.items(next,true);
      expect(gone.map(row=>row.sha256).sort()).toEqual([digest(A),digest(B)].sort());
      await f.put(next,C);
      await expect(f.restore(gone[0])).rejects.toThrow('new file');
      expect(await f.bytes(next)).toEqual(C);
      await f.put(next,binary);
      const lifetimes=await f.versionsFor(next);
      expect(new Set(lifetimes.map(row=>row.history.id)).size).toBe(2);
      expect(lifetimes.filter(row=>row.history.deleted)).toHaveLength(2);
      expect(lifetimes.filter(row=>!row.history.deleted).map(row=>row.sha256)).toEqual([digest(C)]);
      for(const row of prod)expect(digest(await f.copyBytes(row))).toBe(row.sha256);
    }));
});

suite.each(['Local','Remote'])('T24 %s move boundaries',mode=>{
  test.each(['manual','MCP'])('I4 %s rechecks both names after journaling before a rename',driver=>
    using({mode},async f=>{
      for (const race of ['source','destination']) {
        const from=race+'-original.txt',to=race+'-next.txt';
        await f.put(from,A);
        await f.put(from,B);
        const [copy]=await f.versionsFor(from);
        const journal=f.p.journal;
        const persist=journal.save.bind(journal);
        const competing=Buffer.alloc(B.length,89);
        let injected=false;
        const hook=jest.spyOn(journal,'save').mockImplementation(async entry=>{
          await persist(entry);
          if(injected || !entry.items.some(item=>item.state==='sending' && item.path===f.absolute(from)))return;
          const dest=race==='destination';
          await f.fx.sftp.put(Readable.from([competing]),f.absolute(dest?to:from),{flags:dest?'wx':'w'});
          injected=true;
        });
        const previous=f.ui.window.showInputBox;
        try {
          if(driver==='MCP') {
            const args={files:[{from,to}]};
            if(f.remote)args.expectedRevisions={[from]:await f.revision(from)};
            expect((await f.mutation('rename_files',args)).ok).toBe(false);
          } else if(f.remote) {
            f.ui.window.showInputBox=async()=>to;
            f.ui.decide=()=> 'Move File';
            await expect(renameRemoteFile(f.p,f.fx.docs,from)).rejects.toBeDefined();
          } else {
            const ctx=handleCtxFromUri(f.ui.Uri.file(f.local(from)));
            await expect(renameRemote(ctx,{newRemotePath:f.absolute(to)})).rejects.toBeDefined();
          }
        } finally {hook.mockRestore();f.ui.window.showInputBox=previous;}
        expect(injected).toBe(true);
        expect(f.operations.filter(row=>row.name==='rename' && row.path===f.absolute(from))).toHaveLength(0);
        expect(await f.bytes(from)).toEqual(race==='source'?competing:B);
        if(race==='destination')expect(await f.bytes(to)).toEqual(competing);
        else await expect(f.bytes(to)).rejects.toMatchObject({code:2});
        expect((await f.versionsFor(from)).map(row=>row.id)).toEqual([copy.id]);
        expect(await f.versionsFor(to)).toHaveLength(0);
      }
    }));
});

suite.each(['Local','Remote'])('T24 %s cleanup after acknowledgement',mode=>{
  test('R2 real refusal to prune a verified server copy does not replay the confirmed replacement',()=>
    using({mode,location:'remote',versions:1},async f=>{
      const file='cleanup.txt';
      await f.put(file,A);
      await f.put(file,B);
      const [old]=await f.versionsFor(file);
      const {root}=await checkBackupLocation(f.context());
      const server=await f.current(),rename=server.renameAtomic.bind(server);
      const attempts=jest.spyOn(server,'renameAtomic').mockImplementationOnce(async(...args)=>{
        await rename(...args);
        await f.fx.sftp.chmod(root,0o500);
      });
      try {
        if(f.remote) {
          f.ui.selection=[await f.fx.write('input.txt',C)];
          f.ui.decisions.push('Replace Existing');
          await f.fx.transfers.replace(f.p,file);
          expect(f.ui.prompts.at(-1).message).toContain('cleanup');
          expect(f.p.journal.entries().find(row=>row.warning==='backup_cleanup_pending'))
            .toMatchObject({status:'completed',items:[{state:'confirmed'}]});
        } else {
          const task=await f.put(file,C);
          expect(task.warnings).toMatchObject([{failureId:'transfer.follow-up'}]);
        }
        expect(attempts).toHaveBeenCalledTimes(1);
        expect(f.operations.filter(row=>row.name==='unlink' && row.path===old.backupPath)).toHaveLength(1);
        expect(f.unlinkCount(file)).toBe(0);
        expect(await f.bytes(file)).toEqual(C);
        expect((await f.versionsFor(file)).map(row=>row.sha256).sort()).toEqual([digest(A),digest(B)].sort());
      } finally {await f.fx.sftp.chmod(root,0o700);}
      await deleteManagedBackup(f.context(),f.absolute(file),old.id);
      expect((await f.versionsFor(file)).map(row=>row.sha256)).toEqual([digest(B)]);
    }));
});

suite.each(['local','remote'])('T24 Local folder with %s copies',location=>{
  test('I2 unindexed legacy copy survives managed pruning and needs explicit target confirmation',()=>
    using({mode:'Local',location,versions:1},async f=>{
      const file='legacy.txt';
      await f.put(file,A);
      const config=f.p.config;
      const storage=location==='local'?{fs:localFs,root:path.join(f.fx.source,'copies'),pathResolver:path}:
        {fs:f.fx.sftp,root:f.archive,pathResolver:upath};
      const copy=await createBackup(f.absolute(file),f.fx.sftp,config.backup,f.site,storage);
      expect(copy.status).toBe('created');
      await f.put(file,B);
      await f.put(file,C);
      const versions=await f.items(file);
      expect(versions).toHaveLength(2);
      const unverified=versions.find(row=>!row.id);
      expect(unverified.backupPath).toBe(copy.path);
      expect(await f.copyBytes(unverified)).toEqual(A);
      await f.cycle('PROD');
      await expect(f.restore(unverified)).rejects.toBeDefined();
      const [selected]=await f.items(file);
      expect(selected.id).toBeUndefined();
      f.ui.decide=()=>undefined;
      await f.restore(selected);
      expect(f.ui.prompts.at(-1).detail).toContain('Legacy copy. Its original connection is unknown.');
      expect(f.ui.prompts.at(-1).detail).toContain('PROD');
      expect(f.ui.prompts.at(-1).detail).toContain(f.absolute(file));
      expect(await f.bytes(file)).toEqual(C);
      f.ui.decide=()=> 'Restore';
      await f.restore(selected);
      expect(await f.bytes(file)).toEqual(A);
      expect(await f.copyBytes(selected)).toEqual(A);
      expect((await f.versionsFor(file)).map(row=>row.sha256)).toEqual([digest(C)]);
    }));

  test.each([false,true])('D3 file appears after verification, deny its backup = %s',deny=>
    using({mode:'Local',location},async f=>{
      const dir='changed',first=dir+'/a.txt',late=dir+'/b.bin';
      await f.fx.sftp.mkdir(f.absolute(dir));
      await f.put(first,A);
      const remote=await f.current(),list=remote.list.bind(remote);
      let calls=0,release,prepared;
      jest.spyOn(remote,'list').mockImplementation(async(name,...args)=>{
        if(name===f.absolute(dir)&&++calls===2) {
          [prepared]=await f.versionsFor(first);
          await f.fx.sftp.put(Readable.from([binary]),f.absolute(late),{flags:'wx'});
          if(deny)release=await denyBackup(f);
        }
        return list(name,...args);
      });
      try {
        if(deny)await expect(f.manual(dir)).rejects.toMatchObject({failureId:'backup.delete-preflight-failed'});
        else await f.manual(dir);
      } finally {await release?.();}
      expect(prepared).toMatchObject({sha256:digest(A),protected:true});
      expect(await f.copyBytes(prepared)).toEqual(A);
      if(deny) {
        expect(f.unlinkCount(first)+f.unlinkCount(late)).toBe(0);
        expect(await f.bytes(first)).toEqual(A);
        expect(await f.bytes(late)).toEqual(binary);
      } else {
        expect(f.unlinkCount(first)).toBe(1);
        expect(f.unlinkCount(late)).toBe(1);
        expect(await f.copyBytes((await f.versionsFor(late))[0])).toEqual(binary);
        await expect(f.fx.sftp.lstat(f.absolute(dir))).rejects.toMatchObject({code:2});
      }
    }));
});
