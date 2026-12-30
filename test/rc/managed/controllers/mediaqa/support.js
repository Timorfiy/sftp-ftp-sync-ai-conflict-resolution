'use strict';
const fs=require('node:fs/promises');
const {createReadStream}=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {lab,waitFor,sha256}=require('../stage-run');
const {journal}=require('../installed-manual-ui');
const source=(ctx,name)=>path.join(ctx.cell.root,'source',name);
async function digest(file){
 const stat=await fs.lstat(file);
 assert(stat.isFile()&&!stat.isSymbolicLink());
 const hash=createHash('sha256');
 for await(const chunk of createReadStream(file))hash.update(chunk);
 return hash.digest('hex');
}
async function prepare(ctx,corpus) {
 assert(/^[a-zA-Z0-9_-]+$/.test(corpus));
 const dir=path.join(__dirname,corpus);
 assert.equal((await fs.realpath(dir)).toLowerCase(),dir.toLowerCase());
 const manifest=JSON.parse(await fs.readFile(path.join(dir,'manifest.json'),'utf8'));
 ctx.media=dir;
 ctx.files=Object.keys(manifest.original);
 assert.deepEqual([...ctx.files].sort(),['archive.zip','big.bin','clip.mp4','doc.pdf','empty.txt','font.woff2',
   'image.png','page.php','photo.jpg','style.css','utf16.txt']);
 for(const version of ['original','revision']){
    const set=path.join(dir,version);
    assert.equal((await fs.realpath(set)).toLowerCase(),set.toLowerCase());
 }
 assert(ctx.files.includes('big.bin')&&manifest.original['big.bin'].bytes>=33554432&&manifest.revision['empty.txt'].bytes===0);
 for(const version of ['original','revision'])for(const name of ctx.files){
    assert(/^[a-z0-9]+\.[a-z0-9]+$/.test(name));
    const file=path.join(dir,version,name);
    assert.equal(await digest(file),manifest[version][name].sha256);
    assert.equal((await fs.stat(file)).size,manifest[version][name].bytes);
 }
 ctx.out.corpus=manifest;
 ctx.out.corpusName=corpus;
 ctx.downloads=path.join(ctx.cell.root,'downloads');
 await fs.mkdir(ctx.downloads);
 await fs.mkdir(path.join(ctx.cell.root,'source'));
 ctx.initialPdf=await fs.readFile(path.join(dir,'original',ctx.pdfName));
 ctx.replacement=await fs.readFile(path.join(dir,'revision',ctx.pdfName));
 ctx.sourceFile=source(ctx,'revised.pdf');
 await fs.writeFile(ctx.sourceFile,ctx.replacement);
 ctx.legacyName='utf16.txt';
 ctx.images=[];
 await stageFiles(ctx,'original',ctx.files.filter(n=>n!==ctx.pdfName));
}
async function stageFiles(ctx,version,names){
 for(const name of names){
    await fs.copyFile(path.join(ctx.media,version,name),source(ctx,name));
    assert.equal(await digest(source(ctx,name)),ctx.out.corpus[version][name].sha256);
 }
}
async function receipt(ctx,action,count,status='completed'){
 const expected=ctx.count+1;
 const batch=await waitFor(async()=>{
  const data=await journal(ctx);
  assert(data.length<=expected);
  return data.length===expected&&data.at(-1).status!=='pending'&&data.at(-1);
 },'manual journal receipt',80000);
 (ctx.out.receipts??=[]).push({action:batch.action,status:batch.status,items:batch.items.map(n=>({
   name:path.posix.basename(n.path),state:n.state,hasBackup:!!n.backupId})),source:batch.source,
   durationMs:batch.ended-batch.time});
 ctx.count++;
 assert.equal(batch.action,action);
 assert.equal(batch.source,'User');
 assert.equal(batch.items.length,count);
 assert.equal(batch.status,status);
 return batch;
}
async function backup(ctx){
 const catalog=path.join(ctx.cell.storage,'backup-catalog');
 const files=await fs.readdir(catalog,{recursive:true});
 const copies=files.filter(f=>f.endsWith('.bak'));
 assert.equal(copies.length,ctx.files.length);
 const records=files.filter(f=>f.endsWith('.state'));
 const history=[],entries=new Map();
 for(const f of records){
   const b=await fs.readFile(path.join(catalog,f));
   assert.equal(b.toString('utf8',0,64),sha256(b.subarray(65)));
   const row=JSON.parse(b.subarray(65));
   if(row.history)entries.set(row.history,row.entries);
   if(row.histories)history.push(...row.histories);
 }
 assert.equal(history.length,ctx.files.length);
 const proof={};
 for(const name of ctx.files){
   const remote=lab.paths('bench').root+'/'+ctx.folder+'/'+name;
   const relation=history.find(r=>r.originalPath===remote);
   assert(relation&&!relation.deleted);
   const archived=entries.get(relation.id);
   assert(archived?.length===1);
   const first=archived[0];
   const expected=ctx.out.corpus.original[name];
   assert.equal(first.sha256,expected.sha256);
   assert.equal(first.size,expected.bytes);
   const copy=copies.find(f=>path.basename(f)===first.id+'.bak');
   assert(copy);
   const actual=await digest(path.join(catalog,copy));
   assert.equal(actual,expected.sha256);
   proof[name]={bytes:first.size,sha256:actual,sameOriginal:true,indexVerified:true};
 }
 return proof;
}
function server(ctx,phase,version,overrides={}){
 const root=lab.paths('bench').root;
 assert.equal(root,'/home/lab/bench/public');
 assert(/^00-aa-media-[a-f0-9-]{12}$/.test(ctx.folder));
 const container=lab.read().id;
 assert(/^synclab-[a-f0-9]{12}$/.test(container));
 const names=ctx.files.map(n=>root+'/'+ctx.folder+'/'+n);
 const raw=lab.docker('exec',container+'-ssh','sha256sum','--',...names).split(/\r?\n/);
 assert.equal(raw.length,names.length);
 const seen={};
 for(const [index,name] of ctx.files.entries()){
   assert(raw[index].endsWith('  '+names[index]));
   const hash=raw[index].slice(0,64);
   const expected=ctx.out.corpus[overrides[name]||version][name].sha256;
   assert.equal(hash,expected);
   seen[name]=hash;
 }
 (ctx.out.serverDigests??={})[phase]=seen;
}
module.exports={source,digest,prepare,stageFiles,receipt,backup,server};
