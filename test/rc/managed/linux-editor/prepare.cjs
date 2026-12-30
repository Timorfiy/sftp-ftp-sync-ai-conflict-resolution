'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {setTimeout:pause}=require('node:timers/promises');
const {job}=require('./container.cjs');
const codeSHA='0019db2e217c00a0a5b068e11dbff22b88c3dd3b7ccbf35d6f189c4a4a7e1dbb';
const codeURL='https://update.code.visualstudio.com/1.104.0/linux-x64/stable';
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
async function acquire(file,url,sha,size,fetchMissing) {
  const cached=await fs.readFile(file).catch(e=>{if(e.code!=='ENOENT')throw e;});
  let bytes=cached;
  if(!bytes) {
    assert(fetchMissing,'Missing dependency. Use --fetch to prepare a new run.');
    await fs.mkdir(path.dirname(file),{recursive:true});
    for(let i=0;i<4;i++) {
      try {
        let response=await fetch(url,{redirect:'manual',signal:AbortSignal.timeout(90000)});
        if(url===codeURL) {
          assert.equal(response.headers.get('x-sha256'),codeSHA);
          const target=new URL(response.headers.get('location'));
          assert.equal(target.origin,'https://vscode.download.prss.microsoft.com');
          response=await fetch(target,{redirect:'error',signal:AbortSignal.timeout(120000)});
        }
        if(!response.ok)throw Error('HTTP '+response.status+' for '+url);
        bytes=Buffer.from(await response.arrayBuffer());
        break;
      } catch(e) { if(i===3)throw e; await pause(500*(i+1)); }
    }
  }
  if(sha)assert.equal(hash(bytes),sha,'Incorrect SHA-256 for '+url);
  if(size)assert.equal(bytes.length,size,'Incorrect size for '+url);
  if(!cached)await fs.writeFile(file,bytes,{flag:'wx'});
}
async function prepare(base,fetchMissing) {
  const local=(...parts)=>path.join(base,'downloads',...parts);
  const debian=local('catalog','debian');
  const url='https://deb.debian.org/debian/';
  await acquire(local('code.tar.gz'),codeURL,codeSHA,160739446,fetchMissing);
  for(const name of ['dists/bookworm/InRelease','dists/bookworm/main/binary-amd64/Packages.xz']) {
    await acquire(path.join(debian,name),url+name,null,null,fetchMissing);
  }
  const out=job('resolve',[[debian,'/tmp/debian']],path.join(base,'proof'));
  const manifest=path.join(out,'packages.json');
  const deps=JSON.parse(await fs.readFile(manifest));
  const work=[...deps.packages];
  console.log('Authenticated Debian dependencies:',work.length,'archives,',deps.bytes,'bytes');
  await Promise.all(Array.from({length:5},async()=>{
    while(work.length) {
      const {file,sha256,bytes}=work.pop();
      assert(/^pool\/main\/[a-zA-Z0-9._+~/-]+\.deb$/.test(file)&&!file.includes('..'));
      assert(/^[a-f0-9]{64}$/.test(sha256));
      await acquire(local('packages',sha256+'.deb'),url+file,sha256,bytes,fetchMissing);
    }
  }));
  return {manifest,code:local('code.tar.gz'),packages:local('packages'),codeSHA};
}
module.exports={prepare,codeSHA};
if(require.main===module)prepare(path.resolve(process.argv[2]),process.argv[3]==='--fetch')
  .then(v=>console.log(v.manifest)).catch(e=>{console.error(e.message);process.exitCode=1;});
