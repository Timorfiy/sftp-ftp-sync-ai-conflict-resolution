const {Installed,write,root,waitFor,sleep,sha256,editor,dir,session,record,report,cellSetup,ui,text,choose,start,screenshot,evidence}=require('./stage-run');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
const startFTP=require(path.join(root,'test/fixtures/ftpServer'));
const {profile}=require('./baseline-run');
const cell=new Installed(editor,dir);
let fixture;
async function perform() {
 const candidate=await cellSetup(cell,process.argv[4]==='update');
 fixture=await startFTP();
 const sb=fixture.sandbox;
 await fs.mkdir(path.dirname(cell.configFile));
 for(const name of ['one','two','independent']){
   await fs.mkdir(path.join(cell.workspace,name));
   await fs.writeFile(path.join(cell.workspace,name,'test.txt'),'initial');
   for(const p of ['DEV','PROD','base'])await sb.mkdir('/'+name+'/'+p);
 }
 const independent=profile(fixture.port,'independent');
 delete independent.profiles;
 const definitions=[independent,profile(fixture.port,'one','DEV'),profile(fixture.port,'two','PROD')];
 await write(cell.configFile,definitions);
 if(process.argv[4]==='update'){

   record.previous=await cell.launch();
   await cell.probe({op:'save',file:'one/test.txt',content:'legacy'});
   await waitFor(()=>sb.exists('/one/PROD/test.txt'),'legacy Global profile');
   await sleep(900);
   await cell.closeEditor();
   await sleep(1000);
   await cell.setVersion(candidate);
 }
 const before=sha256(await fs.readFile(cell.configFile));
 record.installation=await cell.launch();
 record.sameConfig=before===sha256(await fs.readFile(cell.configFile));
 const stores=()=>sb.operations.filter(o=>o.operation==='STOR').map(o=>o.target);
 let from=stores().length;
 const save=async(name,value)=>cell.probe({op:'save',file:name+'/test.txt',content:value});
 const external=async(name,value)=>fs.writeFile(path.join(cell.workspace,name,value+'.watch'),value);
 await sleep(700);
 await save('one','paused change');
 await external('two','paused');
 await save('independent','unchanged destination');
 await external('independent','separate');
 await waitFor(()=>stores().length>=from+2,'independent automatic events',12000);
 await sleep(1300);
 record.independent=stores().slice(from).sort();
 assert.deepEqual(record.independent,['/independent/base/separate.watch','/independent/base/test.txt']);
 assert.equal(String(await sb.read('/independent/base/test.txt')),'unchanged destination');
 from=stores().length;
 record.noRiskyFirstUpload=true;
 await report('paused');
 for(const name of ['one','two']){
   const job=await start(cell,'projectAccess');
   await choose(cell,'Site '+name);
   await choose(cell,'Confirm Destination');
   await ui(cell,'Confirm Destination');
   await cell.done(job);
 }
 await sleep(1000);
 assert.equal(stores().length,from);
 await save('one','dev1');
 await save('two','prod2');
 await external('one','newone');
 await external('two','newtwo');
 await waitFor(()=>stores().length>=from+4,'independent transfers');
 await sleep(1300);
 const accepted=record.assigned=stores().slice(from);
 assert.deepEqual(accepted.sort(),['/one/DEV/test.txt','/one/DEV/newone.watch','/two/PROD/test.txt','/two/PROD/newtwo.watch'].sort());
 await report('assigned');
 const job=await start(cell,'setProfile');
 await choose(cell,'Site two');
 await choose(cell,'DEV');
 await cell.done(job);
 await sleep(900);
 const ack=await start(cell,'projectAccess');
 await choose(cell,'Site two');
 if((await text(cell)).includes('Confirm Destination')){
    await choose(cell,'Confirm Destination');
    await ui(cell,'Confirm Destination');
 }else await require('./installed-remote').escape(cell);
 await cell.done(ack);
 await save('two','dev2');
 await waitFor(()=>sb.exists('/two/DEV/test.txt'),'switched second');
 await write(cell.configFile,[definitions[2],definitions[1],definitions[0]]);
 await sleep(2000);
 await save('one','dev1new');
 await save('two','dev2new');
 await waitFor(async()=>String(await sb.read('/two/DEV/test.txt'))==='dev2new'&&String(await sb.read('/one/DEV/test.txt'))==='dev1new','reordered');
 assert.equal(String(await sb.read('/two/PROD/test.txt')),'prod2');
 assert.equal(await sb.exists('/one/PROD/test.txt'),!!record.previous);
 record.profilesIndependent=true;
 await cell.command('workbench.view.extension.sftp');
 await sleep(850);await screenshot(cell,'profiles');
 await cell.closeEditor();
 await sleep(850);
 record.restart=await cell.launch();
 await save('two','after restart');
 await waitFor(async()=>String(await sb.read('/two/DEV/test.txt'))==='after restart','restored choice');
 record.restartProfile=true;
 await cell.command('sftpSyncAI.emergencyDisconnect');
 await waitFor(()=>fixture.activeConnections===0,'close');
 record.completed=new Date().toISOString();
 await report('complete');
}
perform().catch(async e=>{
 record.error=e.message.slice(0,125);
 console.log('failure',record.error,session,e.stack?.split('\n').slice(-2));
 await screenshot(cell,'failure').catch(()=>{});
 process.exitCode=1;
}).finally(async()=>{await write(evidence,record);await cell.close();if(fixture)await fixture.close()});
