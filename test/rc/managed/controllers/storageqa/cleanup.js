'use strict';
// A separate isolated Node process uses the extension's SFTP filesystem
// solely to dispose of the synthetic fixture created by this runner.
const path=require('node:path');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const ts=require('typescript');
const Module=require('node:module');
const id=process.argv[2];
assert(/^storageqa-[0-9a-f-]{36}$/.test(id));
assert(process.env.HOME===path.join(process.env.SFTP_RC_ROOT,'home')&&!process.env.SSH_AUTH_SOCK&&!process.env.SSH_AGENT_PID);
const loader=Module._load;
Module._load=function(name,...args){
  if(name==='vscode')return require('../../../__mocks__/vscode');
  return loader.call(this,name,...args);
};
require.extensions['.ts']=function(mod,name){
  mod._compile(ts.transpileModule(fs.readFileSync(name,'utf8'),{compilerOptions:{esModuleInterop:true,module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2020}}).outputText,name);
};
const {loadLab}=require('../../../test/acceptance/managedSshLab');
const {SFTPFileSystem,FileType}=require('../../../src/core/fs');
const {inspectPath}=require('../../../src/core/fs/guardedPath');
const upath=require('../../../src/core/upath').default;
async function main(){
  const lab=loadLab(path.resolve(__dirname,'../netlab/private'));
  const options={...lab.ssh(),protocol:'sftp',debug:()=>{}};
  const sftp=new SFTPFileSystem(upath,{clientOption:options});
  try {
    await sftp.connect(options,lab.auth);
    for(const part of ['public','private']){
      const folder='/home/lab/bench/'+part+'/'+id;
      if(await inspectPath(sftp,folder,FileType.Directory))await sftp.rmdir(folder,true);
      assert(!await inspectPath(sftp,folder));
    }
  }finally{sftp.end();}
}
main().catch(e=>{console.error('Controlled fixture cleanup failed',e.code||e.name);process.exitCode=1;});
