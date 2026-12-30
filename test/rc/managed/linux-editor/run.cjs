'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {job}=require('./container.cjs');
const {prepare}=require('./prepare.cjs');
const {buildProbe}=require('../../runner');
const {sha256,readArchive,writeArchive}=require('../../artifacts');
const webpack=require('webpack');
async function main() {
  const [file,digest,scratch,flag]=process.argv.slice(2);
  assert(file&&scratch&&/^[0-9a-f]{64}$/i.test(digest),'Expected VSIX SHA256 SCRATCH [--fetch]');
  assert(!flag||flag==='--fetch');
  const candidate=path.resolve(file),base=path.resolve(scratch);
  assert.equal(sha256(await fs.readFile(candidate)),digest.toLowerCase());
  const archive=await readArchive(candidate),entries={};
  for(const [name,bytes] of archive)if(name.startsWith('extension/'))entries[name.slice(10)]=sha256(bytes);
  const manifest=JSON.parse(archive.get('extension/package.json'));
  assert.equal(manifest.publisher+'.'+manifest.name,'Timorfiy.sftp-sync-ai');
  assert.equal(manifest.version,'1.0.0');
  const deps=await prepare(base,flag==='--fetch');
  const keyboardPkg=JSON.parse(await fs.readFile(deps.manifest)).packages.find(p=>p.name==='x11-xkb-utils');
  const keyboard=job('keyboard',[[deps.manifest,'/tmp/packages.json'],[path.join(deps.packages,keyboardPkg.sha256+'.deb'),'/tmp/xkb.deb']],
    path.join(base,'proof'));
  const stage=await fs.mkdtemp(path.join(base,'input-'));
  await new Promise((ok,fail)=>webpack({
    mode:'none',target:'node',entry:path.join(__dirname,'stdio.cjs'),cache:false,devtool:false,
    output:{path:stage,filename:'stdio.cjs',library:{type:'commonjs2'}}
  },(error,stats)=>error?fail(error):stats.hasErrors()?fail(Error(stats.toString('errors-only'))):ok()));
  const probe=path.join(stage,'probe.vsix');
  await buildProbe(probe);
  const qa=await readArchive(probe);
  qa.set('extension/extension.js',await fs.readFile(path.join(__dirname,'probe.cjs')));
  await writeArchive(path.join(stage,'editor-api.vsix'),qa);
  const pin={sha:digest.toLowerCase(),entries,manifest,codeSHA:deps.codeSHA,
    sdk:require('../../../../package-lock.json').packages['node_modules/@modelcontextprotocol/sdk'].version};
  await fs.writeFile(path.join(stage,'pin.json'),JSON.stringify(pin));
  const out=job('editor',[
    [deps.manifest,'/tmp/packages.json'],[deps.code,'/tmp/code.tar.gz'],[deps.packages,'/tmp/packages'],
    [path.join(keyboard,'xkb.tar'),'/usr/bin/xkbcomp'],
    [path.join(stage,'stdio.cjs'),'/tmp/stdio.cjs'],
    [candidate,'/tmp/candidate.vsix'],[path.join(stage,'editor-api.vsix'),'/tmp/probe.vsix'],
    [path.join(stage,'pin.json'),'/tmp/pin.json'],[path.resolve(__dirname,'../../cdp.js'),'/tmp/cdp.js']
  ],path.join(base,'proof'));
  const report=JSON.parse(await fs.readFile(path.join(out,'editor.json'),'utf8'));
  console.log(report.result,report.installedFiles,report.version);
  if(report.result==='BLOCKED') {console.log(report.limit);process.exitCode=2;}
}
main().catch(e=>{console.error(e.message.slice(0,480));process.exitCode=1;});
