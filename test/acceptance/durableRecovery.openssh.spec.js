'use strict';
// Capture only the test operation's already persisted record. Reload each
// snapshot into a separate Journal as if the host had stopped at this point.
// The live batch continues exactly once on OpenSSH, without touching editor
// processes. The installed real-window restart is qualified separately.
const fs=require('node:fs/promises');
const path=require('node:path');
const {randomUUID}=require('node:crypto');
const {using,A,B,C}=require('./backupMatrix.fixture');
const {Journal}=require('../../src/access/trace');
const {digest}=require('../../src/access/storage');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;

async function recover(f,packet){
  const root=path.join(f.fx.root,'recovery-'+randomUUID());
  const dir=path.join(root,'activity',f.p.connectionId);
  await fs.mkdir(dir,{recursive:true,mode:0o700});
  await fs.writeFile(path.join(dir,packet.file),packet.bytes,{flag:'wx',mode:0o600});
  const reopened=new Journal(root,f.p.connectionId);
  await reopened.load();
  const [entry]=reopened.entries();
  expect(entry.phase).toBeUndefined();
  expect(entry.ended).toEqual(expect.any(Number));
  expect(entry.operationId).toBe(packet.id);
  if(packet.requestId)expect(entry.requestId).toBe(packet.requestId);
  await reopened.clearCompleted();
  const second=new Journal(root,f.p.connectionId);
  await second.load();
  expect(second.entries()).toHaveLength(1);
  expect(second.entries()[0]).toMatchObject({operationId:packet.id,interrupted:true,status:entry.status});
  if(packet.requestId)expect(second.entries()[0].requestId).toBe(packet.requestId);
  await second.review(packet.id);
  await second.clearCompleted();
  expect(second.entries()).toHaveLength(0);
  return entry;
}

function checkpoints(f){
  const events=[];
  const journal=f.p.journal;
  const persist=journal.save.bind(journal);
  jest.spyOn(journal,'save').mockImplementation(async entry=>{
    const file=entry.operationId+'.record';
    const disk=path.join(f.p.folder.root,'activity',entry.connectionId,file);
    const read=async point=>{
      const bytes=await fs.readFile(disk);
      expect(digest(bytes.subarray(65))).toBe(bytes.subarray(0,64).toString('utf8'));
      const prior=JSON.parse(bytes.subarray(65).toString('utf8'));
      events.push({point,id:entry.operationId,file,requestId:entry.requestId,bytes,
        states:prior.items.map(item=>item.state).join(','),status:prior.status});
    };
    if(entry.items.some(item=>item.state==='confirmed'))await read('before');
    await persist(entry);
    await read('after');
  });
  return events;
}

suite('T56 interrupted releases and persisted receipt reconstruction',()=>{
  test.each(['Local','Remote'])('%s partial three-file batch and interruption after sending',async mode=>{
    await using({mode,versions:2},async f=>{
      const names=['first.txt','second.txt','third.txt'];
      for(const name of names)await f.put(name,A);
      const input={paths:names,requestId:randomUUID()};
      if(f.remote)input.expectedRevisions=Object.fromEntries(await Promise.all(names.map(async name=>[name,await f.revision(name)])));
      const events=checkpoints(f);
      const before=f.p.journal.entries().length;
      const result=await f.call('delete_files',input);
      expect(result.ok).toBe(true);
      expect(f.p.journal.entries()).toHaveLength(before+1);
      const saved=events.filter(row=>row.status==='pending'&&row.requestId===input.requestId);
      const pick=(states,point='after')=>{
        const packet=saved.find(item=>item.states===states&&item.point===point);
        expect(!!packet).toBe(true);
        return packet;
      };
      const cases=[
        [pick('not_sent,not_sent,not_sent'),'cancelled',['not_sent','not_sent','not_sent']],
        [pick('sending,not_sent,not_sent','before'),'unknown',['unknown','not_sent','not_sent']],
        [pick('confirmed,not_sent,not_sent'),'partial',['confirmed','not_sent','not_sent']],
        [pick('confirmed,sending,not_sent','before'),'unknown',['confirmed','unknown','not_sent']],
        [pick('confirmed,confirmed,confirmed'),'completed',['confirmed','confirmed','confirmed']],
      ];
      const operations=f.operations.length;
      for(const [packet,status,states] of cases){
        const entry=await recover(f,packet);
        expect(entry.status).toBe(status);
        expect(entry.items.map(item=>item.state)).toEqual(states);
        expect(entry.operationId).toBe(result.operationId);
        for(const row of entry.items.filter(item=>item.state!=='not_sent')){
          expect(row.sha256).toBe(digest(A));
          expect(row.backupId).toBeTruthy();
        }
      }
      expect(f.operations.length).toBe(operations);
      for(const name of names){
        expect(f.unlinkCount(name)).toBe(1);
        await expect(f.bytes(name)).rejects.toMatchObject({code:2});
      }
    });
  },45000);

  test.each(['Local','Remote'])('%s interrupted restore retains selected and rollback identities',async mode=>{
    await using({mode,versions:2},async f=>{
      const file='current.txt';
      for(const version of [A,B,C])await f.put(file,version);
      const versions=await f.items(file);
      const b=versions.find(row=>row.sha256===digest(B));
      expect(b).toBeTruthy();
      const events=checkpoints(f);
      await f.restore(b);
      expect(await f.bytes(file)).toEqual(B);
      const packet=events.find(row=>row.status==='pending'&&row.states==='sending'&&row.point==='before');
      expect(!!packet).toBe(true);
      const operations=f.operations.length;
      const recovered=await recover(f,packet);
      expect(recovered).toMatchObject({status:'unknown',items:[{state:'unknown',path:f.absolute(file)}]});
      expect(f.operations.length).toBe(operations);
      const after=await f.versionsFor(file);
      expect(after.some(row=>row.id===b.id&&row.sha256===digest(B))).toBe(true);
      expect(after.some(row=>row.id===recovered.items[0].backupId&&row.sha256===digest(C))).toBe(true);
      expect(await f.bytes(file)).toEqual(B);
    });
  },40000);
});
