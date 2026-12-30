'use strict';
// A test-only delay of one FTP completion response in a disposable process.
// Both data transfers originate from the installed extension in VS Code.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {Installed,root,write,waitFor,sleep,sha256,resource}=require('./harness');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));
const stage=process.argv[2]||'rc';
assert(/^[a-z0-9-]+$/.test(stage));
const label='switch-dialog-'+randomUUID(),dir=path.join(__dirname,'filelab',label);
const record={stage,started:new Date().toISOString(),checks:[],dialogs:[]};
const log=path.join(__dirname,'filelab',label+'.json');
const cell=new Installed('vscode',path.join(dir,'editor'));
async function main() {
  const pkg=path.join(__dirname,'builds',stage,'sftp-sync-ai-1.0.0.vsix');
  const candidate=await resource(pkg,sha256(await fs.readFile(pkg)),'1.0.0');
  await fs.mkdir(dir);
  await fs.mkdir(path.join(dir,'temp'));
  for(const key of ['TEMP','TMP','TMPDIR'])process.env[key]=path.join(dir,'temp');
  const server=await ftp(),sb=server.sandbox;
  const file='selected.txt';
  const site=profile=>'/'+profile+'/'+file;
  const stores=()=>sb.operations.filter(row=>row.operation==='STOR').map(row=>row.target);
  const mark=async step=>{record.checks.push({step,stores:stores(),sessions:server.activeConnections});await write(log,record);};
  const original=fs.writeFile;
  let hold;
  try {
    await cell.prepare(candidate);
    await mark('installed');
    for(const name of ['base','DEV','PROD'])await sb.mkdir('/'+name);
    await fs.mkdir(path.dirname(cell.configFile));
    await write(cell.configFile,{name:'Test profile',host:'127.0.0.1',port:server.port,protocol:'ftp',...sb.credentials,
      defaultProfile:'DEV',remotePath:'/base',profiles:{DEV:{remotePath:'/DEV'},PROD:{remotePath:'/PROD'}},
      uploadOnSave:true,conflictCheck:false,watcher:{files:false,autoUpload:false},connectTimeout:60000,
      backup:{enabled:false}});
    await fs.writeFile(path.join(cell.workspace,file),'initial');
    record.audit=await cell.launch();
    assert(record.audit.trust&&record.audit.trustEnabled&&record.audit.isolated&&record.audit.storageIsolated);
    await cell.descriptor();
    const client=await cell.mcp('launcher',true);
    const [scope]=(await client.run('conflicts_workspaces',{})).workspaces;
    const id=scope.connections[0].connectionId;
    const profile=async()=> (await client.run('get_capabilities',{workspace:scope.bucket,connectionId:id})).profile;
    assert.equal(await profile(),'DEV');
    await mark('DEV ready');
    fs.writeFile=async(name,...args)=>{
      const result=await original(name,...args);
      if(hold && !hold.reached && name===hold.fixturePath) {
        const current=hold;
        current.reached=true;
        await current.pause;
      }
      return result;
    };
    const pending=async(owner,content)=>{
      let release;
      const pause=new Promise(done=>{release=done;});
      hold={fixturePath:sb.resolve(site(owner)).localPath,reached:false,pause,release};
      const status=await cell.probe({op:'save',file,content});
      assert(status.saved&&!status.dirty);
      await waitFor(()=>hold.reached,'server holding its completion',13000);
      await mark(owner+' pending');
    };
    const switchTo=async(from,to,choice)=>{
      const job=await cell.start('sftpSyncAI.setProfile',[id]);
      await waitFor(async()=> (await cell.cdp.text()).includes('Set Profile'),'profile selection',10000);
      await sleep(350);
      await cell.cdp.send('Input.insertText',{text:to});
      await waitFor(async()=>{
        const names=await cell.cdp.evaluate("Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).filter(e=>e.getBoundingClientRect().height>0).map(e=>e.innerText)");
        return names.length===1 && names[0].includes('/'+to);
      },'exact destination',10000);
      await cell.cdp.key('Enter','Enter',13);
      const content=await waitFor(async()=>{
        const result=await cell.cdp.evaluate("(()=>{const pick=document.querySelector('.quick-input-widget'); return {text:pick?.innerText||'',progress:pick?.querySelector('input')?.getAttribute('placeholder')||''};})()");
        return result.text.includes('Finish and Switch')&&result;
      },'switch choices',12000);
      const recordChoice={from,to,choice,progress:content.progress,fromVisible:content.text.includes('/'+from),
        toVisible:content.text.includes('/'+to),allChoices:['Stay on Current Profile','Finish and Switch','Cancel Remaining and Switch'].every(name=>content.text.includes(name))};
      const pic=path.join(dir,'choice-'+record.dialogs.length+'.png');
      await cell.cdp.screenshot(pic);
      recordChoice.screenshot=path.basename(pic);
      recordChoice.sha256=sha256(await fs.readFile(pic));
      record.dialogs.push(recordChoice);
      await mark(choice+' offered');
      assert(recordChoice.allChoices&&recordChoice.fromVisible&&recordChoice.toVisible);
      assert.match(content.progress,/1 active.*1 awaiting verification/);
      await cell.cdp.pick(choice);
      if(choice==='Finish and Switch') {
        await sleep(350);
        assert.equal(await profile(),from);
        hold.release();
      }
      await cell.done(job);
      if(choice==='Cancel Remaining and Switch')hold.release();
      recordChoice.after=await profile();
      assert.equal(recordChoice.after,choice==='Stay on Current Profile'?from:to);
      await mark(choice+' completed');
    };
    await pending('DEV','first authorized update');
    await switchTo('DEV','PROD','Stay on Current Profile');
    await switchTo('DEV','PROD','Finish and Switch');
    assert.equal(String(await sb.read(site('DEV'))),'first authorized update');
    assert.equal(await sb.exists(site('PROD')),false);
    await pending('PROD','second authorized update');
    await switchTo('PROD','DEV','Cancel Remaining and Switch');
    await sleep(900);
    assert.deepEqual(stores(),[site('DEV'),site('PROD')]);
    assert.equal(String(await sb.read(site('DEV'))),'first authorized update');
    assert.equal(String(await sb.read(site('PROD'))),'second authorized update');
    const activity=path.join(cell.storage,'access-v1','activity',id);
    record.journal=[];
    for(const file of await fs.readdir(activity)) {
      if(!file.endsWith('.record'))continue;
      const line=await fs.readFile(path.join(activity,file),'utf8');
      assert.equal(sha256(Buffer.from(line.slice(65))),line.slice(0,64));
      const row=JSON.parse(line.slice(65));
      record.journal.push({profile:row.profile,status:row.status,states:row.items.map(step=>step.state)});
    }
    assert.equal(record.journal.find(row=>row.profile==='DEV').status,'completed');
    assert.equal(record.journal.find(row=>row.profile==='PROD').status,'unknown');
    await cell.command('sftpSyncAI.emergencyDisconnect');
    await waitFor(()=>server.activeConnections===0,'closed',8000);
    await mark('closed without replay');
    record.verified=true;
  } finally {
    hold?.release();
    fs.writeFile=original;
    await server.close();
    await cell.close();
    record.closed=!cell.process;
    record.finished=new Date().toISOString();
    await write(log,record);
  }
}
console.log(label);
main().then(()=>console.log('Verified and closed.')).catch(error=>{
  console.log('Isolated test failed at',record.checks.at(-1)?.step,error.code||error.name,error.stack?.split('\n').filter(line=>line.includes('installed-switch-dialog.js')).at(0));
  process.exitCode=1;
});
