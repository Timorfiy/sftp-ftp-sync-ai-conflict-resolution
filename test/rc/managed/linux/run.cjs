'use strict';
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {randomUUID,createHash}=require('node:crypto');
const {spawnSync}=require('node:child_process');
// Usage: node run.cjs BUILD_DIRECTORY EXPECTED_SHA256 SCRATCH_DIRECTORY
assert.equal(process.argv.length,5,'Supply a build directory, its VSIX SHA-256 and a scratch directory');
const build=fs.realpathSync(process.argv[2]);
const stage=path.basename(build), sha=process.argv[3].toLowerCase();
assert(/^[a-z0-9-]+$/.test(stage)&&/^[0-9a-f]{64}$/.test(sha));
const work=path.resolve(process.argv[4]);
const relative=path.relative(build,work);
assert(relative && (path.isAbsolute(relative)||relative==='..'||relative.startsWith('..'+path.sep)),
    'Scratch data must live outside the supplied build directory');
const run='sftp-linux-'+stage+'-'+randomUUID().slice(0,8);
const input=path.resolve(work,'stage',run);
const target=path.resolve(work,'proof',run);
fs.mkdirSync(path.dirname(target),{recursive:true});
const labelName='local.sftp-sync.linuxqa';
const label=labelName+'='+run;
const context='desktop-linux';
const image='node:22-bookworm-slim';
assert(!fs.existsSync(target));
function docker(args,{stdio='pipe',allowFailure=false,timeout=90000}={}) {
    const r=spawnSync('docker',['--context',context,...args],{cwd:__dirname,encoding:'utf8',stdio,timeout,windowsHide:true});
    if(!allowFailure&&r.status!==0)throw Error('docker '+args[0]+': '+(r.error?.message||r.stderr||r.status).toString().slice(-440));
    return stdio==='pipe'?r.stdout.trim():r.status;
}
const hash=file=>createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const read=file=>JSON.parse(fs.readFileSync(file,'utf8'));
{
    const prep=spawnSync(process.execPath,['prepare.cjs',build,sha,run,work],{cwd:__dirname,stdio:'inherit',windowsHide:true,timeout:600000});
    assert.equal(prep.status,0);
}
const meta=read(path.join(input,'meta.json'));
assert.equal(meta.run,run);assert.equal(meta.vsix,sha);assert.equal(meta.stage,stage);
assert.equal(hash(path.join(input,'candidate.vsix')),sha);
const scripts=['linux.cjs','sockets.cjs'];
for(const name of scripts)fs.copyFileSync(path.join(__dirname,name),path.join(input,name));
assert.deepEqual(fs.readdirSync(input).sort(),['cache.tar','candidate.vsix','meta.json','paths.json','source.tar',...scripts].sort());
const imageID=docker(['image','inspect',image,'--format','{{.Id}}']);
assert(/^sha256:[a-f0-9]{64}$/.test(imageID));
const state={run,stage,sha,image,imageID,context,host:process.platform,hostArch:process.arch,macOS:false,
  controllers:Object.fromEntries(['run.cjs','prepare.cjs','linux.cjs','sockets.cjs','collect.cjs'].map(n=>[n,hash(path.join(__dirname,n))])),
  inputHashes:Object.fromEntries(fs.readdirSync(input).map(n=>[n,hash(path.join(input,n))]))};
let owned;
function inspect() {
    const item=JSON.parse(docker(['inspect','--type=container',owned]))[0];
    assert(item.Id===owned && item.Name==='/'+run && item.Config.Labels[labelName]===run);
    return item;
}
console.log('Linux run',run,'with no mounts or external network');
try {
    owned=docker(['create','--pull=never','--name',run,'--label',label,'--hostname','isolated-linux','--init',
        '--network','none','--user','1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges:true',
        '--memory=3600m','--memory-swap=3600m','--cpus=2.5','--pids-limit=256','--workdir','/home/node',
        '-e','HOME=/home/node','-e','USER=node','-e','CI=true','-e','TZ=UTC','-e','LANG=C.UTF-8',
        '-e','npm_config_cache=/home/node/cache','-e','npm_config_userconfig=/home/node/.npmrc',
        '-e','npm_config_offline=true','-e','npm_config_fetch_retries=0','-e','npm_config_update_notifier=false',
        '-e','npm_config_audit=false','-e','npm_config_fund=false','-e','VSCE_STORE=file',
        imageID,'node','/tmp/input/linux.cjs']);
    assert(/^[a-f0-9]{64}$/.test(owned));
    const item=inspect();
    assert.equal(item.Mounts.length,0);
    assert.equal(item.HostConfig.NetworkMode,'none');
    assert.equal(Object.keys(item.HostConfig.PortBindings||{}).length,0);
    assert.equal(item.Config.User,'1000:1000');
    state.isolation={mounts:0,portBindings:0,network:item.HostConfig.NetworkMode,user:item.Config.User,
        capabilitiesDropped:item.HostConfig.CapDrop,security:item.HostConfig.SecurityOpt,cpus:item.HostConfig.NanoCpus/1e9,
        memoryBytes:item.HostConfig.Memory,pidsLimit:item.HostConfig.PidsLimit};
    docker(['cp',input,owned+':/tmp/input']);
    state.exit=docker(['start','--attach',owned],{stdio:'inherit',timeout:45*60*1000,allowFailure:true});
    const final=inspect();
    state.containerExit=final.State.ExitCode;
    state.oom=final.State.OOMKilled;
    state.finished=final.State.FinishedAt;
    state.running=final.State.Running;
    docker(['cp',owned+':/home/node/proof',target]);
    state.result=read(path.join(target,'run.json')).result;
    if(state.exit!==0||state.containerExit!==0||state.result!=='PASS')process.exitCode=1;
} finally {
    if(owned&&/^[a-f0-9]{64}$/.test(owned)){
        inspect();
        docker(['rm','--force',owned]);
        const remaining=docker(['ps','--all','--quiet','--filter','label='+label]);
        state.closed=remaining==='';
        fs.mkdirSync(target,{recursive:true});
        fs.writeFileSync(path.join(target,'container.json'),JSON.stringify(state,null,2)+'\n');
        console.log('Removed owned container, none remaining:',state.closed,'. Evidence:',target);
        assert(state.closed);
    }
}
if(fs.existsSync(path.join(target,'tests.json'))) {
    const summary=spawnSync(process.execPath,['collect.cjs',target],{cwd:__dirname,stdio:'inherit',windowsHide:true,timeout:60000});
    if(summary.status!==0)process.exitCode=1;
}
