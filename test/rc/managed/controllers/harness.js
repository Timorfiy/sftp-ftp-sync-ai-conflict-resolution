// Drives only disposable profiles. It never uses an open editor session.
const path = require('node:path');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const net = require('node:net');
const { spawn } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const qualification = require('./qualification.json');
assert.equal(__dirname,path.join(root,'_debug',qualification.name),'Run prepare.cjs before using this suite');
assert.match(qualification.name,/^qa-[a-z0-9][a-z0-9-]{0,32}$/);
process.env.TMP = process.env.TEMP = process.env.TMPDIR = path.join(__dirname,'temp');
const { editorCLI, Cell, buildProbe } = require(path.join(root, 'test/rc/runner'));
const { readArchive, writeArchive, verifyInstalled, sha256 } = require(path.join(root, 'test/rc/artifacts'));
const { connect, waitFor, sleep } = require(path.join(root, 'test/rc/cdp'));
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const legacySha = 'e6ea449fd916d7ddb6f6ac80ccb1ed34653b5017d4ade6fa6c6508cf44cdd381';
const legacy = path.join(__dirname, 'baseline', 'sftp-sync-ai-0.10.0.vsix');
const editorExe = id => path.join(process.env.LOCALAPPDATA, 'Programs',
  id === 'cursor' ? 'cursor/Cursor.exe' : 'Microsoft VS Code/Code.exe');
