'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {Installed,waitFor,sha256}=require('../stage-run');
const {desktopNative:native}=require('../owned');
const {readArchive,writeArchive,verifyInstalled}=require('../../../test/rc/artifacts');
const {connect}=require('../../../test/rc/cdp');
const slots={A:'workspace',B:'second',C:'third',E:'unreviewed'};
class RootEditor extends Installed {
 constructor(editor,profile,mode,saved){
  super(editor,profile,{trust:mode!=='disabled',restricted:mode==='trust',external:mode!=='trust',settings:{
    'chat.disableAIFeatures':true,'editor.accessibilitySupport':'on','files.autoSave':'off',
    'workbench.editor.enablePreview':false,'workbench.startupEditor':'none',
    'security.workspace.trust.emptyWindow':false,
  }});
  this.saved=saved;
  this.mode=mode;
  this.slots=Object.fromEntries(Object.entries(slots).map(([k,name])=>[k,path.join(profile,name)]));
  if(editor==='cursor')this.native=native;
 }
 async install(file){
   if(file!==path.join(this.root,'probe.vsix'))return super.install(file);
   const archive=await readArchive(file),script='extension/extension.js';
   const manifest=JSON.parse(archive.get('extension/package.json'));
   manifest.capabilities={untrustedWorkspaces:{supported:true}};
   archive.set('extension/package.json',Buffer.from(JSON.stringify(manifest)));
   const before=archive.get(script).toString();
   const a=before.indexOf('const primary='),b=before.indexOf('const product = vscode.extensions.getExtension');
   const marker="if (request.op === 'info') return info();";
   assert(a>=0&&b>a&&before.includes(marker));
   const src=before.slice(0,a)+[
     'const slots=Object.fromEntries(Object.entries('+JSON.stringify(slots)+').map(([k,name])=>[k,path.join(root,name)]));',
     'const workspace=slots.A;',
     'const slot=folder=>Object.keys(slots).find(k=>folder.uri.scheme==="file"&&folder.uri.fsPath.toLowerCase()===slots[k].toLowerCase());',
     'function currentRoots(){const keys=(vscode.workspace.workspaceFolders||[]).map(slot);',
     ' if(!keys.length||keys.some(k=>!k))throw Error("Unexpected workspace");return keys;}',
     'currentRoots();',
     this.mode==='multi'||this.mode==='hooks'
        ?'if(!vscode.workspace.isTrusted&&!fs.existsSync(path.join(root,"probe.json")))await new Promise(r=>vscode.workspace.onDidGrantWorkspaceTrust(r));':'',
     'const lastEvents=[];const windowId=crypto.randomUUID();',
     'context.subscriptions.push(vscode.workspace.onDidChangeWorkspaceFolders(e=>{',
     '  lastEvents.push({added:e.added.map(slot),removed:e.removed.map(slot)});',
     '}));',
     'function testUri({slot,file}){if(!Object.hasOwn(slots,slot)||!/^[a-zA-Z0-9_-]+[.](?:txt|watch)$/.test(file))throw Error("Invalid synthetic path");',
     ' return vscode.Uri.file(path.join(slots[slot],file));}',
     '',
   ].join('\n')+before.slice(b).replace(marker,()=>marker+'\nconst handled = await ('+
       require('./operations').toString()+')(request);\nif (handled !== undefined) return handled;')
     .replace("path.join(root,alt?'probe-2.json':'probe.json')","path.join(root,'probe.json')");
   archive.set(script,Buffer.from(src));
   const probe=path.join(this.root,'folders-qa.vsix');
   await writeArchive(probe,archive);
   return super.install(probe);
 }
 async launch(){
   try {return await super.launch();}
   catch(error){
     if(!this.process||this.process.exitCode!==null||!this.connection||!this.connection.port)throw error;
     const old=this.connection.port;
     await waitFor(async()=>{
       const s=await this.state().catch(()=>undefined);
       return s&&this.connection.port!==old;
     },'reloaded initial extension host',18000);
     this.info=await this.probe({op:'info'});
     assert(this.info.isolated&&this.info.storageIsolated&&this.info.workspace.toLowerCase()===this.workspace.toLowerCase());
     assert(this.info.extensionPath.toLowerCase().startsWith((this.extensions+path.sep).toLowerCase()));
     this.verifiedEntries=await verifyInstalled(this.candidate,this.info.extensionPath);
     this.saved.initialHostReload=true;
     return this.audit();
   }
 }
 async state(){
    const url=JSON.parse(await fs.readFile(path.join(this.root,'probe.json'),'utf8'));
    assert(Number.isInteger(url.port)&&url.port>0&&url.port<=65535&&url.token);
    this.connection=url;
    const state=await this.probe({op:'rootState'});
    assert(state.homeIsolated&&state.version==='1.0.0'&&state.active);
    return state;
 }
 async ensureCDP(){
    if(this.editor!=='vscode')return;
    if(this.cdp&&await this.cdp.evaluate('document.readyState').catch(()=>undefined))return;
    assert(this.process&&this.process.exitCode===null&&!this.process.signalCode);
    this.cdp=await connect(this.debugPort);
 }
 async buttons(){
    if(this.editor==='cursor')return (await this.native()).filter(n=>n.enabled&&n.type==='ControlType.Button').map(n=>n.name);
    await this.ensureCDP();
    return this.cdp.evaluate("Array.from(document.querySelectorAll('button,a[role=button],.monaco-button,.action-label')).filter(n=>n.offsetWidth&&n.offsetHeight).map(n=>(n.innerText||n.textContent||'').trim()||n.getAttribute('aria-label')||'')");
 }
 async click(label){
    if(this.editor==='cursor')return this.native('click',label);
    await this.ensureCDP();return this.cdp.click(label);
 }
 async shot(name){
    if(!/^[a-z0-9-]+$/.test(name))throw Error('Invalid screenshot name');
    const file=path.join(this.root,name+'.png');
    if(this.editor==='cursor')await this.native('screenshot',name);
    else {await this.ensureCDP();await this.cdp.screenshot(file);}
    const bytes=await fs.readFile(file);
    (this.saved.screenshots??=[]).push({file:name+'.png',bytes:bytes.length,sha256:sha256(bytes)});
 }
 async allowedLabels(){
   const buttons=await this.buttons();
   return buttons.filter(n=>n.length<110&&/trust|folder|access|continue|cancel|restart|reload|window|don't|allow|review|remove|open|workspace|restricted|action/i.test(n))
     .map(n=>n.replace(/[a-f0-9-]{36}/g,'test-id'));
 }
 async capture(name){
    const state=await this.state();
    const {windowId,...details}=state;
    this.saved.editorStates[name]=details;
    this.info.pid=state.pid;
    return state;
 }
}
module.exports={RootEditor};
