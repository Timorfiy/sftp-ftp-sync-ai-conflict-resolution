'use strict';
// A separate real private directory per case. Read the actual flushed files
// in a new Journal and ensure no plan or open resource can be resumed.
const fs=require('node:fs/promises');
const path=require('node:path');
const os=require('node:os');
const {randomUUID}=require('node:crypto');
const {Journal,Trace,needsReview}=require('../../src/access/trace');
const {RedactionScope}=require('../../src/security/redaction');
const {digest,readPrivate,writePrivate}=require('../../src/access/storage');
const {progressSummary}=require('../../src/commands/commandSetProfile');
jest.mock('vscode',()=>({workspace:{isTrusted:true}}));
jest.setTimeout(90000);

let root,journal,target,dir;
const file=i=>'/public/images/file-'+String(i).padStart(6,'0')+'.jpg';
const rows=n=>Array.from({length:n},(_,i)=>({path:file(i)}));
const start=()=>new Trace(journal,target,'User','upload folder',()=>{});
const open=async()=>{
  const existing=new Journal(root,target.connectionId);
  await existing.load();
  return existing;
};
const pathFor=trace=>path.join(dir,trace.entry.operationId+'.record');
beforeEach(async()=>{
  root=await fs.mkdtemp(path.join(os.tmpdir(),'activity-records-'));
  target={connectionId:randomUUID(),targetId:digest(randomUUID()),profile:'DEV',environment:'DEV'};
  dir=path.join(root,'activity',target.connectionId);
  journal=new Journal(root,target.connectionId);
});
afterEach(async()=>{
  jest.restoreAllMocks();
  await fs.rm(root,{recursive:true,force:true});
});

test('T56 redacted names remain separate and keep their original receipts after credentials change',async()=>{
  const trace=start();
  const scope=new RedactionScope();
  const a=randomUUID(),b=randomUUID();
  const paths=[a,b].map(x=>'/public/'+x+'.txt');
  const backupId=randomUUID();
  try{
    scope.register(a);
    scope.register(b);
    await trace.plan(paths.map(path=>({path})));
    await trace.holdBackup(paths[0],backupId);
  }finally{scope.dispose();}
  trace.backupFinished(paths[0],backupId);
  await trace.mark(paths[0],'confirmed');
  await trace.mark(paths[1],'sending');
  const raw=await fs.readFile(pathFor(trace),'utf8');
  expect(raw).not.toContain(a);
  expect(raw).not.toContain(b);
  const [restored]=(await open()).entries();
  expect(restored.items).toEqual([
    {path:'/public/[REDACTED].txt',state:'confirmed',backupId,backupPending:false},
    {path:'/public/[REDACTED].txt',state:'unknown'},
  ]);
});

test.each([1,32,64,65,257])('T56 plan with %i items keeps exact confirmed, uncertain and remaining states',async count=>{
  const trace=start();
  await trace.plan(rows(count));
  await trace.plan(rows(count));
  const n=Math.min(35,count-1);
  for(let i=0;i<n;++i){
    await trace.mark(file(i),'sending');
    await trace.mark(file(i),'confirmed',digest(file(i)));
  }
  await trace.mark(file(n),'sending');
  const current=journal.entries();
  expect(current).toHaveLength(1);
  expect(current[0].items).toHaveLength(count);
  if(count>64){
    expect(progressSummary(current)).toContain(n+' confirmed');
    expect(progressSummary(current)).toContain((count-n-1)+' remaining');
    expect((await fs.readdir(dir)).filter(n=>n.endsWith('.items'))).toHaveLength(Math.ceil(count/32));
  }
  const restart=await open();
  await restart.clearCompleted();
  const [entry]=restart.entries();
  expect(entry).toMatchObject({operationId:trace.entry.operationId,status:'unknown',interrupted:true});
  expect(entry.items).toHaveLength(count);
  for(const [index,row] of entry.items.entries()){
    expect(row.path).toBe(file(index));
    expect(row.state).toBe(index<n?'confirmed':index===n?'unknown':'not_sent');
    if(index<n)expect(row.sha256).toBe(digest(file(index)));
  }
  expect(await fs.readdir(dir)).toEqual([path.basename(pathFor(trace))]);
  const final=await open();
  expect(final.entries()).toEqual([entry]);
  await final.review(entry.operationId);
  await final.clearCompleted();
  expect(await fs.readdir(dir)).toEqual([]);
});

