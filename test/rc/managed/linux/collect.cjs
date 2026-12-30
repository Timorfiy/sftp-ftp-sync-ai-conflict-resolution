'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const root=fs.realpathSync(process.argv[2]);
const run=path.basename(root);
assert(/^sftp-linux-[a-z0-9-]+-[0-9a-f]{8}$/.test(run));
const read=file=>JSON.parse(fs.readFileSync(path.join(root,file),'utf8'));
const info=read('run.json'), env=read('container.json'), suites=read('tests.json');
const hash=file=>createHash('sha256').update(fs.readFileSync(path.join(root,file))).digest('hex');
assert.equal(info.run,run);
assert.equal(env.sha,info.vsix);
assert(env.closed&&!env.running&&!env.oom);
assert(env.isolation.network==='none'&&env.isolation.portBindings===0&&env.isolation.mounts===0);
const left=execFileSync('docker',['--context','desktop-linux','ps','--all','--quiet','--filter','label=local.sftp-sync.linuxqa='+run],{encoding:'utf8',windowsHide:true});
assert.equal(left.trim(),'');
const groups={unit:/^src\//,acceptance:/^test\/acceptance\//,other:/^test\/(?!acceptance\/)/};
const coverage={};
for(const [group,pattern] of Object.entries(groups)) {
    const subset=suites.filter(s=>pattern.test(s.file));
    coverage[group]=Object.fromEntries(['passed','failed','skipped'].map(field=>[field,subset.reduce((n,s)=>n+s[field],0)]));
}
const focus=suites.filter(s=>/managedFiles\.spec|localPaths\.spec|localPermissions\.spec|mcpAgent\.e2e|mcpStdio\.spec|mcpExternalRouting\.spec|remoteText\.cache|sshTunnels\.spec/.test(s.file));
const hashes=Object.fromEntries(fs.readdirSync(root).filter(f=>f.endsWith('.json')&&f!=='summary.json').sort().map(f=>[f,hash(f)]));
const summary={run,stage:info.stage,result:info.result,vsix:info.vsix,tree:info.tree,system:info.system,
    mounts:env.isolation.mounts,network:env.isolation.network,remaining:0,productionCredentials:false,
    coverage,focus,steps:info.steps.map(({id,exit,elapsed,jest})=>({id,exit,elapsed,jest})),
    filesVerified:info.archive.checked,archive:info.archive,comparison:info.comparison,ipc:info.socket,
    notCovered:['Installed Linux editors','Linux editor SecretStorage','Live OpenSSH and MySQL','macOS'],
    hashes};
fs.writeFileSync(path.join(root,'summary.json'),JSON.stringify(summary,null,2)+'\n');
console.log(run+' '+summary.result,coverage);
if(info.result!=='PASS')process.exitCode=1;
