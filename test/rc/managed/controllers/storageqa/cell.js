'use strict';
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {Installed,root,resource,sha256}=require('../harness');
const {readArchive,writeArchive,verifyInstalled}=require(path.join(root,'test/rc/artifacts'));

class StorageCell extends Installed {
  constructor(editor,directory) {
    super(editor,directory,{settings:{'workbench.localHistory.enabled':true,'window.title':'SFTP Sync AI · Isolated acceptance'}});
    assert.equal(path.dirname(directory),path.resolve(__dirname,'../profiles'));
    assert(/^storageqa-[a-zA-Z0-9._-]+$/.test(path.basename(directory)));
    assert(this.editor==='vscode'||this.hidden);
  }
  async prepareStage(stage) {
    assert(/^[a-zA-Z0-9_-]+$/.test(stage));
    const file=path.resolve(__dirname,'../builds',stage,'sftp-sync-ai-1.0.0.vsix');
    const candidate=await resource(file,sha256(await fs.readFile(file)),'1.0.0');
    await this.prepare(candidate);
  }
  async install(file) {
    if(path.basename(file)!=='probe.vsix')return super.install(file);
    const entries=await readArchive(file);
    const json=JSON.parse(entries.get('extension/package.json'));
    assert.equal(json.publisher,'sftp-sync-qa');
    json.activationEvents=['*','onFileSystem:sftp-sync-remote'];
    entries.set('extension/package.json',Buffer.from(JSON.stringify(json)));
    entries.set('extension/storage-qa.cjs',await fs.readFile(path.join(__dirname,'probe.js')));
    entries.set('extension/storage-categories.cjs',await fs.readFile(path.join(__dirname,'categories.js')));
    let source=entries.get('extension/extension.js').toString();
    const before='if (product) await product.activate();';
    const initial="if (request.op === 'info') return info();";
    assert(source.includes(before)&&source.includes(initial));
    source=source.replace(before,[
      "if (!product) throw Error('Missing installed package');",
      "const audit=require('./storage-qa.cjs')(context,root,product);",
      "await product.activate();",
    ].join('\n')).replace(initial,[
      initial,
      "if (request.op === 'saveAttempt') {",
      "  const doc=vscode.window.activeTextEditor?.document;",
      "  if(doc?.uri.scheme!=='sftp-sync-remote')throw Error('Missing isolated working document');",
      "  let saved=false;",
      "  try {saved=await doc.save();}catch{}",
      "  return {saved,dirty:doc.isDirty,hash:crypto.createHash('sha256').update(doc.getText()).digest('hex')};",
      "}",
      "if(request.op==='storageSettings')return {history:vscode.workspace.getConfiguration('workbench.localHistory').get('enabled')};",
      "if(request.op.startsWith('storage'))return audit(request);",
    ].join('\n'));
    source=source.replace('if (Array.isArray(value)) return value.map(deserialize);',
      "if(value?.storageRoot===true)return vscode.Uri.file(workspace); if (Array.isArray(value)) return value.map(deserialize);");
    entries.set('extension/extension.js',Buffer.from(source));
    const qa=path.join(this.root,'storage-probe.vsix');
    await writeArchive(qa,entries);
    return super.install(qa);
  }
  async startCapture(values) {
    const install=await this.launch();
    assert(install.trust&&install.trustEnabled&&install.isolated&&install.storageIsolated);
    assert.equal(install.hotExit,'onExitAndWindowClose');
    assert.equal(install.restore,'all');
    const capture=await this.probe({op:'storageBegin',values});
    const settings=await this.probe({op:'storageSettings'});
    await this.descriptor();
    return {...install,...settings,capture,rootPid:this.process.pid,extensionHostPid:this.info.pid};
  }
  async verify() {
    return (await verifyInstalled(this.candidate,this.info.extensionPath)).length;
  }
  async closeEditor(){
    if(this.process){
      const args=this.process.spawnargs;
      assert(args.includes(this.data)&&args.includes(this.extensions)&&args.includes(this.workspace));
      assert.equal(this.process.spawnfile,this.exe);
      assert.notEqual(this.process.pid,process.pid);
    }
    await super.closeEditor();
  }
  async cache() {
    const directory=path.join(this.storage,'access-v1','remote-cache');
    const entries=await fs.readdir(directory,{recursive:true}).catch(()=>[]);
    const rows=[];
    for(const entry of entries.filter(n=>n.endsWith('.work'))){
      const file=path.join(directory,entry);
      const buffer=await fs.readFile(file);
      assert.equal(buffer.toString('ascii',0,4),'RMC1');
      const end=40+buffer.readUInt32BE(4);
      const header=buffer.subarray(40,end);
      assert.equal(sha256(header),buffer.toString('hex',8,40));
      const data=JSON.parse(header);
      const local=buffer.subarray(end,end+data.localSize);
      const base=data.localHash===data.baseHash?local:buffer.subarray(end+data.localSize);
      assert(sha256(local)===data.localHash&&sha256(base)===data.baseHash);
      rows.push({file,profile:data.profile,status:data.status,name:data.path,local,base,hash:sha256(buffer)});
    }
    return rows;
  }
  async backups() {
    const root=path.join(this.storage,'backup-catalog','copies');
    const files=await fs.readdir(root,{recursive:true}).catch(()=>[]);
    const hashes=[];
    for(const file of files.filter(n=>n.endsWith('.bak')))hashes.push(sha256(await fs.readFile(path.join(root,file))));
    return hashes.sort();
  }
}
module.exports={StorageCell};
