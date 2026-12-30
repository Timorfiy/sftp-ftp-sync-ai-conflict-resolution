'use strict';
jest.mock('vscode',()=>require('./remoteTransfers.fixture').makeUi());
jest.mock('../../src/modules/serviceManager',()=>({getAllFileService:jest.fn(()=>[])}));
jest.mock('../../src/remote/files',()=>({remoteFiles:jest.fn()}));
const fs=require('node:fs/promises');
const path=require('node:path');
const {makeFixture}=require('./remoteTransfers.fixture');
const {remoteFiles}=require('../../src/remote/files');
const {inScope}=require('../../src/access/scope');
const {currentTrace}=require('../../src/access/trace');
const {digest}=require('../../src/access/storage');
const ui=require('vscode');
const bytes=text=>Buffer.from(text,'utf8');
const fail=code=>{throw Object.assign(new Error('private diagnostic'),{code});};
let f,p,store,writes,onWrite,onDownload,onConfirmed;

beforeEach(async()=>{
  f=await makeFixture(ui);
  p=f.project;
  store=new Map();writes=[];
  onWrite=undefined;onDownload=undefined;onConfirmed=undefined;
  remoteFiles.mockClear();
  remoteFiles.mockImplementation((_project,options)=>({
    stat:async file=>{
      options.check();
      const value=store.get(file);
      if (value) return {type:'file',size:value.length,sha256:digest(value),revision:digest(value)};
    },
    plan:async (_file,plan)=>{
      options.check();
      return {replacement:plan.mode==='create'?'create':'safe',backupRequired:plan.mode==='replace'};
    },
    write:async (file,source,plan)=>{
      options.check();
      if (onWrite)await onWrite(file,source,plan);
      options.check();
      options.checkLocal();
      const current=store.get(file);
      if(plan.mode==='replace'&&(!current||digest(current)!==plan.expectedRevision))fail('stale_revision');
      if(plan.mode==='create'&&current)fail('target_exists');
      const value=await fs.readFile(source.localPath);
      if (digest(value)!==source.sha256)fail('local_changed');
      writes.push(file);store.set(file,value);
      options.progress(value.length);
      onConfirmed?.();
      return {status:current?'updated':'created'};
    },
    download:async(file,local,_hash,createOnly)=>{
      if(onDownload)await onDownload();
      options.check();
      options.checkLocal();
      await fs.writeFile(local,store.get(file),{flag:createOnly?'wx':'w'});
    },
  }));
});
afterEach(async()=>f.dispose());

test('T22 review and skip all existing matches, one result group and no path disclosure in Activity',async()=>{
  const existing=await f.write('a.jpg','edited'),fresh=await f.write('new.jpg','new');
  store.set('images/a.jpg',bytes('old'));
  ui.selection=[existing,fresh];
  ui.decisions.push('Review Matches','Back to Transfer Options','Skip Existing');
  await f.transfers.upload(p,'images');
  expect(writes).toEqual(['images/new.jpg']);
  expect(store.get('images/a.jpg')).toEqual(bytes('old'));
  expect(f.changed).toEqual(writes);
  expect(f.journal.entries()).toHaveLength(1);
  const [entry]=f.journal.entries();
  expect(entry.items.map(item=>item.state)).toEqual(['skipped','confirmed']);
  expect(JSON.stringify(entry)).not.toContain(f.root);
  expect(ui.success).toHaveLength(1);
  expect(ui.success[0]).toContain('1 skipped');
});

test('T22 changed server versions and late creation cannot reuse consent',async()=>{
  const a=await f.write('a','1'),b=await f.write('b','2');
  store.set('a',bytes('x'));
  ui.decisions.push(rows=>{
    store.set('a',bytes('y'));store.set('b',bytes('z'));
    return rows.find(row=>row.label==='Replace Existing');
  });
  await f.transfers.upload(p,'.',[a,b]);
  expect(writes).toHaveLength(0);
  expect([...store.values()]).toEqual([bytes('y'),bytes('z')]);
  expect(ui.failures).toHaveLength(1);
  expect(ui.failures[0]).toContain('2 failed');
});

