'use strict';
// A single password entered through 0.10.0's own UI. A new process must
// authenticate with the original endpoint after upgrade and rollback.
// Never inspect the editor's credential files or export the stored value.
const assert=require('node:assert/strict');
const path=require('node:path');
const fs=require('node:fs/promises');
const {randomUUID,generateKeyPairSync}=require('node:crypto');
const {utils}=require('ssh2');
const {write,root,sleep,sha256,record,report,cellSetup,resource,legacy,legacySha,
  waitFor,waitText,ui,enter,text,start}=require('./stage-run');
const {execute}=require('./installed-mcp');
const ftp=require(path.join(root,'test/fixtures/ftpServer'));
const sftp=require(path.join(root,'test/fixtures/sftpServer'));

async function savedLogin(cell){
  const secure=process.argv[4]==='sftp',protocol=secure?'sftp':'ftp';
  record.case='T01 T03 previous SecretStorage lookup on the original '+protocol+' endpoint';
  const candidate=await cellSetup(cell,true);
  const old=await resource(legacy,legacySha,'0.10.0');
  const hostKey=generateKeyPairSync('ec',{namedCurve:'prime256v1',privateKeyEncoding:{type:'sec1',format:'pem'}}).privateKey;
  const expected=sha256(utils.parseKey(hostKey).getPublicSSH());
  const fixture=secure?await sftp({hostKey}):await ftp();
  const sb=fixture.sandbox;
  sb.credentials.password=randomUUID();
  record.logins=[];
  try {
    await fs.mkdir(path.dirname(cell.configFile));
    const config={name:'Saved login',protocol,host:'127.0.0.1',port:fixture.port,
      username:sb.credentials.username,password:'prompt',remotePath:'/',uploadOnSave:false,
      conflictCheck:false,watcher:{files:false},backup:{enabled:false}};
    await write(cell.configFile,config);
    const original=sha256(await fs.readFile(cell.configFile));
    let prompts=0;
    const phases=[['previous',old],['reopen',old],['installation',candidate],
      ...(secure?[['partial',candidate]]:[]),['rollback',old]];
    for(const [phase,pkg] of phases){
      if(phase==='installation'||phase==='rollback')await cell.setVersion(pkg);
      if(phase==='partial')await write(cell.configFile,{...config,ssh:{keepalive:0}});
      if(secure&&phase==='rollback')await write(cell.configFile,config);
      const fingerprint=sha256(await fs.readFile(cell.configFile));
      if(phase!=='partial')assert.equal(fingerprint,original);
      const file=phase+'.txt',body='Fixture '+randomUUID();
      await fs.writeFile(path.join(cell.workspace,file),body);
      record[phase]=await cell.launch();
      assert.equal(record[phase].sha256,pkg.sha);
      assert(record[phase].trust && record[phase].isolated && record[phase].storageIsolated);
      assert.equal(fingerprint,sha256(await fs.readFile(cell.configFile)));
      assert.equal(fixture.activeConnections,0);
      const before=sb.connectionCount;
      if(phase==='partial'){
        const connect=await start(cell,'connectProject');
        await ui(cell,'Connect');
        await cell.done(connect);
        assert.equal(fixture.activeConnections,1);
        record.partialReuse=true;
      }
      const task=await cell.start('sftpSyncAI.upload.file',[{file}]);
      if(phase==='previous'){
        await waitText(cell,'Enter your password');
        if(cell.cdp){
          const protectedInput=await cell.cdp.evaluate("!!document.querySelector('.quick-input-widget input[type=password]:focus')");
          assert(protectedInput,'Expected test password input');
          await enter(cell,sb.credentials.password);
        } else {
          assert(cell.hidden,'Cursor test must use isolated UI');
          await cell.native('enter',sb.credentials.password,{secret:true,expected:'Enter your password'});
        }
        prompts++;
        await waitText(cell,'to Secret Storage?');
        await ui(cell,'Save');
        if(secure){
          await waitFor(async()=>(await text(cell)).includes(expected),'expected 0.10.0 SSH fingerprint',12000);
          await ui(cell,'Accept');
          record.hostKeyVerified=true;
        }
      }
      await waitFor(async()=>{
        const job=await cell.probe({op:'job',id:task.id});
        if(job.status==='pending')return false;
        assert.equal(job.status,'done','Upload did not complete');
        return true;
      },phase+' upload with the original endpoint',15000);
      await waitFor(async()=>String(await sb.read('/'+file).catch(()=>''))===body,phase+' server bytes',8000);
      const logins=sb.connectionCount-before;
      const uploads=sb.operations.filter(row=>row.operation===(secure?'OPEN_WRITE':'STOR')&&row.target==='/'+file).length;
      assert.equal(logins,1);
      assert.equal(uploads,1);
      assert.equal(fingerprint,sha256(await fs.readFile(cell.configFile)));
      record.logins.push({phase,logins,uploads,bytesMatch:true,configUnchanged:true,prompts});
      await report('Verified '+phase);
      // Allow the editor to flush its pending writes before closing.
      // Hidden Cursor windows can remain resident after Close Window.
      await sleep(5500);
      if(cell.editor==='vscode'){
        const owned=cell.process;
        await cell.start('workbench.action.closeWindow').catch(()=>undefined);
        await waitFor(()=>owned.exitCode!==null,'the test editor to exit normally',15000);
      }
      record.shutdown=cell.editor==='vscode'?'closeWindow':'owned test process';
      await cell.closeEditor();
      await waitFor(()=>fixture.activeConnections===0,'close old connection');
      await sleep(900);
    }
    assert.equal(prompts,1);
    assert.equal(sb.connectionCount,phases.length);
    record.completed=new Date().toISOString();
    await report('One entry, '+phases.length+' independent logins');
  } finally {await fixture.close();}
}
void execute(savedLogin);
