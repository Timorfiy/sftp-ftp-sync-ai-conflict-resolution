'use strict';
const {cp}=require('node:fs/promises');
const path=require('node:path');
const {using,binary}=require('./backupMatrix.fixture');
const {RemoteView}=require('../../src/remote/explorer');
const {Journal}=require('../../src/access/trace');
const {digest}=require('../../src/access/storage');
const UResource=require('../../src/core/uResource').default;
const suite=process.env.SFTP_SYNC_TEST_LAB ? describe : describe.skip;
jest.setTimeout(30000);

const names=['a.jpg','b.jpg','c.jpg'];
const destination=name=>'archive/'+name;
const changed=Buffer.from(binary).fill(42);

async function fixture(work) {
  return using({mode:'Remote'},async f=>{
    const {p,ui,fx,service,site}=f;
    for (const file of [...names,'archive/keep']) await f.put(file,binary);
    const view=new RemoteView({add(){}},fx.docs);
    const root={isDirectory:true,explorerContext:{fileService:service},
      resource:UResource.makeResource({remote:p.config,remoteId:service.id,fsPath:site})};
    const children=await view.children(p,root,root,'');
    const node=name=>children.find(item=>item.managed.path===name);
    const drop=()=>view.drop(node('archive'),p,names.map(node),null);
    const moves=()=>f.operations.filter(op=>op.name==='rename' && names.some(file=>f.absolute(file)===op.path));
    const receipts=async()=>{
      const journal=new Journal(p.folder.root,p.connectionId);
      await journal.load();
      return journal.entries().filter(row=>row.action==='move');
    };
    const plan=(...states)=>names.map((name,i)=>({
      path:f.absolute(name),destination:f.absolute(destination(name)),state:states[i],
    }));
    ui.prompts=[];
    ui.success=[];
    ui.decide=(_message,options)=>options?.modal?'Move':undefined;
    try {return await work({...f,drop,moves,receipts,plan});}
    finally {view.invalidate();}
  });
}

// Keep the competing writer outside the UI operation's project scope and journal.
async function duringReview(f,action) {
  let arrived,accept;
  const prompt=new Promise(resolve=>{arrived=resolve;});
  const answer=new Promise(resolve=>{accept=resolve;});
  f.ui.decide=(_message,options)=>{
    if(options?.modal) {arrived(true);return answer;}
  };
  const pending=f.drop();
  try {
    expect(await Promise.race([prompt,pending.then(()=>false)])).toBe(true);
    await action();
  } finally {accept('Move');await pending;}
}

