'use strict';
const {Installed,resource,envFor,write,waitFor,sha256} = require('../harness');
const {readArchive,writeArchive} = require('../../../test/rc/artifacts');
const {textReply} = require('../../../test/fixtures/mcpText');
const {Client} = require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport} = require('@modelcontextprotocol/sdk/client/stdio.js');
const path = require('node:path');
const fs = require('node:fs/promises');
const assert = require('node:assert/strict');
const os = require('node:os');
const {execFile} = require('node:child_process');
const exec = require('node:util').promisify(execFile);
const crypto = require('node:crypto');
const base = __dirname;
const local = (...parts) => path.join(base,...parts);
const profile = id => local('profiles',id+'-'+crypto.randomUUID().slice(0,8));
const editions = {
  vscode:{version:'1.104.0',exe:local('vscode','Code.exe')},
  cursor:{version:'3.17.8',exe:local('cursor','Cursor.exe')}
};
const node = version => local('downloads','node-'+version,'node.exe');
const hosts = ['20.0.0','22.0.0'];
const archive = path.resolve(base, '../builds/rc/sftp-sync-ai-1.0.0.vsix');
const pin = require('../qualification.json').expected;
const equalPath = (a,b) => path.resolve(a).toLowerCase()===path.resolve(b).toLowerCase();
const desc = data => ({size:Buffer.byteLength(data),sha256:sha256(Buffer.from(data))});
const proxy = 'http://127.0.0.1:1';
function isolate(env) {
  return {...env, HTTP_PROXY:proxy,HTTPS_PROXY:proxy,NO_PROXY:'localhost,127.0.0.1',
    GIT_ALLOW_PROTOCOL:'file',ELECTRON_NO_ATTACH_CONSOLE:'1'};
}

class SmallEditor extends Installed {
  constructor(id) {
    super(id,profile(id),{settings:{
      'http.proxy':proxy,'http.proxySupport':'override','http.systemCertificates':false,
      'workbench.enableExperiments':false,'workbench.tips.enabled':false,
      'telemetry.feedback.enabled':false,'window.restoreWindows':'none',
      'task.allowAutomaticTasks':'off','terminal.integrated.enablePersistentSessions':false,
      'accessibility.signals.terminalBell':{'sound':'off'},
      'extensions.verifySignature':true
    }});
    this.exe = editions[id].exe;
    this.env = isolate(this.env);
    this.hidden = id === 'cursor';
    if (this.hidden) this.native = require('./owned').native;
  }
  async install(file) {
    if (equalPath(file,path.join(this.root,'probe.vsix'))) {
      const entries=await readArchive(file), key='extension/extension.js';
      const probe = entries.get(key).toString();
      const marker = "if (request.op === 'info') return info();";
      assert(probe.includes(marker));
      const extra = await fs.readFile(local('editor-api.js'),'utf8');
      entries.set(key,Buffer.from(probe.replace(marker,marker+'\n'+extra)));
      const revised = path.join(this.root,'api-probe.vsix');
      await writeArchive(revised,entries);
      return super.install(revised);
    }
    return super.install(file);
  }
}

