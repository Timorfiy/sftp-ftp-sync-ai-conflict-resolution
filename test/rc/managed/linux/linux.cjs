'use strict';
// Executed inside the disposable Linux container only.
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const {spawnSync,execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const {createRequire}=require('node:module');
const assert=require('node:assert/strict');
const input=__dirname, home='/home/node', root=path.join(home,'source'), out=path.join(home,'proof');
const dist=path.join(home,'candidate','extension');
const file=path.join(input,'candidate.vsix');
const meta=JSON.parse(fs.readFileSync(path.join(input,'meta.json')));
const report={...meta,started:new Date().toISOString(),steps:[],result:'FAIL'};
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
const save=()=>fs.writeFileSync(path.join(out,'run.json'),JSON.stringify(report,null,2)+'\n');
const extract=(archive,dir)=>{
    fs.mkdirSync(dir,{recursive:true});
    execFileSync('tar',['xf',path.join(input,archive),'-C',dir,'--no-same-owner'],{stdio:'pipe'});
};
const scrub=text=>text
  .replace(/\x1b\[[0-9;]*m/g,'')
  .replace(/(password|passphrase|token|key|secret)(["']?\s*[:=]\s*["']?)[^\s"',}]+/gi,'$1$2[removed]')
  .replace(/[a-f0-9]{48,}/gi,'[digest]')
  .replace(/[a-z0-9+/]{64,}={0,2}/gi,'[long value]');
function step(id,argv,{jest=false,env={},timeout=900000}={}) {
    const output=path.join(home, id+'.json');
    const args=jest ? [...argv,'--json','--outputFile='+output] : argv;
    const start=Date.now();
    console.log(new Date().toISOString(),id,'start');
    const res=spawnSync(args[0],args.slice(1),{cwd:root,env:{...process.env,...env},
      encoding:'utf8',timeout,maxBuffer:40*1024*1024});
    const log=scrub((res.stdout||'')+'\n'+(res.stderr||''));
    const result={id,argv:args,elapsed:Date.now()-start,exit:res.status,signal:res.signal};
    if(env.SFTP_TEST_SERVER)result.server='original VSIX/dist/mcp-server.js';
    const lines=log.split(/\r?\n/);
    if(jest&&fs.existsSync(output)) {
        const j=JSON.parse(fs.readFileSync(output,'utf8'));
        const suites=j.testResults.map(s=>({file:path.relative(root,s.name),status:s.status,
            passed:s.assertionResults.filter(t=>t.status==='passed').length,
            skipped:s.assertionResults.filter(t=>t.status==='pending').length,
            failed:s.assertionResults.filter(t=>t.status==='failed').length}));
        result.jest={suites:j.numTotalTestSuites,passedSuites:j.numPassedTestSuites,skippedSuites:j.numPendingTestSuites,
          failedSuites:j.numFailedTestSuites,tests:j.numTotalTests,passed:j.numPassedTests,skipped:j.numPendingTests,failed:j.numFailedTests};
        fs.writeFileSync(path.join(out,id+'.json'),JSON.stringify(suites,null,2)+'\n');
        result.failedFiles=suites.filter(s=>s.status==='failed').map(s=>s.file);
        result.notRun=suites.filter(s=>s.passed===0&&s.skipped>0).map(s=>s.file);
        if(['tests','vsix-ipc'].includes(id)) {
            const file=path.join(out,'highlights.json');
            const selected=fs.existsSync(file)?JSON.parse(fs.readFileSync(file)):{};
            selected[id]=j.testResults.flatMap(s=>s.assertionResults
              .filter(t=>/sftp backs up binary deletes|T23 (?:progress cancellation|cancellation before)|resolves displayed Command Palette labels|T15: a descriptor alone|T12\/T15: revoking the external/.test(t.title))
              .map(t=>({title:t.title,status:t.status,ms:t.duration})));
            fs.writeFileSync(file,JSON.stringify(selected,null,2)+'\n');
        }
    }
    if(res.status!==0) {
        result.failure=scrub(res.error?.message||'').slice(0,320);
        result.context=lines.filter(line=>/error|fail|expected|received|not found|npm warn|missing|ENOENT|fatal|^\s*●|^[A-Z_]{5,}/i.test(line))
           .slice(-25).map(line=>line.slice(0,300));
        if(!result.context.length)result.context=lines.slice(-12).map(l=>l.slice(0,220));
    }
    result.notes=lines.filter(line=>/^(?:Test Suites:|Tests:|Time:|.*\bproblems? \(\d+ errors?|.*\bpackages in |.*\bpackages,? and audited |.*\bPackaged:|.*\bcompiled .* in \d+ ms)/i.test(line)).slice(-8);
    report.steps.push(result);
    save();
    console.log(new Date().toISOString(),id,'exit',res.status,'ms',result.elapsed,JSON.stringify(result.jest||{}));
    return res.status===0;
}

async function main() {
    assert.equal(process.platform,'linux');
    assert.equal(process.getuid(),1000);
    assert.equal(process.cwd(),home);
    assert(!process.env.SSH_AUTH_SOCK&&!process.env.SSH_AGENT_PID&&!process.env.SFTP_SYNC_TEST_LAB);
    assert(!fs.existsSync('/var/run/docker.sock'));
    const network=os.networkInterfaces();
    assert(Object.keys(network).length===1 && network.lo && network.lo.every(n=>n.internal));
    fs.mkdirSync(out,{mode:0o700});
    const caseDir=path.join(home,'case');
    fs.mkdirSync(caseDir,{mode:0o700});
    fs.writeFileSync(path.join(caseDir,'Same'),'A',{flag:'wx'});
    fs.writeFileSync(path.join(caseDir,'same'),'B',{flag:'wx'});
    assert.equal(fs.readFileSync(path.join(caseDir,'Same'),'utf8'),'A');
    report.system={os:fs.readFileSync('/etc/os-release','utf8').match(/^PRETTY_NAME="(.+)"/m)[1],
        kernel:os.release(),arch:os.arch(),node:process.version,npm:execFileSync('npm',['--version'],{encoding:'utf8'}).trim(),
        uid:process.getuid(),gid:process.getgid(),interfaces:Object.keys(network),dockerSocket:false,
        sshAgent:false,caseSensitive:true,fsType:'0x'+fs.statfsSync(home).type.toString(16)};
    save();
    extract('source.tar',root);
    assert(!fs.existsSync(path.join(root,'node_modules')));
    const expected=JSON.parse(fs.readFileSync(path.join(input,'paths.json')));
    for (const [file,sha] of Object.entries(expected))assert.equal(hash(fs.readFileSync(path.join(root,file))),sha,file);
    assert.equal(hash(fs.readFileSync(file)),meta.vsix);
    extract('cache.tar',path.join(home,'cache','_cacache','content-v2'));
    if(!step('ci',['npm','ci','--offline','--no-fund','--no-audit']))throw Error('offline install failed');
    const req=createRequire(path.join(root,'package.json'));
    const {readArchive,verifyInstalled}=req('./test/rc/artifacts');
    const candidate=await readArchive(file);
    for(const [name,bytes] of candidate) {
        if(!name.startsWith('extension/'))continue;
        const target=path.resolve(home,'candidate',name);
        assert(target.startsWith(dist+'/'));
        fs.mkdirSync(path.dirname(target),{recursive:true});
        fs.writeFileSync(target,bytes,{flag:'wx'});
    }
    const checked=await verifyInstalled({entries:candidate},dist);
    const server=path.join(dist,'dist','mcp-server.js');
    report.archive={entries:candidate.size,checked:checked.length,serverSHA256:hash(fs.readFileSync(server)),
      launcherSHA256:hash(fs.readFileSync(path.join(dist,'resources/mcp/launch.cjs')))};
    const required=['extension/LICENSE.txt','extension/dist/extension.js.LICENSE.txt','extension/dist/NOTICES.txt'];
    report.archive.notices={};
    for(const name of required) {
        const value=candidate.get(name);
        assert(value?.length>0,'Missing '+name);
        report.archive.notices[name]={bytes:value.length,sha256:hash(value)};
    }
    assert(candidate.get('extension/LICENSE.txt').equals(fs.readFileSync(path.join(root,'LICENSE'))));
    assert(candidate.get('extension/dist/NOTICES.txt').equals(Buffer.from(req('./scripts/runtime-notices').notices())));
    report.archive.noticesFromLockMatched=true;
    step('candidate-inspect',['npm','run','package:inspect','--','--source-sha',meta.base,'--file',file]);
    step('lint',['npm','run','lint']);
    step('tsc',['node','node_modules/typescript/bin/tsc','--noEmit']);
    step('tests',['npm','test','--','--runInBand'],{jest:true});
    for(const protocol of ['ftp','sftp'])step(protocol,['npm','run','test:acceptance:'+protocol,'--'],{jest:true});
    step('vsix-ipc',['node','node_modules/jest/bin/jest.js','--runInBand','--detectOpenHandles','--runTestsByPath',
      'test/mcpStdio.spec.js','test/mcpExternalRouting.spec.js','test/acceptance/mcpAgent.e2e.spec.js'],
      {jest:true,env:{SFTP_TEST_SERVER:server}});
    step('vsix-sockets',['node',path.join(input,'sockets.cjs')]);
    if(fs.existsSync(path.join(out,'socket.json'))) report.socket=JSON.parse(fs.readFileSync(path.join(out,'socket.json')));
    step('build',['npm','run','compile']);
    if(step('package',['npm','run','package','--','--source-sha',meta.base])) {
        const output=path.join(root,'sftp-sync-ai-1.0.0.vsix');
        step('package-inspect',['npm','run','package:inspect','--','--source-sha',meta.base]);
        const built=await readArchive(output);
        const differences=[...new Set([...candidate.keys(),...built.keys()])].filter(name=>!built.has(name)||!candidate.has(name)||!built.get(name).equals(candidate.get(name)));
        report.comparison={candidateEntries:candidate.size,linuxEntries:built.size,differences,rebuiltSHA256:hash(fs.readFileSync(output))};
        assert(required.every(name=>built.get(name)?.equals(candidate.get(name))),'A required license or notice differs in the Linux rebuild');
        report.comparison.identicalNotices=required;
        assert(differences.every(name=>['extension/dist/extension.js','extension/dist/mcp-server.js'].includes(name)),
            'Packaged files other than generated JavaScript differ');
        assert.equal(candidate.size,built.size);
    }
    const changed=Object.entries(expected).filter(([f,h])=>!fs.existsSync(path.join(root,f))||hash(fs.readFileSync(path.join(root,f)))!==h).map(([f])=>f);
    report.sourceChanges=changed;
    report.verifiedCandidateAfter=hash(fs.readFileSync(file))===meta.vsix;
    const tested=['tests','ftp','sftp','vsix-ipc'].every(id=>report.steps.some(s=>s.id===id&&s.jest?.passed>0));
    report.result=report.verifiedCandidateAfter&&!changed.length&&tested&&report.socket?.socketRemoved&&
        report.comparison&&report.steps.every(s=>s.exit===0)?'PASS':'FAIL';
}
main().catch(e=>{
    report.failure=scrub(e.message).slice(0,350);
    console.error('Linux test error',report.failure);
}).finally(()=>{
    report.finished=new Date().toISOString();
    if(fs.existsSync(out))save();
    if(report.result!=='PASS')process.exitCode=1;
});
