'use strict';
// An isolated editor-window stub backed by the candidate source's real IPC.
// Both MCP-facing processes are the unmodified files from the original VSIX.
const fs=require('node:fs');
const path=require('node:path');
const {createRequire}=require('node:module');
const assert=require('node:assert/strict');
const {setTimeout:pause}=require('node:timers/promises');
const mac=process.platform==='darwin' && process.env.GITHUB_ACTIONS==='true';
if (!mac) {
    assert.equal(process.platform,'linux');
    assert.equal(process.cwd(),'/home/node/source');
}
const req=createRequire(path.join(process.cwd(),'package.json'));
const pre=req('./test/preprocessor');
require.extensions['.ts']=(mod,file)=>mod._compile(pre.process(fs.readFileSync(file,'utf8'),file).code,file);
const {Client}=req('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=req('@modelcontextprotocol/sdk/client/stdio.js');
const {textReply}=req('./test/fixtures/mcpText');
const {listen,pipeName}=req('./src/mcp/ipc');
const {publishExternalConnection}=req('./src/mcp/externalConnection');
const {MCP_CONFIG_ENV}=req('./src/mcp/conflictContract');
const app=mac?path.join(process.env.RUNNER_TEMP,'candidate','extension'):'/home/node/candidate/extension';
const folder=fs.realpathSync(fs.mkdtempSync('/tmp/isolated-ipc-'));
const workspace=path.join(folder,'Данные Linux '+ 'long-folder-'.repeat(11));
const registry=path.join(folder,'external-mcp');
const report={platform:process.platform,uid:process.getuid(),calls:{builtin:0,external:0},clients:{}};
const clients=[];
let bridge,publication;
const mode=file=>{
    const stat=fs.lstatSync(file);
    assert(!stat.isSymbolicLink()&&stat.uid===process.getuid());
    return (stat.mode&0o777).toString(8);
};
async function connect(type) {
    const builtin=type==='builtin';
    const args=builtin?[app+'/dist/mcp-server.js']:[app+'/resources/mcp/launch.cjs','--external-directory',registry,'--workspace',workspace];
    const env={HOME:folder,TMPDIR:workspace,USERPROFILE:folder,XDG_CONFIG_HOME:folder};
    if(builtin)env[MCP_CONFIG_ENV]=JSON.stringify(bridge.builtin);
    const transport=new StdioClientTransport({command:process.execPath,args,env,cwd:workspace,stderr:'pipe'});
    let stderrBytes=0;
    transport.stderr?.on('data',data=>{stderrBytes+=data.length;});
    const client=new Client({name:'linux-compatibility',version:'1.0.0'},{capabilities:{}});
    clients.push(client);
    await client.connect(transport,{timeout:15000});
    const call=async(name,input={})=>textReply((await client.callTool({name,arguments:input},undefined,{timeout:12000})).content);
    const tools=await client.listTools();
    assert.equal(tools.tools.length,36);
    const index=await call('get_documentation');
    const help=await call('get_documentation',{topic:'platforms'});
    assert.equal(help.content,fs.readFileSync(app+'/docs/platform-compatibility.md','utf8'));
    const discovery=await call('conflicts_workspaces');
    assert.equal(discovery.ok,true,discovery.error?.code);
    assert.equal(discovery.workspaces[0].root,workspace);
    report.clients[type]={tools:tools.tools.length,topics:index.topics.length,documentationMatches:true,
        unicodeRootMatched:true,tempDirBytes:Buffer.byteLength(workspace),stderrBytes};
    return call;
}

(async()=>{
    fs.mkdirSync(workspace,{mode:0o700});
    bridge=await listen(async(exchange,name)=>{
        assert.equal(name,'conflicts_workspaces');
        report.calls[exchange.channel]++;
        return {data:{ok:true,workspaces:[{bucket:'synthetic',root:workspace,name:'Linux',connections:[]}]}};
    });
    const id=bridge.address.instance;
    const socket=pipeName(id),dir=path.dirname(socket);
    const descriptor=path.join(registry,id+'.json');
    const privateFolder=path.join(folder,'access-v1','ipc',id);
    const keyFile=path.join(privateFolder,'exchange.key');
    publication=await publishExternalConnection(folder,bridge.address,bridge.external(true),()=>bridge.external(false));
    assert(fs.lstatSync(socket).isSocket());
    report.permissions={socketDirectory:mode(dir),socket:mode(socket),registry:mode(registry),
        descriptor:mode(descriptor),exchangeDirectory:mode(privateFolder),exchangeFile:mode(keyFile)};
    for (const [k,v] of Object.entries(report.permissions)) {
        if(k!=='socket')assert.equal(v,['descriptor','exchangeFile'].includes(k)?'600':'700',k);
    }
    report.socketBytes=Buffer.byteLength(socket);
    assert(report.socketBytes<=100);
    const builtin=await connect('builtin');
    const external=await connect('external');
    bridge.external(false);
    publication.dispose();
    const before=report.calls.external;
    const blocked=await external('conflicts_workspaces');
    assert.equal(blocked.error?.code,'editor_required');
    assert.equal(report.calls.external,before);
    assert.equal((await builtin('conflicts_workspaces')).ok,true);
    assert(!fs.existsSync(keyFile)&&!fs.existsSync(descriptor)&&!fs.existsSync(privateFolder));
    report.revoked=blocked.error.code;
    report.externalDispatchedAfterRevocation=report.calls.external-before;
    report.builtinContinues=true;
    report.publicationRemoved=true;
    await Promise.all(clients.splice(0).map(client=>client.close()));
    bridge.close(); bridge=null;
    await pause(120);
    assert(!fs.existsSync(socket));
    report.socketRemoved=true;
    if(mac) {
        // Never change permissions of a runner's per-user IPC directory.
        console.log(JSON.stringify(report));
        return;
    }
    // Test only the owned temporary directory in this fresh no-network container.
    const previous=fs.statSync(dir).mode&0o777;
    try {
        fs.chmodSync(dir,0o750);
        assert.throws(()=>pipeName(id),e=>e.code==='ipc_permissions');
        report.insecureDirectoryRejected=true;
    } finally { fs.chmodSync(dir,previous); }
    fs.writeFileSync('/home/node/proof/socket.json',JSON.stringify(report,null,2)+'\n');
})().catch(err=>{
    console.error('Socket check failed',err.name,err.code,err.message.slice(0,200));
    process.exitCode=1;
}).finally(async()=>{
    publication?.dispose();
    await Promise.all(clients.map(client=>client.close().catch(()=>{})));
    bridge?.close();
});