async function help(id, candidate, directory, entry, workspace, profile, online) {
  const command = node(id), env = isolate(envFor(profile));
  const runtime = await exec(command,['--version'],{env,cwd:profile,windowsHide:true,timeout:10000});
  assert.equal(runtime.stdout.trim(),'v'+id);
  const transport = new StdioClientTransport({
    command, args:[entry,'--external-directory',directory,'--workspace',workspace], cwd:profile, env, stderr:'pipe'
  });
  let stderrBytes=0;
  transport.stderr?.on('data',data=>{stderrBytes+=data.length;});
  const client = new Client({name:'isolated-compatibility',version:'1.0.0'},{capabilities:{}});
  const guideFile=candidate.entries.get('extension/resources/mcp/guides.json');
  const guides=guideFile && JSON.parse(guideFile);
  const responses={oneBlock:0,twoBlocks:0};
  async function call(name,input={}) {
    const {content}=await client.callTool({name,arguments:input},undefined,{timeout:13000});
    assert([1,2].includes(content.length) && content.every(b=>b.type==='text'));
    const first=JSON.parse(content[0].text);
    if(content.length===2) {
      assert.equal(first.dataBlock,1);
      responses.twoBlocks++;
    } else responses.oneBlock++;
    return textReply(content);
  }
  try {
    await client.connect(transport,{timeout:15000});
    const server = client.getServerVersion();
    assert.equal(server.name,'sftp-sync-ai-conflicts');
    assert.equal(server.version,candidate.manifest.version);
    const tools = (await client.listTools()).tools.map(t=>t.name).sort();
    for (const n of ['get_documentation','conflicts_workspaces','get_capabilities','remote_read','db_query','ssh_exec']) assert(tools.includes(n),n);
    assert.equal(new Set(tools).size,tools.length);
    const index = await call('get_documentation');
    assert.equal(index.ok,true);
    assert.equal(index.version,candidate.manifest.version);
    if(guides) {
      assert(Object.keys(guides).length>=24);
      assert.deepEqual(index.topics,Object.entries(guides).map(([topic,[title]])=>({topic,title})));
    }
    const pages = [],toolDocs=[];
    async function readTopic(topic) {
      let text='', cursor, count=0;
      const seen=new Set();
      do {
        const page = await call('get_documentation',{topic,...(cursor?{cursor}:{})});
        assert(page.ok && page.topic===topic && typeof page.content==='string' && page.content.length>0,topic);
        if(guides) {
          assert(Buffer.byteLength(page.content)<=12288,topic);
          const byTool=topic.startsWith('tool:');
          const [title,,...related]=guides[byTool?'tools':topic];
          assert.equal(page.title,byTool?topic.slice(5):title);
          assert.deepEqual(page.related,related);
        }
        assert(++count<=100);
        text+=page.content; cursor=page.cursor;
        if(cursor) { assert(!seen.has(cursor));seen.add(cursor); }
      } while(cursor);
      return {text,count};
    }
    for (const {topic} of index.topics) {
      const {text,count}=await readTopic(topic);
      const match = [...candidate.entries].find(([name,bytes])=>
        (!guides || name.toLowerCase()===('extension/'+guides[topic][1]).toLowerCase())
        && name.startsWith('extension/') && name.endsWith('.md') && bytes.equals(Buffer.from(text)));
      assert(match,'Returned documentation is not the installed text: '+topic);
      pages.push({topic,pages:count,file:match[0],...desc(text)});
    }
    if(guides) {
      assert(responses.twoBlocks>0 && responses.oneBlock>0);
      const reference=candidate.entries.get('extension/'+guides.tools[1]).toString();
      const heads=[...reference.matchAll(/^## ([^\r\n]+)\r?$/gm)];
      for (const tool of tools) {
        const i=heads.findIndex(h=>h[1]===tool);
        assert(i>=0,'Missing tool heading in supplied VSIX: '+tool);
        const expected=reference.slice(heads[i].index,heads[i+1]?.index);
        const {text,count}=await readTopic('tool:'+tool);
        assert(text===expected,'Wrong text for tool:'+tool);
        toolDocs.push({tool,pages:count,...desc(text)});
      }
      assert.equal((await call('get_documentation',{topic:'unknown_compatibility_topic'})).error?.code,'topic_not_found');
    }
    assert(pages.some(p=>p.topic==='permissions'));
    assert(pages.some(p=>p.topic==='platforms'));
    const discovery = await call('conflicts_workspaces');
    if (online) {
      assert.equal(discovery.ok,true,discovery.error?.code);
      assert.equal(discovery.workspaces.length,1);
      assert(equalPath(discovery.workspaces[0].root,workspace));
      assert.equal(discovery.workspaces[0].connections.length,0);
    } else {
      assert.equal(discovery.error?.code,'editor_required');
    }
    return {runtime:runtime.stdout.trim(),server,tools,topicCount:pages.length,pages,toolDocs,stderrBytes,
      responseSource:'content[].text',responses,
      discovery:online?'one empty matching workspace':discovery.error?.code};
  } finally { await client.close().catch(()=>{}); }
}

async function offline(report,candidate) {
  const folder=profile('offline');
  const directory=path.join(folder,'registry'),workspace=path.join(folder,'workspace'),app=path.join(folder,'package');
  const env = envFor(folder);
  for (const d of [directory,workspace,app,env.APPDATA,env.LOCALAPPDATA,env.TEMP]) await fs.mkdir(d,{recursive:true});
  for (const [name,bytes] of candidate.entries) {
    if (!name.startsWith('extension/')) continue;
    const target=path.resolve(app,name.slice(10));
    assert(target.startsWith(app+path.sep));
    await fs.mkdir(path.dirname(target),{recursive:true});
    await fs.writeFile(target,bytes,{flag:'wx'});
  }
  const launcher=path.join(app,'resources/mcp/launch.cjs');
  report.stdio=[];
  for (const id of hosts) {
    report.stdio.push(await help(id,candidate,directory,launcher,workspace,folder,false));
  }
  assert.deepEqual(report.stdio[0].tools,report.stdio[1].tools);
}

async function editor(id,report,candidate) {
  if (id==='cursor') {
    // Both helpers resolve the single permitted profile parent relative to their own path.
    for (const file of ['owned.js','owned.ps1']) await fs.copyFile(local('..',file),local(file));
  }
  const cell=new SmallEditor(id);
  report.profile=path.basename(cell.root);
  try {
    await cell.prepare(candidate);
    report.version=cell.version;
    assert.equal(cell.version,editions[id].version);
    report.launch=await cell.launch();
    assert(cell.info.productActive && cell.info.trust && cell.info.trustEnabled);
    assert(id==='cursor'?cell.info.cursorProvider:cell.info.lmProvider);
    report.api=await cell.probe({op:'editorApi'});
    assert(report.api.tempIsolated && report.api.roamingIsolated && report.api.localIsolated);
    assert(report.api.fsProvider && report.api.terminalProvider && report.api.secretStorage);
    const expected=candidate.manifest.contributes.commands.map(c=>c.command).sort();
    report.commands=cell.info.commands.filter(c=>c.startsWith('sftpSyncAI.')).sort();
    report.missing=expected.filter(c=>!report.commands.includes(c));
    assert.deepEqual(report.missing,[]);
    report.advertisedCommands=expected.length;
    assert.deepEqual(await cell.probe({op:'scope',put:true}),{present:false,now:true});
    assert.deepEqual(await cell.probe({op:'scope',clear:true}),{present:true,now:false});
    report.syntheticSecretRoundtrip=true;
    const job=await cell.probe({op:'start',command:'sftpSyncAI.projectHelp'});
    const status=await waitFor(async()=>{
      const r=await cell.probe({op:'job',id:job.id});
      return r.status!=='pending'?r:undefined;
    },'Project Access Help',15000);
    assert.equal(status.status,'done');
    report.helpTab=await waitFor(async()=>{
      const tabs=await cell.probe({op:'tabs'});
      return tabs.find(t=>/project-access\.md/i.test(t.label))?.label;
    },'project-access.md preview',10000);
    await cell.descriptor();
    report.stdio=[];
    for (const version of hosts) {
      report.stdio.push(await help(version,candidate,cell.external,path.join(cell.info.extensionPath,'resources/mcp/launch.cjs'),cell.workspace,cell.root,true));
    }
  } finally {
    const child=cell.process;
    await cell.close();
    if (child) {
      await waitFor(()=>child.exitCode!==null || child.signalCode!==null,'owned editor closed',8000);
      report.closed=true;
    }
    await fs.rm(path.join(cell.root,'probe.json'),{force:true});
  }
}

(async()=>{
  const [id,file=archive,sha=pin]=process.argv.slice(2);
  assert(['offline','vscode','cursor'].includes(id));
  assert(/^[a-f0-9]{64}$/i.test(sha));
  const candidate=await resource(path.resolve(file),sha.toLowerCase(),'1.0.0');
  const report={start:new Date().toISOString(),os:os.version(),release:os.release(),arch:os.arch(),
    id,vsix:sha.toLowerCase(),controller:process.version,result:'FAIL'};
  const log=local('proof',id+'-'+sha.slice(0,12).toLowerCase()+'-'+Date.now()+'.json');
  try {
    if (id==='offline') await offline(report,candidate);
    else await editor(id,report,candidate);
    report.result='PASS';
  } catch(e) {
    report.error=e.message.slice(0,320);
    report.trace=e.stack.split('\n').slice(-5).filter(l=>l.trim().startsWith('at '));
    process.exitCode=1;
  } finally {
    report.end=new Date().toISOString();
    await write(log,report);
    console.log(JSON.stringify({id,log,result:report.result,profile:report.profile,version:report.version,closed:report.closed,
      commands:report.advertisedCommands,topics:report.stdio?.map(t=>[t.runtime,t.topicCount]),error:report.error}));
  }
})().catch(err=>{process.exitCode=1;console.error(err.message);});