test.each(['none','empty','confirmed'])('T56 a reload during page publication preserves the whole plan, prior header %s',async prior=>{
  const trace=start();
  const planned=rows(512);
  if(prior==='empty')await trace.start();
  if(prior==='confirmed'){
    await trace.plan(planned.slice(0,1));
    await trace.mark(file(0),'confirmed');
  }
  const header=pathFor(trace);
  const rename=fs.rename;
  let reopened;
  jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
    if(to===header+'.96.items'&&!reopened){
      expect((await fs.readdir(dir)).filter(n=>n.endsWith('.items'))).toHaveLength(3);
      reopened=await open();
    }
    return rename(from,to);
  });
  await trace.plan(planned);
  expect((await readPrivate(header)).itemCount).toBe(512);
  expect((await fs.readdir(dir)).filter(n=>n.endsWith('.items'))).toHaveLength(16);
  expect(reopened.entries()[0].items).toHaveLength(512);
  const crash=path.join(root,'snapshot');
  await fs.cp(dir,path.join(crash,'activity',target.connectionId),{recursive:true});
  const restored=new Journal(crash,target.connectionId);
  await restored.load();
  const [entry]=restored.entries();
  expect(entry.items).toHaveLength(512);
  expect(entry.items.filter(item=>item.state==='confirmed')).toHaveLength(prior==='confirmed'?1:0);
  expect(entry.status).toBe(prior==='confirmed'?'partial':'cancelled');
  await trace.finish('cancelled');
  expect(reopened.entries()[0].status).toBe(entry.status);
});

test('T56 the last settling transfer releases the live journal for a fresh disk read',async()=>{
  const trace=start();
  await trace.plan(rows(1));
  await trace.mark(file(0),'sending');
  let success,failure;
  const completed=new Promise(resolve=>{success=resolve;});
  const rejected=new Promise((_,reject)=>{failure=reject;});
  journal.retainUntilSettled(new Set([completed,rejected]));
  success();
  await completed;
  const active=await open();
  expect(active.entries()[0]).toBe(trace.entry);
  expect(active.entries()[0].status).toBe('pending');
  await trace.mark(file(0),'confirmed');
  await trace.finish('completed');
  failure(new Error('Other transfer stopped'));
  await rejected.catch(()=>{});
  const next=await open();
  expect(next.entries()[0]).not.toBe(trace.entry);
  expect(next.entries()[0]).toEqual(trace.entry);
});

test('T56 an interrupted header update cannot authorize an appended row',async()=>{
  const trace=start();
  await trace.plan(rows(95));
  await trace.mark(file(94),'confirmed');
  const rename=fs.rename;
  const deny=jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
    if(to===pathFor(trace))throw Object.assign(new Error('Synthetic full disk'),{code:'ENOSPC'});
    return rename(from,to);
  });
  await expect(trace.plan([{path:file(95)}])).rejects.toMatchObject({code:'ENOSPC'});
  deny.mockRestore();
  const original=await open();
  const [entry]=original.entries();
  expect(entry.items).toHaveLength(95);
  expect(entry.items.at(-1)).toMatchObject({path:file(94),state:'confirmed'});
  expect(entry.status).toBe('partial');
});

test('T56 an open reader retains the previous bytes while the next record becomes visible',async()=>{
  const trace=start();
  await trace.plan(rows(1));
  const name=pathFor(trace);
  const original=await fs.readFile(name);
  const reader=await fs.open(name,'r');
  const rename=fs.rename;
  let observed;
  try{
    jest.spyOn(fs,'rename').mockImplementationOnce(async(from,to)=>{
      try{return await rename(from,to);}
      finally{observed=await reader.readFile();await reader.close();}
    });
    await trace.mark(file(0),'sending');
    expect(observed).toEqual(original);
    expect((await readPrivate(name)).items[0].state).toBe('sending');
  }finally{await reader.close();}
});