async function freePort() {
  const s = net.createServer();
  await new Promise((ok,fail)=>s.once('error',fail).listen(0,'127.0.0.1',ok));
  const port = s.address().port;
  await new Promise(ok=>s.close(ok));
  return port;
}
const read = async f => JSON.parse(await fs.readFile(f,'utf8'));
const write = async (f,v) => fs.writeFile(f, JSON.stringify(v,null,2)+'\n');
const resource = async (file,sha,version) => {
  assert.equal(sha, version === '0.10.0' ? legacySha : qualification.expected);
  assert.equal(sha256(await fs.readFile(file)),sha);
  const entries = await readArchive(file), manifest = JSON.parse(entries.get('extension/package.json'));
  assert.equal(manifest.version,version);
  assert.equal(manifest.publisher+'.'+manifest.name,'Timorfiy.sftp-sync-ai');
  return {file,entries,manifest,sha};
};
const envFor = dir => {
  const home=path.join(dir, 'home');
  let env={};
  for(const [k,v] of Object.entries(process.env)) {
    if(/^(systemdrive|systemroot|windir|comspec|programfiles(\(x86\))?|programdata|commonprogramfiles(\(x86\))?|processor_architecture|number_of_processors|pathext|os|username|userdomain|computername|allusersprofile|public)$/i.test(k)) env[k]=v;
  }
  return {...env, PATH:[path.dirname(process.execPath),path.join(process.env.SystemRoot,'System32'),process.env.SystemRoot].join(';'),
    HOME:home,USERPROFILE:home,HOMEDRIVE:path.parse(home).root.slice(0,2),HOMEPATH:home.slice(2),
    APPDATA:path.join(home,'AppData/Roaming'),LOCALAPPDATA:path.join(home,'AppData/Local'),
    TEMP:path.join(home,'Temp'),TMP:path.join(home,'Temp'),SFTP_RC_ROOT:dir,GIT_CONFIG_NOSYSTEM:'1',
    GIT_CONFIG_GLOBAL:path.join(home,'.gitconfig'),GIT_TERMINAL_PROMPT:'0'};
};
class Installed extends Cell {
  constructor(editor,dir,opts={}) {
    super({editor,exe:editorExe(editor),root:dir});
    assert(['vscode','cursor'].includes(editor));
    const relative=path.relative(__dirname,dir);
    assert(!path.isAbsolute(relative) && !relative.includes('..') &&
        ['profiles','filelab','compatqa','baseline'].includes(relative.split(path.sep)[0]));
    Object.assign(this,{workspace:path.join(dir,'workspace'),data:path.join(dir,'data'),extensions:path.join(dir,'extensions'),
      env:envFor(dir),opts});
    this.storage=path.join(this.data,'User/globalStorage/timorfiy.sftp-sync-ai');
    this.external=path.join(this.storage,'external-mcp');
    this.configFile=path.join(this.workspace,'.vscode/sftp.json');
    this.clients=[];
    this.hidden=editor==='cursor'&&path.dirname(dir)===path.join(__dirname,'profiles');
    if(this.hidden)this.native=require('./owned').native;
  }
  async prepare(candidate) {
    await fs.mkdir(this.root);
    assert.equal((await fs.realpath(this.root)).toLowerCase(),this.root.toLowerCase());
    const home=this.env.HOME;
    for(const dir of [this.workspace,this.extensions,this.env.APPDATA,this.env.LOCALAPPDATA,this.env.TEMP,
      path.join(this.data,'User'),...['Desktop','Documents','Downloads','.cursor','.ssh'].map(d=>path.join(home,d))]) await fs.mkdir(dir,{recursive:true});
    await write(path.join(home,'.cursor/mcp.json'),{mcpServers:{}});
    for(const file of ['config','known_hosts']) await fs.writeFile(path.join(home,'.ssh',file),'');
    await write(path.join(this.data,'User/settings.json'),{
      'update.mode':'none','extensions.autoUpdate':false,'extensions.autoCheckUpdates':false,
      'telemetry.telemetryLevel':'off','workbench.startupEditor':'none','workbench.enableExperiments':false,
      'security.workspace.trust.enabled':this.opts.trust!==false,'security.workspace.trust.startupPrompt':'always',
      'window.restoreWindows':'all','files.hotExit':'onExitAndWindowClose','window.dialogStyle':'custom',
      'git.enabled':false,'git.openRepositoryInParentFolders':'never','git.autoRepositoryDetection':false,
      'sftp.externalMcp.enable':this.opts.external!==false,'sftp.suppressPlaintextPasswordWarning':true,
      'window.title':'SFTP Sync AI · Isolated acceptance','extensions.ignoreRecommendations':true,
      'extensions.showRecommendationsOnlyOnDemand':true,'chat.mcp.discovery.enabled':false,
      ...this.opts.settings
    });
    this.version=(await editorCLI(this.exe,['--version','--user-data-dir',this.data,'--extensions-dir',this.extensions],this.env)).stdout.trim().split(/\r?\n/)[0];
    const raw=path.join(this.root,'probe-origin.vsix'), qa=path.join(this.root,'probe.vsix');
    await buildProbe(raw);
    const entries=await readArchive(raw);
    const probeManifest=JSON.parse(entries.get('extension/package.json'));
    if(this.opts.restricted)probeManifest.capabilities={untrustedWorkspaces:{supported:true}};
    entries.set('extension/package.json',Buffer.from(JSON.stringify(probeManifest)));
    const src=entries.get('extension/extension.js').toString().replace("if (!product) throw new Error('Candidate not installed');","").replace('await product.activate();','if (product) await product.activate();')
      .replace('productVersion: product.packageJSON.version, productActive: product.isActive,','productVersion: product?.packageJSON.version, productActive: product?.isActive,')
      .replace('extensionPath: product.extensionPath','extensionPath: product?.extensionPath')
      .replace("if (request.op === 'info') return info();",[
        "if (request.op === 'info') return info();",
        await fs.readFile(path.join(__dirname,'probe-more.js'),'utf8'),
        "if (request.op === 'scope') {",
        " const key='rc-synthetic-only'; const prev=await context.secrets.get(key);",
        " if(request.put)await context.secrets.store(key,crypto.randomUUID());",
        " if(request.clear)await context.secrets.delete(key);",
        " return {present:!!prev,now:!!await context.secrets.get(key)};",
        "}",
        "if(request.op==='invokeDiscovery'){const t=vscode.lm.tools.find(t=>t.name.endsWith('conflicts_workspaces'));",
        " if(!t)return false;const result=await vscode.lm.invokeTool(t.name,{input:{},toolInvocationToken:undefined});",
        " return result.content.some(c=>c.value?.includes('bucket')); }"
      ].join('\n')).replace('const info = async () => ({',[
      'const info = async () => ({',
      'pid: process.pid, memory: process.memoryUsage(),',
      'isolated: require("os").homedir() === process.env.HOME && process.env.USERPROFILE === process.env.HOME && !process.env.SSH_AUTH_SOCK && !process.env.SSH_AGENT_PID && !process.env.SFTP_SYNC_AI_MCP_CONFIG,',
      'storageIsolated: context.globalStorageUri.fsPath.toLowerCase().startsWith(path.join(root,"data").toLowerCase()),',
      'trust: vscode.workspace.isTrusted, trustEnabled:vscode.workspace.getConfiguration("security.workspace.trust").get("enabled"),',
      'hotExit:vscode.workspace.getConfiguration("files").get("hotExit"),restore:vscode.workspace.getConfiguration("window").get("restoreWindows"),',
      'cursorProvider: !!vscode.cursor?.mcp, lmProvider:!!vscode.lm?.registerMcpServerDefinitionProvider,',
      'terminals: vscode.window.terminals.map(t=>t.name),'
    ].join('\n'));
    const multi=src.replace("const workspace = path.join(root, 'workspace');",[
      "const primary=path.join(root,'workspace'), second=path.join(root,'second');",
      "const alt=vscode.workspace.workspaceFolders?.[0]?.uri.fsPath.toLowerCase()===second.toLowerCase();",
      "const workspace=alt?second:primary;"
    ].join('\n')).replace("path.join(root, 'probe.json')","path.join(root,alt?'probe-2.json':'probe.json')");
    entries.set('extension/extension.js',Buffer.from(multi));
    await writeArchive(qa,entries);
    await this.install(qa);
    await this.setVersion(candidate);
  }
  async setVersion(candidate) {
    assert(!this.process);
    this.candidate=candidate;
    await this.install(candidate.file);
  }
  async launch() {
    await fs.rm(path.join(this.root,'probe.json'),{force:true});
    this.debugPort=await freePort();
    this.process=spawn(this.exe,[
      '--user-data-dir',this.data,'--extensions-dir',this.extensions,...(this.editor==='cursor'?['--force-renderer-accessibility']:['--remote-debugging-address=127.0.0.1','--remote-debugging-port='+this.debugPort]),'--lang=en','--skip-welcome','--skip-release-notes','--disable-updates',
      '--disable-telemetry','--mute-audio','--disable-gpu','--disable-gpu-compositing','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows','--proxy-server=http://127.0.0.1:1','--proxy-bypass-list=localhost;127.0.0.1',...(this.editor==='cursor'?['--skip-onboarding']:[]),
      '--new-window',this.workspace
    ],{env:this.env,stdio:'ignore',windowsHide:this.editor!=='cursor'||this.hidden});
    this.process.on('error',e=>this.launchError=e);
    this.cdp=this.editor==='cursor'?undefined:await waitFor(async()=>{
      if(this.launchError) throw this.launchError;
      try{return await connect(this.debugPort);}catch{}
    },'workbench',65000);
    const launchTime=Date.now();
    let triedTrust=false;
    this.connection=await waitFor(async()=>{
      try{const c=await read(path.join(this.root,'probe.json'));if(c.port)return c;}catch{}
      if(this.opts.trust!==false){
        const label=this.opts.restricted?"No, I don't trust the authors":'Yes, I trust the authors';
        if(this.cdp){
          const clicked=await this.cdp.click(label).catch(()=>false);
          if(!clicked&&!triedTrust&&!this.opts.restricted&&Date.now()-launchTime>7000&&
            (await this.cdp.text()).includes('Restricted Mode')){
              triedTrust=true;
              await this.cdp.command('Workspaces: Manage Workspace Trust');
              await sleep(600);
              if((await this.cdp.text()).includes('You are in Restricted Mode'))await this.cdp.click('Trust');
          }
        }
        else if(this.process.pid){const nodes=await this.native().catch(()=>[]); const choice=nodes.find(x=>x.type==='ControlType.Button'&& (this.opts.restricted?/No, I don.t trust/:/Yes, I trust|Trust Folder/).test(x.name)); if(choice) await this.native('click',choice.name);}
      }
    },'probe activation',65000);
    if(this.opts.trust!==false){
      await sleep(450);
      if(!this.cdp && this.opts.restricted){
        const nodes=await this.native().catch(()=>[]);
        const choice=nodes.find(x=>x.type==='ControlType.Button'&&/No, I don.t trust/.test(x.name));
        if(choice) await this.native('click',choice.name);
      }
      const text=this.cdp?await this.cdp.text():'';
      if(/trust the authors/i.test(text)) {
        const labels=this.opts.restricted?["No, I don't trust the authors","No, I don’t trust the authors","No, I don't trust"]:
          ['Yes, I trust the authors','Yes, I trust'];
        for(const label of labels) if(await this.cdp.click(label)) break;
        await sleep(750);
      }
    }
    this.info=await this.probe({op:'info'});
    assert(this.info.isolated,'Home or SSH Agent not isolated');
    assert(this.info.storageIsolated,'Global storage not isolated');
    if(!this.info.productVersion && this.opts.restricted){ this.verifiedEntries=[];return this.audit(); }
    assert.equal(this.info.productVersion,this.candidate.manifest.version);
    assert(this.info.extensionPath.toLowerCase().startsWith((this.extensions+path.sep).toLowerCase()));
    assert.equal(this.info.workspace.toLowerCase(),this.workspace.toLowerCase());
    this.verifiedEntries=await verifyInstalled(this.candidate,this.info.extensionPath);
    return this.audit();
  }
  audit() {
    const {version,productVersion,isolated,storageIsolated,trust,trustEnabled,hotExit,restore,lmProvider,cursorProvider}=this.info;
    return {editor:this.editor,version,release:this.version,productVersion,sha256:this.candidate.sha,
      isolated,storageIsolated,trust,trustEnabled,hotExit,restore,lmProvider,cursorProvider,entries:this.verifiedEntries.length};
  }
  async probe(body) {
    const response=await fetch('http://127.0.0.1:'+this.connection.port,{
      method:'POST',headers:{Authorization:'Bearer '+this.connection.token,'Content-Type':'application/json',Connection:'close'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(65000)});
    const payload=await response.json();
    if(!payload.ok)throw Error(payload.error);
    return payload.result;
  }
  async descriptor() {
    return waitFor(async()=>{
      const files=await fs.readdir(this.external).catch(()=>[]);
      for(const f of files.filter(f=>f.endsWith('.json'))){
        const d=await read(path.join(this.external,f)).catch(()=>null);
        if(d && d.processId===this.info.pid) return d;
      }
    },'external MCP descriptor',12000);
  }
  async mcp(mode='external',pin=false,extra={}) {
    const entry=path.join(this.info.extensionPath,mode==='launcher'?'resources/mcp/launch.cjs':'dist/mcp-server.js');
    const transport=new StdioClientTransport(mode!=='builtin'?
      {command:process.execPath,args:[entry,'--external-directory',this.external,...(pin?['--workspace',this.workspace]:[])],
        env:{...this.env,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},cwd:this.root,stderr:'pipe'}:
      {command:this.exe,args:[entry],env:{...this.env,SSH_AUTH_SOCK:'',SSH_AGENT_PID:'',ELECTRON_RUN_AS_NODE:'1',...extra},cwd:this.root,stderr:'pipe'});
    const client=new Client({name:'isolated-qualification',version:'1.0.0'},{capabilities:{}});
    this.clients.push(client);
    await client.connect(transport);
    const call=(name,args,options)=>client.callTool({name,arguments:args},undefined,options);
    return {client,transport,call,run:async(name,args,options)=>(await call(name,args,options)).structuredContent};
  }
  async closeEditor(){
    if(!this.process)return;
    const owned=this.process;
    if(this.hidden)await this.native('close').catch(()=>{});
    try { await super.closeEditor(); }
    catch(e){
      await sleep(900);
      try {process.kill(owned.pid,0);}
      catch(f){if(f.code==='ESRCH'){this.process=undefined;return;}throw f;}
      if(owned.exitCode===null && !owned.signalCode)throw e;
      this.process=undefined;
    }
  }
  async close() {
    for(const c of this.clients) await c.close().catch(()=>{});
    this.clients=[];
    if(this.hidden)await this.native('close').catch(()=>{});
    await this.closeEditor();
  }
}
module.exports={Installed,resource,envFor,read,write,legacy,legacySha,root,freePort,waitFor,sleep,sha256};
