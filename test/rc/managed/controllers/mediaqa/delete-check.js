'use strict';
// Separate Local control using the existing MCP integration tests and their
// two loopback fixtures. SFTP_TEST_BINARY_DIR supplies the generated media.
const fs=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {execFile}=require('node:child_process');
const exec=require('node:util').promisify(execFile);
const {root,envFor,sha256}=require('../harness');
async function run(){
 const stage=process.argv[2]||'rc',corpus=process.argv[3]||'corpus1';
 assert(/^[a-zA-Z0-9_-][a-zA-Z0-9._-]{0,59}$/.test(stage)&&!stage.includes('..'));
 assert(/^[a-zA-Z0-9_-]+$/.test(corpus));
 const base=path.join(__dirname,'..','builds',stage,'source');
 const media=path.join(__dirname,corpus,'original');
 assert.equal((await fs.realpath(media)).toLowerCase(),media.toLowerCase());
 const manifest=JSON.parse(await fs.readFile(path.join(__dirname,corpus,'manifest.json'),'utf8'));
 for(const name of ['photo.jpg','font.woff2','doc.pdf']){
   assert((await fs.lstat(path.join(media,name))).isFile());
   assert.equal(sha256(await fs.readFile(path.join(media,name))),manifest.original[name].sha256);
 }
 const dir=path.join(__dirname,'binary-delete-'+randomUUID());
 const env=envFor(dir);
 for(const dir of [env.HOME,env.APPDATA,env.LOCALAPPDATA,env.TEMP,path.join(env.HOME,'.ssh')])await fs.mkdir(dir,{recursive:true});
 env.SFTP_TEST_BINARY_DIR=media;
 env.SFTP_TEST_SERVER=path.join(base,'dist/mcp-server.js');
 assert(await fs.stat(env.SFTP_TEST_SERVER));
 const result=path.join(dir,'result.json');
 const args=[path.join(root,'node_modules/jest/bin/jest.js'),'--runInBand','--detectOpenHandles',
    '--runTestsByPath','test/acceptance/mcpAgent.e2e.spec.js','--testNamePattern=backs up binary deletes byte-for-byte',
    '--json','--outputFile='+result];
 console.log(path.basename(dir));
 try{await exec(process.execPath,args,{env,cwd:root,windowsHide:true,timeout:370000,maxBuffer:1048576});}
 catch(e){await fs.writeFile(path.join(dir,'failure.log'),e.stderr||e.code+'');throw Error('integration_test_failed');}
 const output=JSON.parse(await fs.readFile(result,'utf8'));
 const files=Object.fromEntries(['photo.jpg','font.woff2','doc.pdf'].map(n=>[n,manifest.original[n]]));
 const report={stage,mcpServer:sha256(await fs.readFile(env.SFTP_TEST_SERVER)),files,success:output.success,numPassedTests:output.numPassedTests,
   tests:output.testResults.flatMap(row=>row.assertionResults).filter(n=>n.status==='passed').map(n=>({name:n.title,duration:n.duration}))};
 await fs.writeFile(path.join(dir,'report.json'),JSON.stringify(report,null,2)+'\n');
 assert(output.success&&output.numPassedTests===2);
 console.log(JSON.stringify(report));
}
run().catch(e=>{console.error(e.code||e.message.slice(0,44));process.exitCode=1;});