test('T56 replacing a private record reuses the same flushed file after brief Windows contention',async()=>{
  const trace=start();
  await trace.plan(rows(1));
  const name=pathFor(trace);
  const attempts=jest.spyOn(fs,'rename').mockImplementationOnce(async()=>{
    throw Object.assign(new Error('Reader has the old record open'),{code:'EPERM'});
  });
  if(process.platform==='win32'){
    await trace.mark(file(0),'sending');
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(attempts.mock.calls[0]).toEqual(attempts.mock.calls[1]);
    expect((await readPrivate(name)).items[0].state).toBe('sending');
  }else{
    await expect(trace.mark(file(0),'sending')).rejects.toMatchObject({code:'state_unavailable'});
    expect(attempts).toHaveBeenCalledTimes(1);
    expect((await readPrivate(name)).items[0].state).toBe('not_sent');
  }
  expect(await fs.readdir(dir)).toEqual([path.basename(name)]);
});

test.each(['EPERM','EBUSY','EACCES','ENOSPC'])('T56 persistent local %s leaves the old record and refuses the dispatch',async code=>{
  const trace=start();
  await trace.plan(rows(1));
  const name=pathFor(trace);
  const original=await fs.readFile(name);
  const attempts=jest.spyOn(fs,'rename').mockRejectedValue(Object.assign(new Error('Synthetic denial'),{code}));
  await expect(trace.mark(file(0),'sending')).rejects.toMatchObject({code:'state_unavailable'});
  expect(trace.entry.items[0].state).toBe('not_sent');
  expect(attempts).toHaveBeenCalledTimes(process.platform==='win32'&&['EBUSY','EPERM'].includes(code)?5:1);
  expect(await fs.readFile(name)).toEqual(original);
  expect(await fs.readdir(dir)).toEqual([path.basename(name)]);
});

test('T25 T56 a blocked temporary receipt is discarded on reload, never used to authorize a send',async()=>{
  const trace=start();
  await trace.plan(rows(1));
  const original=await fs.readFile(pathFor(trace));
  const busy=Object.assign(new Error('Synthetic open handle'),{code:'EBUSY'});
  const replace=jest.spyOn(fs,'rename').mockRejectedValue(busy);
  const remove=jest.spyOn(fs,'unlink').mockRejectedValue(busy);
  await expect(trace.mark(file(0),'sending')).rejects.toMatchObject({code:'state_unavailable'});
  const staging=replace.mock.calls[0][0];
  expect(remove).toHaveBeenCalledWith(staging);
  expect(await fs.readFile(pathFor(trace))).toEqual(original);
  expect((await readPrivate(staging)).items[0].state).toBe('sending');
  replace.mockRestore();
  const recovered=await open();
  expect(recovered.entries()[0]).toMatchObject({status:'cancelled',items:[{state:'not_sent'}]});
  expect(remove).toHaveBeenCalledTimes(2);
  remove.mockRestore();
  await recovered.clearCompleted();
  await open();
  await expect(fs.stat(staging)).rejects.toMatchObject({code:'ENOENT'});
});

test('T25 T56 reload leaves a live writer, mismatched destinations and unrelated files alone',async()=>{
  const trace=start();
  await trace.plan(rows(1));
  await trace.mark(file(0),'confirmed');
  await trace.finish('completed');
  const fileName=pathFor(trace);
  const other=fileName+'.'+randomUUID()+'.tmp';
  const unrelated=fileName+'.unknown.tmp';
  const damaged=fileName+'.'+randomUUID()+'.tmp';
  const page=fileName+'.32.items.'+randomUUID()+'.tmp';
  const mismatched=fileName+'.64.items.'+randomUUID()+'.tmp';
  const data={operationId:trace.entry.operationId,items:trace.entry.items,offset:32};
  await writePrivate(other,{...trace.entry,connectionId:randomUUID()});
  await writePrivate(unrelated,trace.entry);
  await fs.writeFile(damaged,'incomplete');
  await writePrivate(page,data);
  await writePrivate(mismatched,data);
  const rename=fs.rename;
  jest.spyOn(fs,'rename').mockImplementationOnce(async(from,to)=>{
    await open();
    expect(await fs.readFile(from)).toEqual(await fs.readFile(fileName));
    return rename(from,to);
  });
  await writePrivate(fileName,trace.entry);
  await expect(fs.stat(page)).rejects.toMatchObject({code:'ENOENT'});
  for(const name of [fileName,other,unrelated,damaged,mismatched])await fs.access(name);
});

