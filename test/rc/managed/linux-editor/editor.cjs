'use strict';
const fs=require('node:fs');
const path=require('node:path');
const os=require('node:os');
const crypto=require('node:crypto');
const assert=require('node:assert/strict');
const {spawn,execFileSync}=require('node:child_process');
const {connect,waitFor,sleep}=require('./cdp.js');
const pin=require('./pin.json');
const packages=require('./packages.json');
const home='/home/node',root=home+'/lab',runtime=home+'/runtime',usr=runtime+'/usr',lib='lib/x86_64-linux-gnu';
const app=home+'/VSCode-linux-x64',exe=app+'/code',extensions=root+'/extensions',data=root+'/data';
const sha=b=>crypto.createHash('sha256').update(b).digest('hex');
const write=(file,data)=>fs.writeFileSync(file,JSON.stringify(data,null,2)+'\n');
const report={sha:pin.sha,started:new Date().toISOString(),os:os.release(),arch:os.arch(),uid:process.getuid(),result:'FAIL'};
const children=[];
let phase='isolation';
assert.equal(process.cwd(),home);
fs.mkdirSync('proof');
function run(bin,args,env=process.env,opts={}) {
  return execFileSync(bin,args,{encoding:'utf8',env,stdio:'pipe',timeout:45000,...opts}).trim();
}
function service(bin,args,env,stdin) {
  const child=spawn(bin,args,{env,stdio:['pipe','pipe','pipe']});
  children.push(child);
  let diagnostics='';
  child.on('error',e=>{diagnostics='launch failed '+e.code;});
  child.stdout.resume();
  child.stderr.on('data',data=>{diagnostics=(diagnostics+data).slice(-6000);});
  child.stdin.on('error',()=>{});
  child.stdin.end(stdin);
  child.diag=()=>diagnostics;
  return child;
}
function running(child) {
  if(child.exitCode!==null||child.signalCode)throw Error('Process stopped: '+child.diag().slice(-800));
}
function cli(args,env) {
  return run(exe,[app+'/resources/app/out/cli.js','--user-data-dir',data,'--extensions-dir',extensions,...args],
    {...env,ELECTRON_RUN_AS_NODE:'1'});
}
async function desktop() {
  assert.equal(report.uid,1000);
  assert.deepEqual(Object.keys(os.networkInterfaces()),['lo']);
  assert(!process.env.SSH_AUTH_SOCK&&!fs.existsSync('/var/run/docker.sock'));
  assert.equal(sha(fs.readFileSync('/tmp/code.tar.gz')),pin.codeSHA);
  assert.equal(sha(fs.readFileSync('/tmp/candidate.vsix')),pin.sha);
  phase='packages';
  fs.mkdirSync(runtime);
  for(const entry of packages.packages) {
    const file='/tmp/packages/'+entry.sha256+'.deb';
    assert.equal(sha(fs.readFileSync(file)),entry.sha256);
    run('dpkg-deb',['-x',file,runtime]);
  }
  report.dependencies=packages.packages.length;
  run('tar',['-xzf','/tmp/code.tar.gz','--no-same-owner']);
  const product=JSON.parse(fs.readFileSync(app+'/resources/app/product.json'));
  assert.equal(product.version,'1.104.0');
  report.version=product.version;
  report.commit=product.commit;
  for(const dir of [root,extensions,data+'/User',root+'/workspace',root+'/cache',root+'/config',root+'/share',
    root+'/tmp',root+'/keyring',root+'/run',root+'/fonts',home+'/.ssh']) fs.mkdirSync(dir,{recursive:true,mode:0o700});
  const env={HOME:home,USER:'node',LOGNAME:'node',LANG:'C.UTF-8',TZ:'UTC',PATH:usr+'/bin:/usr/bin:/bin',
    LD_LIBRARY_PATH:[usr+'/'+lib, runtime+'/'+lib, usr+'/'+lib+'/pulseaudio',usr+'/lib'].join(':'),
    XDG_RUNTIME_DIR:root+'/run',XDG_CACHE_HOME:root+'/cache',XDG_CONFIG_HOME:root+'/config',XDG_DATA_HOME:root+'/share',
    XDG_DATA_DIRS:usr+'/share',XDG_CURRENT_DESKTOP:'GNOME',XDG_SESSION_TYPE:'x11',
    GSETTINGS_SCHEMA_DIR:usr+'/share/glib-2.0/schemas',GSETTINGS_BACKEND:'memory',
    XKB_CONFIG_ROOT:usr+'/share/X11/xkb',FONTCONFIG_FILE:root+'/fonts.conf',
    DISPLAY:':88',XAUTHORITY:root+'/xauthority',TMPDIR:root+'/tmp',SFTP_DESKTOP_RUN:root,
    DBUS_SESSION_BUS_ADDRESS:'unix:path='+root+'/run/bus',GNOME_KEYRING_CONTROL:root+'/keyring'};
  fs.writeFileSync(env.FONTCONFIG_FILE,'<fontconfig><dir>'+usr+'/share/fonts</dir><cachedir>'+root+'/fonts</cachedir></fontconfig>');
  write(data+'/User/settings.json',{
    'update.mode':'none','extensions.autoUpdate':false,'extensions.autoCheckUpdates':false,
    'telemetry.telemetryLevel':'off','workbench.startupEditor':'none','workbench.enableExperiments':false,
    'security.workspace.trust.enabled':true,'security.workspace.trust.startupPrompt':'always','window.restoreWindows':'none',
    'git.enabled':false,'git.autoRepositoryDetection':false,'task.allowAutomaticTasks':'off','sftp.externalMcp.enable':true,
    'extensions.ignoreRecommendations':true,'chat.mcp.discovery.enabled':false,'window.title':'Disposable Linux acceptance'
  });
  phase='cli';
  const version=cli(['--version'],env).split('\n');
  assert.equal(version[0],report.version);
  report.cli=version;
  for(const extension of ['candidate','probe']) cli(['--install-extension','/tmp/'+extension+'.vsix','--force'],env);
  const installed=cli(['--list-extensions','--show-versions'],env);
  assert(installed.toLowerCase().includes('timorfiy.sftp-sync-ai@1.0.0'));
  report.installed=true;
  phase='installed files';
  const dir=fs.readdirSync(extensions).find(n=>/^timorfiy\.sftp-sync-ai-1\.0\.0$/i.test(n));
  assert(dir);
  for(const [name,digest] of Object.entries(pin.entries)) {
    const bytes=fs.readFileSync(path.join(extensions,dir,name));
    if(name==='package.json') {
      const m=JSON.parse(bytes);delete m.__metadata;assert.deepEqual(m,pin.manifest);
    }else assert.equal(sha(bytes),digest,name);
  }
  report.installedFiles=Object.keys(pin.entries).length;
  report.commandContributions=pin.manifest.contributes.commands.length;
  report.providerContribution=pin.manifest.contributes.mcpServerDefinitionProviders.map(provider=>provider.id);
  phase='installed stdio';
  const checkStdio=require('./stdio.cjs');
  report.stdio={clientSDK:pin.sdk,
    node:await checkStdio(process.execPath,path.join(extensions,dir),root,env),
    editorExecutable:await checkStdio(exe,path.join(extensions,dir),root,env)};
  phase='Xvfb';
  fs.mkdirSync('/tmp/.X11-unix',{recursive:true,mode:0o700});
  assert(fs.readFileSync('/usr/bin/xkbcomp').equals(fs.readFileSync(usr+'/bin/xkbcomp')));
  if(fs.existsSync(usr+'/bin/glib-compile-schemas'))run('glib-compile-schemas',[env.GSETTINGS_SCHEMA_DIR],env);
  function field(bytes) {
    const b=Buffer.from(bytes),len=Buffer.alloc(2);
    len.writeUInt16BE(b.length);
    return Buffer.concat([len,b]);
  }
  fs.writeFileSync(env.XAUTHORITY,Buffer.concat([Buffer.from([1,0]),field(os.hostname()),field('88'),
    field('MIT-MAGIC-COOKIE-1'),field(crypto.randomBytes(16))]),{mode:0o600});
  const x=service('Xvfb',[':88','-nolisten','tcp','-auth',env.XAUTHORITY,'-xkbdir',env.XKB_CONFIG_ROOT,
    '-screen','0','1280x800x24','-noreset'],env);
  await sleep(900);running(x);
  assert(fs.existsSync('/tmp/.X11-unix/X88'));
  report.xvfb=true;
  phase='dbus';
  const dbus=service('dbus-daemon',['--nofork','--config-file='+usr+'/share/dbus-1/session.conf',
    '--address='+env.DBUS_SESSION_BUS_ADDRESS],env);
  await sleep(500);running(dbus);
  assert(fs.existsSync(root+'/run/bus'));
  report.dbus=true;
  phase='keyring';
  const keyring=service('gnome-keyring-daemon',['--foreground','--components=secrets',
    '--control-directory='+env.GNOME_KEYRING_CONTROL,'--unlock'],env,crypto.randomBytes(28).toString('hex'));
  await sleep(600);running(keyring);
  const value=crypto.randomBytes(22).toString('hex');
  run('secret-tool',['store','--label=Disposable check','lab','desktop'],env,{input:value,timeout:6000});
  assert(run('secret-tool',['lookup','lab','desktop'],env,{timeout:6000})===value);
  run('secret-tool',['clear','lab','desktop'],env,{timeout:6000});
  report.osKeyringRoundTrip=true;
  const flags=['--user-data-dir',data,'--extensions-dir',extensions,'--remote-debugging-address=127.0.0.1',
    '--remote-debugging-port=9333','--disable-updates','--skip-welcome','--skip-release-notes','--disable-telemetry',
    '--password-store=gnome-libsecret','--mute-audio','--disable-gpu','--lang=en','--new-window',root+'/workspace'];
  for(const label of ['initial','restart']) {
    phase='desktop '+label;
    const editor=service(exe,flags,{...env,SFTP_DESKTOP_PHASE:label});
    const cdp=await waitFor(async()=>{
      running(editor);
      try{return await connect(9333);}catch{return false;}
    },'VS Code workbench',45000);
    try {
      phase='activation '+label;
      const info=await waitFor(async()=>{
        running(editor);
        await cdp.click('Yes, I trust the authors').catch(()=>false);
        const status=root+'/'+label+'.json';
        if(!fs.existsSync(status))return false;
        const current=JSON.parse(fs.readFileSync(status));
        report[label]=current;
        if(current.error)throw Error('QA probe: '+current.error);
        return current.complete&&current;
      },'trusted probe',45000);
      assert(info.active&&info.trustEnabled&&info.workspace&&info.isolated&&info.uid===1000);
      assert(info.registered===info.advertised&&info.advertised===pin.manifest.contributes.commands.length);
      if(label==='initial')assert(info.secretRoundTrip&&info.mcpTools===36);
      if(label==='restart')assert(info.secretRecoveredAndRemoved);
      await cdp.command('File: Exit');
    } finally {cdp.close();}
    await waitFor(()=>editor.exitCode!==null||editor.signalCode,'VS Code exit',18000);
  }
  report.result='PASS';
}
desktop().catch(e=>{
  report.phase=phase;
  const text=(e.message+' '+(e.stderr||'')).replace(/\x1b\[[\d;]*m/g,'').replace(/[a-f0-9]{32,}/ig,'[digest]');
  if(phase.startsWith('desktop ')&&/SUID sandbox helper|No usable sandbox/.test(text)) {
    report.result='BLOCKED';
    report.limit='Electron could not start a sandbox in this non-root container. The GUI, live provider and VS Code SecretStorage are unverified.';
    report.error='electron_sandbox_unavailable';
    console.log(report.limit);
    process.exitCode=2;
    return;
  }
  report.error=text.slice(-1000);
  console.log(phase+': '+report.error.slice(-400));
  process.exitCode=1;
}).finally(()=>{
  report.ended=new Date().toISOString();
  write('proof/editor.json',report);
  for(const child of children.reverse())if(child.exitCode===null&&!child.signalCode)child.kill();
});