suite('Remote Explorer multi-file moves on OpenSSH',()=>{
  test('one confirmation and one durable result, both names and verified bytes for each file',()=>fixture(async f=>{
    const save=f.p.journal.save.bind(f.p.journal);
    let first;
    jest.spyOn(f.p.journal,'save').mockImplementation(async(entry,index)=>{
      await save(entry,index);
      if(!first && entry.action==='move')first={sent:f.moves().length,items:structuredClone(entry.items)};
    });
    await f.drop();
    expect(first).toMatchObject({sent:0,items:f.plan('not_sent','not_sent','not_sent')});
    expect(f.ui.prompts).toHaveLength(1);
    expect(f.ui.success).toHaveLength(1);
    expect(f.ui.success[0]).toContain('3 of 3');
    expect(f.moves()).toHaveLength(3);
    expect(f.fx.changed).toEqual(names.flatMap(file=>[file,destination(file)]));
    for (const file of names) {
      expect(f.ui.prompts[0].detail).toContain(file+' → '+destination(file));
      expect(await f.bytes(destination(file))).toEqual(binary);
      await expect(f.bytes(file)).rejects.toMatchObject({code:2});
    }
    expect(await f.receipts()).toMatchObject([{status:'completed',source:'User',
      items:f.plan('confirmed','confirmed','confirmed').map(item=>({...item,sha256:digest(binary)}))}]);
  }));

  test.each(['a.jpg','b.jpg'])('a same-size change to %s during approval cannot inherit consent',file=>fixture(async f=>{
    await duringReview(f,()=>f.put(file,changed));
    const first=file===names[0];
    expect(f.moves()).toHaveLength(first?0:1);
    expect(await f.bytes(file)).toEqual(changed);
    await expect(f.bytes(destination(file))).rejects.toMatchObject({code:2});
    if(!first)expect(await f.bytes(destination('a.jpg'))).toEqual(binary);
    expect(await f.bytes('c.jpg')).toEqual(binary);
    expect(await f.receipts()).toMatchObject([{status:first?'failed':'partial',error:'stale_revision',
      items:first?f.plan('refused','not_sent','not_sent'):f.plan('confirmed','refused','not_sent')}]);
    expect(f.ui.prompts.at(-1).message).toContain(first?'0 of 3':'1 of 3');
    expect(f.ui.success).toEqual([]);
  }));

  test('an occupied name prevents the whole review, a late arrival stops the remaining moves',()=>fixture(async f=>{
    await duringReview(f,()=>f.put(destination('a.jpg'),changed));
    expect(await f.receipts()).toMatchObject([{error:'target_exists',items:f.plan('refused','not_sent','not_sent')}]);
    f.ui.prompts=[];
    await f.drop();
    expect(f.ui.prompts.some(row=>row.buttons.includes('Move'))).toBe(false);
    expect(f.moves()).toHaveLength(0);
    expect(await f.bytes('a.jpg')).toEqual(binary);
    expect(await f.bytes(destination('a.jpg'))).toEqual(changed);
    expect(await f.receipts()).toHaveLength(1);
  }));

  test.each(['a.jpg','archive/a.jpg'])('unpublished edits to %s are checked before and after the decision',file=>fixture(async f=>{
    f.fx.blocked.add(file);
    await f.drop();
    expect(f.ui.prompts.some(row=>row.buttons.includes('Move'))).toBe(false);
    f.fx.blocked.clear();
    await duringReview(f,()=>f.fx.blocked.add(file));
    expect(f.moves()).toHaveLength(0);
    expect(f.fx.changed).toEqual([]);
    expect(await f.receipts()).toMatchObject([{error:'dirty_remote_buffer',items:f.plan('refused','not_sent','not_sent')}]);
    expect(await f.bytes('a.jpg')).toEqual(binary);
  }));

  test('cancel and unavailable Activity storage both leave every source in place',()=>fixture(async f=>{
    f.ui.decide=()=>undefined;
    await f.drop();
    expect(f.moves()).toHaveLength(0);
    expect(await f.receipts()).toEqual([]);
    f.ui.decide=(_message,options)=>options?.modal?'Move':undefined;
    jest.spyOn(f.p.journal,'save').mockRejectedValueOnce(new Error('synthetic quota'));
    await f.drop();
    expect(f.ui.prompts.at(-1).message).toContain('Activity');
    expect(f.moves()).toHaveLength(0);
    expect(await f.receipts()).toEqual([]);
  }));

  test('lost second acknowledgement leaves one confirmed, one unknown and one unsent after restart',()=>fixture(async f=>{
    const fs=await f.current(),rename=fs.rename.bind(fs);
    jest.spyOn(fs,'rename').mockImplementation(async(from,to)=>{
      await rename(from,to);
      if(from===f.absolute('b.jpg')) {
        // A crash image taken before the second reply and before Trace.finish.
        const folder=path.join('activity',f.p.connectionId);
        await cp(path.join(f.p.folder.root,folder),path.join(f.fx.target,folder),{recursive:true});
        throw Object.assign(new Error('lost acknowledgement'),{code:'ECONNRESET'});
      }
    });
    await f.drop();
    expect(f.moves()).toHaveLength(2);
    const restarted=new Journal(f.fx.target,f.p.connectionId);
    await restarted.load();
    expect(restarted.entries().find(row=>row.action==='move')).toMatchObject({
      interrupted:true,status:'unknown',items:f.plan('confirmed','unknown','not_sent'),
    });
    expect(await f.receipts()).toMatchObject([{status:'unknown',error:'outcome_unknown',
      items:f.plan('confirmed','unknown','not_sent')}]);
    expect(await f.bytes(destination('b.jpg'))).toEqual(binary);
    expect(await f.bytes('c.jpg')).toEqual(binary);
    expect(f.ui.success).toEqual([]);
    expect(f.ui.prompts.at(-1).message).toContain('1 of 3');
    expect(f.ui.prompts.at(-1).message).toContain('1 unknown');
    expect(f.ui.prompts.at(-1).message).toContain('1 not sent');
  }));

  test('editor refresh failure cannot undo confirmed moves or interrupt the batch',()=>fixture(async f=>{
    jest.spyOn(f.fx.docs,'changed').mockRejectedValueOnce(new Error('editor disposed'));
    await f.drop();
    expect(f.moves()).toHaveLength(3);
    expect(await f.receipts()).toMatchObject([{status:'completed',warning:'refresh_required',
      items:f.plan('confirmed','confirmed','confirmed')}]);
    expect(f.ui.prompts.at(-1).message).toContain('3 of 3');
    expect(f.ui.prompts.at(-1).message).toContain('refresh');
  }));
});
