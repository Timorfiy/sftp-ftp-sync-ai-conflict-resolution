const {Installed,resource,read,write,legacy,legacySha,root,waitFor}=require('./harness');
const fs=require('node:fs/promises'), path=require('node:path');
const assert=require('node:assert/strict');
const { editorCLI }=require(path.join(root,'test/rc/runner'));
const editor=process.argv[2]||'vscode';
assert.equal(editor,'vscode');
const session='windows-'+editor+'-'+Date.now();
const dir=path.join(__dirname,'baseline',session),secondary=path.join(dir,'second');
const evidence=path.join(__dirname,'evidence',session+'.json');
const record={phase:'0.10.0',started:new Date().toISOString(),session};
async function main(){
 const cell=new Installed(editor,dir,{trust:false});
 try {
   await cell.prepare(await resource(legacy,legacySha,'0.10.0'));
   record.installation=await cell.launch();
   await cell.descriptor();
   const ext=await cell.mcp('launcher');
   const pin=await cell.mcp('launcher',true);
   const one=await ext.run('conflicts_workspaces',{});
   assert.equal(one.workspaces.length,1);
   record.first=await cell.probe({op:'scope',put:true});
   await fs.mkdir(secondary);
   await editorCLI(cell.exe,['--user-data-dir',cell.data,'--extensions-dir',cell.extensions,'--new-window',secondary],cell.env);
   const c=await waitFor(()=>read(path.join(dir,'probe-2.json')).catch(()=>null),'second window',35000);
   const first=cell.connection;
   cell.connection=c;
   const two=await cell.probe({op:'info'});
   assert(two.isolated && two.storageIsolated);
   record.active=two.productActive;
   record.otherWorkspace=await cell.probe({op:'scope',clear:true});
   cell.connection=first;
   const all=await ext.run('conflicts_workspaces',{});
   assert.equal(all.workspaces.length,2);
   assert.equal((await pin.run('conflicts_workspaces',{})).workspaces.length,1);
   const other=all.workspaces.find(w=>w.bucket!==one.workspaces[0].bucket);
   assert(other);
   record.unpinned=all.workspaces.length;
   record.pinnedCrossRootDenied=!(await pin.run('conflicts_list',{workspace:other.bucket})).ok;
   record.ambiguousDenied=!(await ext.run('conflicts_list',{})).ok;
   record.secondOK=(await ext.run('conflicts_list',{workspace:other.bucket})).ok;
   console.log(record);
 }finally{await write(evidence,record);await cell.close();}
}
main().catch(e=>{console.error(e.message.slice(0,100));process.exitCode=1;});