test('T56 before a failed send no file is marked sent, after a failed acknowledgement verification remains mandatory',async()=>{
  const trace=start();
  await trace.plan(rows(100));
  const name=pathFor(trace)+'.32.items';
  const deny=()=>{
    const rename=fs.rename;
    return jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
      if(to===name)throw Object.assign(new Error('Full'),{code:'ENOSPC'});
      return rename(from,to);
    });
  };
  let fail=deny();
  await expect(trace.mark(file(47),'sending')).rejects.toMatchObject({code:'state_unavailable'});
  fail.mockRestore();
  expect((await readPrivate(name)).items[15].state).toBe('not_sent');
  await trace.mark(file(48),'sending');
  fail=deny();
  await trace.mark(file(48),'confirmed');
  fail.mockRestore();
  expect(trace.entry.items[48].state).toBe('confirmed');
  expect(trace.entry.warning).toBe('activity_write_failed');
  const [entry]=(await open()).entries();
  expect(entry.items[47].state).toBe('not_sent');
  expect(entry.items[48].state).toBe('unknown');
  expect(needsReview(entry)).toBe(true);
});

test.each(['missing','wrong operation','wrong index','damaged'])('T56 %s Activity page cannot be mistaken for an empty batch',async fault=>{
  const a=start(),b=start();
  await a.plan(rows(70));
  await b.plan(rows(70));
  const part=pathFor(a)+'.32.items';
  if(fault==='missing')await fs.unlink(part);
  if(fault==='wrong operation')await fs.copyFile(pathFor(b)+'.32.items',part);
  if(fault==='wrong index')await fs.copyFile(pathFor(a)+'.0.items',part);
  if(fault==='damaged')await fs.writeFile(part,'malformed');
  await expect(open()).rejects.toMatchObject({code:'state_invalid'});
  expect((await fs.stat(pathFor(a))).size).toBeGreaterThan(0);
});

test('T56 oversized completed batches remain reviewable and clean up their own pages',async()=>{
  const trace=start();
  const paths=Array.from({length:1100},(_,i)=>({path:'/'+String(i)+'/'+'x'.repeat(3970)}));
  await trace.plan(paths);
  await trace.mark(paths[1].path,'confirmed');
  await trace.finish('cancelled');
  const first=await open();
  expect(first.entries()[0]).toMatchObject({status:'partial',operationId:trace.entry.operationId});
  expect(first.entries()[0].items).toEqual(trace.entry.items);
  expect((await fs.readdir(dir)).filter(n=>n.endsWith('.items'))).toHaveLength(Math.ceil(paths.length/32));
  await first.clearCompleted();
  expect(await fs.readdir(dir)).toEqual([]);
});

test('T38 T56 page replacement bounds actual bytes while preserving every 256-file checkpoint',async()=>{
  const trace=start();
  const rename=fs.rename;
  let bytes=0,saves=0;
  const count=256;
  jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
    if(path.dirname(to)===dir){bytes+=(await fs.stat(from)).size;saves++;}
    return rename(from,to);
  });
  const began=performance.now();
  await trace.plan(rows(count));
  for(let i=0;i<count;i++){
    await trace.mark(file(i),'sending');
    await trace.mark(file(i),'confirmed',digest(file(i)));
  }
  await trace.finish('completed');
  const elapsedMs=Math.round(performance.now()-began);
  expect(trace.entry.warning).toBeUndefined();
  expect(saves).toBe(2*count+Math.ceil(count/32)+2);
  expect(bytes).toBeLessThan(16000*count);
  expect((await open()).entries()[0].items.every(item=>item.state==='confirmed')).toBe(true);
  console.log(JSON.stringify({checkpointFiles:count,saves,bytes,elapsedMs}));
});
