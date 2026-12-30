'use strict';
const {randomUUID}=require('node:crypto');
const {utils}=require('ssh2');
const {using,A,B,C}=require('./backupMatrix.fixture');
const {Project}=require('../../src/access/project');
const {newConnection}=require('../../src/access/state');
const {digest}=require('../../src/access/storage');
const FileService=require('../../src/core/fileService').default;
const {remoteFiles}=require('../../src/remote/files');
const localFs=require('../../src/core/localFs').default;
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
const file='method.txt';
const read=f=>f.call('remote_read',{path:file});
const write=async(f,body,extra={})=>f.mutation('remote_write',{path:file,mode:'replace',
  expectedRevision:await f.revision(file),content:body.toString(),...extra});

jest.setTimeout(30000);

suite('T24 Remote replacement choices',()=>{
  test('W1 manual and SDK clients share only the explicitly selected profile method',()=>
    using({stage:false},async f=>{
      await f.put(file,A);
      const project=f.p,server=await f.current();
      const direct=jest.spyOn(server,'openExisting');
      const staged=jest.spyOn(server,'renameAtomic');
      f.ui.selection=[await f.fx.write('input.txt',B)];
      await f.fx.transfers.replace(project,file);
      expect(f.ui.prompts.at(-1).message).toContain('Safe replacement is unavailable');
      expect((await write(f,B)).error.code).toBe('safe_commit_unsupported');
      expect((await read(f)).result.content).toBe(A.toString());
      expect(direct).not.toHaveBeenCalled();
      expect(await f.versionsFor(file)).toEqual([]);
      // The independent SSH service stays usable without a write method.
      const channel=await project.sshClient.exec('printf service-available');
      const chunks=[];
      channel.on('data',chunk=>chunks.push(chunk));
      await new Promise(resolve=>channel.once('close',resolve));
      expect(Buffer.concat(chunks).toString()).toBe('service-available');

      await project.changePolicy({...project.policy,directOverwrite:true});
      const prompts=f.ui.prompts.length;
      const preview=await write(f,B,{dryRun:true});
      expect(preview.result).toMatchObject({status:'ready',replacement:'direct',backupRequired:true});
      expect(direct).not.toHaveBeenCalled();
      f.ui.decisions.push(rows=>{
        const choice=rows.find(row=>row.label==='Replace Existing');
        expect(choice.detail).toContain('direct write');
        expect(choice.detail).toContain(digest(A));
        return choice;
      });
      await f.fx.transfers.replace(project,file);
      expect(await f.bytes(file)).toEqual(B);
      expect((await write(f,C)).result).toMatchObject({status:'updated',replacement:'direct',backupCreated:true});
      expect((await f.versionsFor(file)).map(row=>row.sha256).sort()).toEqual([digest(A),digest(B)].sort());
      expect((await write(f,A)).result).toMatchObject({status:'updated',replacement:'direct',backupCreated:true});
      expect(direct).toHaveBeenCalledTimes(3);
      expect(staged).not.toHaveBeenCalled();
      expect(f.ui.prompts.length).toBe(prompts);
      const copies=await f.versionsFor(file);
      // Ordinary retention keeps its historical anchor and the latest rollback.
      expect(copies.map(row=>row.sha256).sort()).toEqual([digest(A),digest(C)].sort());

      const siblingService=new FileService(f.fx.source,f.fx.source,f.settings);
      const other=new Project(siblingService,project.folder,newConnection('Sibling',undefined,'DEV'),{
        changed(){},canUse:()=>true,legacyCredential:()=>false,secrets:{get:async()=>undefined},
      },false);
      try {
        expect(other.targetId).not.toBe(project.targetId);
        expect(other.policy.directOverwrite).toBe(false);
        await other.explicit('files');
        await other.run(other.config,'fixture',f.absolute(file),async()=>{
          const files=remoteFiles(other);
          const source=await files.stat(file,true);
          await expect(files.write(file,B,{mode:'replace',expectedRevision:source.revision}))
            .rejects.toMatchObject({code:'safe_commit_unsupported'});
        });
      } finally {siblingService.dispose();}
      await f.cycle('PROD');
      expect(project.policy.directOverwrite).toBe(false);
      expect((await write(f,C)).error.code).toBe('safe_commit_unsupported');
      await f.cycle('DEV');
      expect(project.policy.directOverwrite).toBe(true);
      expect((await read(f)).result.content).toBe(A.toString());
      expect((await write(f,B)).result.replacement).toBe('direct');
    }));

  test('W2 the target disappears at direct open, neither CREATE nor a retry is sent',()=>
    using({stage:false},async f=>{
      const name=f.absolute(file);
      await f.put(file,A);
      await f.p.changePolicy({...f.p.policy,directOverwrite:true});
      const server=await f.current(),open=server.openExisting.bind(server);
      const disappear=jest.spyOn(server,'openExisting').mockImplementationOnce(async path=>{
        await f.fx.sftp.unlink(path);
        return open(path);
      });
      f.operations.length=0;
      const result=await write(f,B);
      expect(result.ok).toBe(false);
      expect(result.error.code).toBe('stale_revision');
      expect(disappear).toHaveBeenCalledTimes(1);
      const writes=f.operations.filter(op=>op.name==='open' && op.path===name && op.value!=='r');
      expect(writes).toHaveLength(1);
      const flags=utils.sftp.OPEN_MODE;
      expect(writes[0].value).toBe(flags.TRUNC|flags.WRITE);
      expect(writes[0].value & flags.CREAT).toBe(0);
      await expect(f.bytes(file)).rejects.toMatchObject({code:2});
      expect(await f.copyBytes((await f.versionsFor(file))[0])).toEqual(A);
    }));

  test('W3 safe even when direct is allowed, no fallback on conflict, quota or server refusal',()=>
    using({stage:true},async f=>{
      await f.put(file,A);
      await f.p.changePolicy({...f.p.policy,directOverwrite:true});
      const server=await f.current();
      const direct=jest.spyOn(server,'openExisting');
      const safe=jest.spyOn(server,'renameAtomic');
      const first=await f.revision(file);
      expect((await write(f,B)).result).toMatchObject({status:'updated',replacement:'safe'});
      expect((await write(f,C,{expectedRevision:first})).error.code).toBe('stale_revision');
      expect(await f.bytes(file)).toEqual(B);
      const noSpace=jest.spyOn(localFs,'put').mockRejectedValueOnce(Object.assign(new Error('quota'),{code:'ENOSPC'}));
      try {expect((await write(f,C)).error.code).toBe('backup_unavailable');}
      finally {noSpace.mockRestore();}
      expect(safe).toHaveBeenCalledTimes(1);
      expect(await f.bytes(file)).toEqual(B);
      await f.fx.sftp.chmod(f.site,0o500);
      try {expect((await write(f,C)).error.code).toBe('permission_denied');}
      finally {await f.fx.sftp.chmod(f.site,0o750);}
      expect(safe).toHaveBeenCalledTimes(2);
      expect(direct).not.toHaveBeenCalled();
      expect(f.unlinkCount(file)).toBe(0);
      expect((await read(f)).result.content).toBe(B.toString());
    }));

  test('W4 a lost safe replacement acknowledgement is unknown, duplicate ID and verification do not resend',()=>
    using({stage:true},async f=>{
      await f.put(file,A);
      await f.p.changePolicy({...f.p.policy,directOverwrite:true});
      const server=await f.current(),rename=server.renameAtomic.bind(server);
      const direct=jest.spyOn(server,'openExisting');
      const safe=jest.spyOn(server,'renameAtomic').mockImplementationOnce(async (...args)=>{
        await rename(...args);
        throw Object.assign(new Error('Synthetic loss after successful rename'),{code:'ECONNRESET'});
      });
      const intent={requestId:randomUUID(),path:file,mode:'replace',content:B.toString(),expectedRevision:await f.revision(file)};
      const outcome=await f.mutation('remote_write',intent);
      expect(outcome).toMatchObject({ok:false,status:'unknown',error:{code:'outcome_unknown'}});
      const repeated=await f.mutation('remote_write',intent);
      expect(repeated).toMatchObject({ok:false,status:'unknown',operationId:outcome.operationId});
      expect((await read(f)).result.content).toBe(B.toString());
      expect(safe).toHaveBeenCalledTimes(1);
      expect(direct).not.toHaveBeenCalled();
      const [copy]=await f.versionsFor(file);
      expect(copy.protected).toBe(true);
      expect(await f.copyBytes(copy)).toEqual(A);
    }));
});
