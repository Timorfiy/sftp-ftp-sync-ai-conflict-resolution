'use strict';
// Only the editor is simulated. Inspect an independent copy of the durable
// Activity record at the first deletion on a disposable loopback FTP server.
const fs=require('node:fs/promises');
const path=require('node:path');
const {scenario}=require('./networkLifecycle.fixture');
const {Journal,Trace}=require('../../src/access/trace');
const {removeRemote}=require('../../src/fileHandlers/remove');
const {withActivityInvocation,activityStore}=require('../../src/modules/activity');
const {progressSummary}=require('../../src/commands/commandSetProfile');

const root='/site/old';
const files=[root+'/a.txt',root+'/nested/b.txt',root+'/z.txt'];
const paths=[...files,root+'/nested',root].sort();
const remove=(f,file='old')=>withActivityInvocation('selection',()=>removeRemote(f.uri(file)));

afterEach(()=>{
  jest.restoreAllMocks();
  activityStore.reset();
});

test.each([false,true])('T56 folder deletion keeps every pending path after interruption, backup=%s',async backup=>{
  await scenario({backup},async f=>{
    await f.connect();
    for (const file of files) if (!backup || file!==files[1]) await f.box.seed(file,'synthetic');
    const journal=f.p.journal;
    const save=journal.save.bind(journal);
    const copy=path.join(f.storage,'checkpoint');
    let first,summary,added=false;
    jest.spyOn(journal,'save').mockImplementation(async(entry,...args)=>{
      await save(entry,...args);
      // When backing up, introduce a nested folder during the first copy.
      // The final inventory must cover it and preserve the original holds.
      if (!added && entry.items.some(item=>item.backupPending)) {
        await f.box.seed(files[1],'synthetic');
        added=true;
      }
      if (!first && entry.items.some(item=>item.state==='sending')) {
        expect(f.count('DELE','RMD')).toBe(0);
        first=entry.items.map(item=>item.path).sort();
      }
      if (!summary && entry.items.some(item=>item.state==='confirmed')) {
        expect(f.count('DELE')).toBe(1);
        summary=progressSummary([entry]);
        await fs.cp(path.join(f.storage,'activity'),path.join(copy,'activity'),{recursive:true});
      }
    });
    await remove(f);
    expect(added).toBe(backup);
    const [finished]=journal.entries();
    expect(finished.status).toBe('completed');
    expect(finished.items.map(row=>row.path).sort()).toEqual(paths);
    expect(finished.items.every(row=>row.state==='confirmed' && !row.backupPending)).toBe(true);
    expect(await f.box.exists(root)).toBe(false);
    expect(first).toEqual(paths);
    expect(summary).toBe('1 confirmed · 4 remaining');

    const restarted=new Journal(copy,f.p.connectionId);
    await restarted.load();
    await restarted.clearCompleted();
    const [record]=restarted.entries();
    expect(record).toMatchObject({operationId:finished.operationId,status:'partial',interrupted:true});
    expect(record.items.map(row=>row.path).sort()).toEqual(paths);
    for (const item of record.items) {
      expect(item.state).toBe(item.path===files[0]?'confirmed':'not_sent');
      expect(!!item.backupId).toBe(backup && files.includes(item.path));
    }
    expect(f.count('DELE')).toBe(3);
    expect(f.count('RMD')).toBe(2);
  });
},30000);

test.each([false,true])('T56 failure to save the folder plan prevents all deletions, backup=%s',async backup=>{
  await scenario({backup},async f=>{
    await f.connect();
    for(const file of files)await f.box.seed(file,'unchanged');
    jest.spyOn(Trace.prototype,'plan').mockRejectedValueOnce(new Error('No storage available'));
    await expect(remove(f)).rejects.toThrow('No storage available');
    expect(f.count('DELE','RMD')).toBe(0);
    for(const file of files)expect(String(await f.box.read(file))).toBe('unchanged');
  });
},30000);

test('T56 a single deletion still writes one intent and one confirmation',async()=>{
  await scenario({},async f=>{
    await f.connect();
    await f.box.seed('/site/single.txt','synthetic');
    const steps=[];
    const journal=f.p.journal;
    const save=journal.save.bind(journal);
    jest.spyOn(journal,'save').mockImplementation(async(entry,...args)=>{
      await save(entry,...args);
      if(!entry.ended)steps.push(entry.items.map(item=>item.state));
    });
    await remove(f,'single.txt');
    expect(steps).toEqual([['sending'],['confirmed']]);
    expect(f.count('DELE')).toBe(1);
  });
});

test.each(['size','mtime','digest'])('T44 T56 a changed file stops a folder deletion, detected by %s',async change=>{
  const backup=change==='digest';
  await scenario({backup},async f=>{
    await f.connect();
    for (const file of files)await f.box.seed(file,'original');
    // Same-size replacement with restored mtime requires the backup digest.
    const changed=change==='size'?'a different server version':'modified';
    const time=change==='mtime'?new Date('2026-09-24T12:00:00Z'):undefined;
    const mark=Trace.prototype.mark;
    let injected=false;
    jest.spyOn(Trace.prototype,'mark').mockImplementation(async function(name,state,...args){
      await mark.call(this,name,state,...args);
      if(name===files[1] && state==='sending'){
        await f.box.seed(name,changed,time);
        injected=true;
      }
    });
    await expect(remove(f)).rejects.toThrow('The target changed during deletion');
    expect(injected).toBe(true);
    expect(f.count('DELE','RMD')).toBe(1);
    if(!backup)expect(f.count('RETR')).toBe(0);
    expect(await f.box.exists(files[0])).toBe(false);
    expect(String(await f.box.read(files[1]))).toBe(changed);
    expect(String(await f.box.read(files[2]))).toBe('original');
    const [entry]=f.p.journal.entries();
    expect(entry.status).toBe('partial');
    expect(Object.fromEntries(entry.items.map(row=>[row.path,row.state]))).toEqual({
      [files[0]]:'confirmed',[files[1]]:'refused',[files[2]]:'not_sent',
      [root+'/nested']:'not_sent',[root]:'not_sent',
    });
  });
},30000);
