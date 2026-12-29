// Optional, explicitly requested local test. Reuses the two local images and
// synthetic host identity of managedSshLab but never changes its containers.
const {execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const {loadLab} = require('./managedSshLab');
jest.mock('vscode', () => require('../fixtures/liveConflict').editor());
const {SFTPFileSystem} = require('../../src/core/fs');
const upath = require('../../src/core/upath').default;
const {digest} = require('../../src/access/storage');
const {Journal, Trace, withTrace} = require('../../src/access/trace');
const {initBackupCatalog, listManagedBackups} = require('../../src/core/backup');
const {remoteFiles} = require('../../src/remote/files');
const run = process.env.SFTP_SYNC_TEST_LAB && process.env.SFTP_SYNC_PUBLIC_ONLY === '1' ? test : test.skip;

function docker(...args) {
  const local = process.platform === 'win32' ? 'npipe:////./pipe/dockerDesktopLinuxEngine' : 'unix:///var/run/docker.sock';
  try {
    return execFileSync('docker', ['--host',local,...args], {
      windowsHide:true, encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:60000,
    }).trim();
  } catch { throw new Error('Isolated public-only OpenSSH fixture step failed: ' + args[0]); }
}

function start(lab, id) {
  const image = suffix => {
    const item = JSON.parse(docker('inspect','--type','container','--format','{{json .}}',lab.id+'-'+suffix));
    if (item.Config.Labels.synclab !== lab.id || !/^sha256:[a-f0-9]{64}$/.test(item.Image)) {
      throw new Error('Unexpected base lab identity.');
    }
    return item.Image;
  };
  const labels = ['--label','filejail='+id];
  const ssh=image('ssh'), relay=image('relay');
  docker('network','create','--internal',...labels,id);
  docker('network','create',...labels,id+'-front');
  const args=['--network',id,...labels,'--restart','no','--detach','--pids-limit','64','--memory=128m','--log-driver','none'];
  const command=[
    'set -eu',
    'chpasswd < /root/fixtures/passwd',
    'install -m 0600 /root/fixtures/host /run/host',
    'install -o lab -g lab -m 0755 -d /srv/web/public',
    "cat >/run/isolated-config <<'CONFIG'",
    'Port 2244','AddressFamily inet','HostKey /run/host','PidFile /run/sshd-isolated.pid',
    'PermitRootLogin no','AllowUsers lab','PasswordAuthentication yes','KbdInteractiveAuthentication no',
    'PermitTTY no','DisableForwarding yes','UsePAM no','PrintMotd no','LogLevel ERROR',
    'Subsystem sftp internal-sftp','ChrootDirectory /srv/web','ForceCommand internal-sftp -d /public',
    'CONFIG',
    '/usr/sbin/sshd -t -f /run/isolated-config',
    'exec /usr/sbin/sshd -D -e -f /run/isolated-config',
  ].join('\n');
  docker('run','--name',id+'-ssh',...args,'--tmpfs','/srv/web:rw,mode=755,uid=0,gid=0,size=32m',
    '--mount','type=bind,source='+lab.file('ssh')+',target=/root/fixtures,readonly',ssh,'bash','-c',command);
  docker('run','--name',id+'-relay',...args,'--network',id+'-front','--read-only','--cap-drop=ALL',
    '--security-opt','no-new-privileges','-p','127.0.0.1::2244',relay,'socat',
    'TCP4-LISTEN:2244,fork,reuseaddr,nodelay','TCP4:'+id+'-ssh:2244,nodelay');
  const ports=JSON.parse(docker('inspect','--format','{{json .NetworkSettings.Ports}}',id+'-relay'))['2244/tcp'];
  expect(ports).toHaveLength(1);
  expect(ports[0].HostIp).toBe('127.0.0.1');
  return Number(ports[0].HostPort);
}
function stop(id) {
  if (!/^filejail-[a-f0-9-]{36}$/.test(id)) throw new Error('Not the expected disposable fixture.');
  const filter = ['--filter','label=filejail='+id,'--format','{{.Names}}'];
  const active = docker('ps','-a',...filter).split(/\r?\n/);
  for (const name of [id+'-relay',id+'-ssh']) if (active.includes(name)) docker('rm','--force','--volumes',name);
  const networks = docker('network','ls','--filter','label=filejail='+id,'--format','{{.Name}}').split(/\r?\n/);
  for (const name of [id+'-front',id]) if (networks.includes(name)) docker('network','rm',name);
  expect(docker('ps','-a',...filter)).toBe('');
}

run('T24 real OpenSSH chroot with only /public: explicit direct replacement and interrupted write', async()=>{
  const lab=loadLab(), connectionId=randomUUID();
  const id='filejail-'+connectionId;
  const root=await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()),'filejail-'));
  const signal=new AbortController();
  const targetId=digest(id);
  const storage=path.join(root,'private');
  initBackupCatalog(storage);
  let sftp;
  try {
    const port=start(lab,id);
    const settings={...lab.ssh(),port,protocol:'sftp',debug:()=>{}};
    const config={host:settings.host,port,protocol:'sftp',remotePath:'/public',
      targetId,remoteMode:true,assertCurrent:()=>{},backup:{enabled:true,location:'local',folder:'backups',onDelete:true,versions:2}};
    const project={connectionId,targetId,config,generation:1,filesConnected:true,isRemote:true,
      signal:signal.signal,service:{workspace:root,baseDir:root},policy:{directOverwrite:false},
      saved:{encoding:'utf-8',encodings:{}},openFiles:async()=>sftp};
    let logins=0;
    const manualLogin=async()=>{
      ++logins;
      const fs=new SFTPFileSystem(upath,{clientOption:settings});
      await fs.connect(settings,lab.auth);
      return fs;
    };
    sftp=await manualLogin();
    expect((await sftp.list('/')).map(entry=>entry.name)).toEqual(['public']);
    await expect(sftp.mkdir('/private')).rejects.toMatchObject({code:3});
    expect(await sftp.list('/public')).toEqual([]);
    const file='release.bin';
    const initial=await remoteFiles(project).write(file,Buffer.from('initial'),{mode:'create'});
    const replace={mode:'replace',expectedRevision:initial.revision};
    await expect(remoteFiles(project).write(file,Buffer.from('blocked'),replace))
      .rejects.toMatchObject({code:'safe_commit_unsupported'});
    expect(await sftp.readFile('/public/'+file)).toEqual(Buffer.from('initial'));
    project.policy.directOverwrite=true;
    const previous=await remoteFiles(project).write(file,Buffer.from('before break'),replace);
    expect(previous).toMatchObject({status:'updated',replacement:'direct',backupCreated:true});
    const journal=new Journal(storage,connectionId);
    const trace=new Trace(journal,{connectionId,targetId,profile:'DEV',environment:'DEV'},'User','uploadRemoteDocument',()=>{});
    let sent=0,stopped=false;
    const size=8*1024*1024;
    const operation=remoteFiles(project,{progress:n=>{
      sent+=n;
      if (!stopped && sent>=256*1024) {stopped=true;sftp.end();}
    }});
    await expect(withTrace(trace,()=>operation.write(file,Buffer.alloc(size,71),{mode:'replace',expectedRevision:previous.revision})))
      .rejects.toMatchObject({code:'outcome_unknown'});
    expect(stopped).toBe(true);
    expect(logins).toBe(1);
    // Inspect only after an explicit new session.
    sftp=await manualLogin();
    project.generation++;
    const partial=await sftp.readFile('/public/'+file);
    expect(partial.length).toBeLessThan(size);
    expect(partial.every(value=>value===71)).toBe(true);
    const copies=await listManagedBackups({config,remoteFs:sftp,localBasePath:root,remoteMode:true},'/public/'+file);
    const held=copies.find(copy=>copy.protected);
    expect(await fs.readFile(held.backupPath,'utf8')).toBe('before break');
    const recovered=new Journal(storage,connectionId);
    await recovered.load();
    expect(recovered.entries()[0]).toMatchObject({status:'unknown',items:[{backupId:held.id,state:'unknown'}]});
    expect((await sftp.list('/public')).map(item=>item.name)).toEqual([file]);
    console.log(JSON.stringify({loopback:true,onlyPublic:true,attemptedBytes:size,partialBytes:partial.length,
      rollbackVerified:true,logins,autoReconnect:0}));
    await sftp.unlink('/public/'+file);
  } finally {
    signal.abort();
    sftp?.end();
    try {stop(id);} finally {await fs.rm(root,{recursive:true,force:true});}
  }
}, 180000);