test('T22 cancel leaves no writes or accepted receipt; duplicate names are excluded before any network call',async()=>{
  const a=await f.write('a/guide.pdf','a'),b=await f.write('b/guide.pdf','b');
  ui.decisions.push('Cancel');
  await f.transfers.upload(p,'.',[a]);
  expect(f.journal.entries()).toEqual([]);
  remoteFiles.mockClear();
  await f.transfers.upload(p,'.',[a,b]);
  expect(remoteFiles).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  expect(ui.failures[0]).toContain('2 failed');
});

test('T23 replace preserves the target name and confirms a specific version',async()=>{
  const source=await f.write('local-name.pdf',Buffer.from([0,255,1,2]));
  const old=bytes('old');
  ui.selection=[source];store.set('guide.pdf',old);
  ui.decisions.push(rows=>{
    const item=rows.find(r=>r.label==='Replace Existing');
    expect(item.detail).toContain(digest(old));
    expect(item.description).toContain('local-name.pdf');
    expect(item.description).toContain('guide.pdf');
    return item;
  });
  await f.transfers.replace(p,'guide.pdf');
  expect(writes).toEqual(['guide.pdf']);
  expect(store.get('guide.pdf')).toEqual(Buffer.from([0,255,1,2]));
  await f.transfers.replace(p,'missing.pdf');
  expect(writes).toHaveLength(1);
});

test('T23 T25 unsaved documents, changed sources and a new Remote draft stop the corresponding writes',async()=>{
  const a=await f.write('one.txt','1'),b=await f.write('two.txt','2'),c=await f.write('three.txt','3');
  ui.decisions.push(async rows=>{
    ui.workspace.textDocuments=[{uri:a,isDirty:true}];
    await fs.writeFile(b.fsPath,'B');
    f.blocked.add('three.txt');
    return rows.find(r=>r.label==='Upload Files');
  });
  await f.transfers.upload(p,'.',[a,b,c]);
  expect(writes).toHaveLength(0);
  expect(ui.failures[0]).toContain('3 failed');
});

test('T18 folders, links, private state, credentials and non-file URIs are rejected without a transport',async()=>{
  const a=await f.write('a/a.php','x');
  const key=await f.write('id_ed25519','test');
  const custom=await f.write('special','test');
  const ignored=await f.write('ignored','test');
  const link=path.join(f.source,'junction');
  await fs.symlink(path.dirname(a.fsPath),link,process.platform==='win32'?'junction':'dir');
  const alias=path.join(f.source,'alias');
  await fs.link(a.fsPath,alias);
  const privateFile=path.join(f.storage,'cache');
  await fs.writeFile(privateFile,'test');
  f.config.ignore=file=>file===ignored.fsPath;
  await f.transfers.upload(p,'.',[
    ui.Uri.file(path.dirname(a.fsPath)),ui.Uri.file(path.join(link,'a.php')),ui.Uri.file(alias),
    key,custom,ignored,ui.Uri.file(privateFile),{...a,scheme:'sftp-sync-remote'},
  ]);
  expect(remoteFiles).not.toHaveBeenCalled();
  expect(ui.failures[0]).toContain('8 failed');
});

test('T22 T24 interrupted batch records known, unknown and unsent items without repeating earlier files',async()=>{
  const items=await Promise.all(['a','b','c'].map(name=>f.write(name,name)));
  ui.decisions.push('Upload Files');
  onWrite=async name=>{if(name==='b')fail('outcome_unknown');};
  await f.transfers.upload(p,'.',items);
  expect(writes).toEqual(['a']);
  expect(f.journal.entries()[0]).toMatchObject({status:'unknown',items:[
    {state:'confirmed'},{state:'unknown'},{state:'not_sent'},
  ]});
  expect(ui.failures).toHaveLength(1);
  expect(ui.failures[0]).not.toContain('private diagnostic');
});

