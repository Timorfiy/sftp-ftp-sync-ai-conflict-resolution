// An explicit private grant is a controlled compatibility fixture only.
// No grant can be inferred from a production 0.10 installation.
const path = require('node:path');
const {randomUUID}=require('node:crypto');
const {FolderStore,newConnection}=require('../../src/access/state');
const {Project}=require('../../src/access/project');
const {McpHost}=require('../../src/mcp/host');
const {listen}=require('../../src/mcp/ipc');
const {initBackupCatalog}=require('../../src/core/backup');

async function serve({service,storage,other,handlers={},legacy=true,profile=null,remote=false}) {
  const marker={get:()=>undefined,update:async()=>{}};
  const store=new FolderStore(storage,service.workspace,marker);
  const saved=newConnection(service.name||'Synthetic project',remote?undefined:'a'.repeat(64),profile);
  store.state.connections.push(saved);
  const support={changed:()=>{},canUse:()=>true,legacyCredential:()=>false,secrets:{get:async()=>undefined}};
  const project=new Project(service,store,saved,support,false);
  if(legacy) project.policy.legacyFileGrant={targetId:project.targetId,bucket:store.bucket,version:'0.10.0'};
  const stores=[store];
  if(other)stores.push(new FolderStore(storage,other,marker));
  const projects={all:[project],stores};
  const host=new McpHost(projects,handlers);
  initBackupCatalog(path.join(storage,'catalog-'+randomUUID()));
  const ipc=await listen(host.invoke);
  return {project,store,host,ipc,bucket:store.bucket,
    dispose:async()=>{ipc.close();host.dispose();service.dispose();await project.journal.flush();}};
}
module.exports={serve};