test('T23 progress cancellation preserves confirmed items',async()=>{
  const files=await Promise.all(['a','b','c'].map(name=>f.write(name,name)));
  ui.decisions.push('Upload Files');
  onWrite=async name=>{if(name==='b')ui.cancel();};
  await f.transfers.upload(p,'.',files);
  expect(writes).toEqual(['a']);
  expect(f.journal.entries()[0]).toMatchObject({status:'partial',cancelledItems:2,
    items:[{state:'confirmed'},{state:'not_sent'},{state:'not_sent'}]});
  expect(ui.success[0]).toContain('2 cancelled');
});

test('T23 cancellation before the first send has no confirmed prefix',async()=>{
  const files=await Promise.all(['a','b'].map(name=>f.write(name,name)));
  ui.decisions.push('Upload Files');
  onWrite=async ()=>ui.cancel();
  await f.transfers.upload(p,'.',files);
  expect(writes).toEqual([]);
  expect(f.journal.entries()[0]).toMatchObject({status:'cancelled',cancelledItems:2,
    items:[{state:'not_sent'},{state:'not_sent'}]});
  expect(ui.success[0]).toContain('2 cancelled');
});

test('T23 Download As protects a dirty local document, a replaced destination and a late creation',async()=>{
  store.set('guide.pdf',bytes('server'));
  const to=ui.destination=ui.Uri.file(path.join(f.target,'renamed.pdf'));
  await fs.writeFile(to.fsPath,'local');
  ui.workspace.textDocuments=[{uri:to,isDirty:true}];
  await f.transfers.download(p,'guide.pdf');
  expect(await fs.readFile(to.fsPath,'utf8')).toBe('local');
  ui.workspace.textDocuments=[];
  ui.decisions.push('Replace Local File');
  onDownload=async()=>fs.writeFile(to.fsPath,'other');
  await f.transfers.download(p,'guide.pdf');
  expect(await fs.readFile(to.fsPath,'utf8')).toBe('other');
  await fs.unlink(to.fsPath);
  onDownload=async()=>fs.writeFile(to.fsPath,'late');
  await f.transfers.download(p,'guide.pdf');
  expect(await fs.readFile(to.fsPath,'utf8')).toBe('late');
  onDownload=undefined;
  ui.decisions.push('Replace Local File');
  await f.transfers.download(p,'guide.pdf');
  expect(await fs.readFile(to.fsPath,'utf8')).toBe('server');
  expect(ui.failures).toHaveLength(3);
  expect(ui.success).toHaveLength(1);
});

test('T41 pending review is revoked by a profile change; an AI scope cannot invoke local pickers',async()=>{
  const a=await f.write('one.txt','1');
  ui.decisions.push(rows=>{p.generation++;return rows.find(r=>r.label==='Upload Files');});
  await expect(f.transfers.upload(p,'.',[a])).rejects.toMatchObject({code:'session_revoked'});
  await expect(inScope({ai:true},()=>f.transfers.upload(p,'.',[a]))).rejects.toMatchObject({code:'manual_required'});
  expect(writes).toEqual([]);
});

test('T41 a late confirmed upload cannot refresh a document on another profile',async()=>{
  const uri=await f.write('document.txt','reviewed');
  ui.decisions.push('Upload Files');
  onConfirmed=()=>{p.generation++;p.label='Other · PROD';};
  await f.transfers.upload(p,'.',[uri]);
  expect(writes).toEqual(['document.txt']);
  expect(f.changed).toEqual([]);
  expect(ui.failures[0]).toContain('Manual · DEV');
  expect(ui.failures[0]).toContain('1 uploaded');
  expect(f.journal.entries()[0]).toMatchObject({profile:'DEV',status:'completed'});
});

test('T24 cleanup failure is a single warning and never replays a confirmed transfer',async()=>{
  const file=await f.write('item.pdf','sample');
  ui.decisions.push('Upload Files');
  onConfirmed=()=>{currentTrace().entry.warning='backup_cleanup_pending';};
  await f.transfers.upload(p,'.',[file]);
  expect(writes).toEqual(['item.pdf']);
  expect(ui.failures).toHaveLength(1);
  expect(ui.failures[0]).toContain('1 uploaded');
  expect(ui.failures[0]).toContain('cleanup');
  expect(f.journal.entries()[0].status).toBe('completed');
});
