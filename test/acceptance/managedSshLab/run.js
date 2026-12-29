'use strict';
// A separate local fixture. No configuration or credentials from the user profile.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {setTimeout: delay} = require('node:timers/promises');
const {ports,loadLab} = require('./index');
const {createFixtures} = require('./fixtures');
const context = process.platform === 'win32' ? 'desktop-linux' : 'default';
const mysqlImage = 'mysql:8.4@sha256:40cbe63f35f4ebcf8261d4bf3eceabce8a7d0043fef38b36315206a0c91a60ea';

function docker(...args) {
  return execFileSync('docker',['--context',context,...args], {
    windowsHide:true, encoding:'utf8', stdio:['ignore','pipe','pipe'], timeout:600000,
  }).trim();
}

function down(id) {
  assert.match(id,/^synclab-[0-9a-f]{12}$/);
  const filter = 'label=synclab='+id;
  const names = new Set(['relay','ssh','nocli','db'].map(name=>id+'-'+name));
  const namesByLabel = docker('ps','-a','--filter',filter,'--format','{{.Names}}').split(/\r?\n/);
  for (const name of namesByLabel) {
    if (names.has(name)) docker('rm','--force','--volumes',name);
  }
  for (const name of docker('network','ls','--filter',filter,'--format','{{.Name}}').split(/\r?\n/)) {
    if (name===id || name===id+'-front') docker('network','rm',name);
  }
  for (const tag of docker('images','--filter',filter,'--format','{{.Repository}}:{{.Tag}}').split(/\r?\n/)) {
    if (['ssh','nocli','relay'].some(name=>tag===id+':'+name)) docker('image','rm',tag);
  }
}

async function up(root,data) {
  const {id} = data;
  const label = 'synclab='+id;
  const bind = (from,to)=>['--mount','type=bind,source='+path.join(root,from)+',target='+to+',readonly'];
  const run = (suffix,...args)=>docker('run','--name',id+'-'+suffix,'--label',label,'--network',id,
    '--restart','no','--detach','--pids-limit','400','--log-driver','local','--log-opt','max-size=2m',
    '--log-opt','max-file=2',...args);
  for (const target of ['nocli','ssh','relay']) {
    docker('build','--label',label,'--target',target,'--tag',id+':'+target,path.join(__dirname,'image'));
  }
  docker('network','create','--internal','--label',label,id);
  docker('network','create','--label',label,id+'-front');
  for (const target of ['ssh','nocli']) {
    run(target,'--memory=768m','--tmpfs','/home/lab:rw,mode=700,uid=1000,gid=1000,size=512m',
      ...bind('ssh','/root/fixtures'),id+':'+target);
  }
  // Internal networks cannot publish loopback ports directly. Only this
  // unprivileged relay joins both networks. Its destinations are fixed.
  run('relay','--network',id+'-front','--memory=128m','--read-only','--cap-drop=ALL',
    '--security-opt','no-new-privileges',...Object.values(ports).flatMap(p=>['-p','127.0.0.1::'+p]),
    id+':relay','bash','-c',
    'for p in {2222..2230}; do socat TCP4-LISTEN:$p,fork,reuseaddr,nodelay TCP4:'+id+'-ssh:$p,nodelay & done; '+
    'socat TCP4-LISTEN:2231,fork,reuseaddr,nodelay TCP4:'+id+'-nocli:2222,nodelay & wait -n');
  const mapped = JSON.parse(docker('inspect','--format','{{json .NetworkSettings.Ports}}',id+'-relay'));
  for (const [name,port] of Object.entries(ports)) {
    const entries = mapped[port+'/tcp'];
    assert(entries?.length===1 && entries[0].HostIp==='127.0.0.1','Missing loopback binding');
    data.ports[name] = Number(entries[0].HostPort);
  }
  fs.writeFileSync(path.join(root,'lab.json'),JSON.stringify(data));
  run('db','--network-alias','mysql.test','--network-alias','wrong.test','--memory=1400m',
    '--tmpfs','/var/lib/mysql:rw,size=768m',...bind('db','/lab'),...bind('init','/docker-entrypoint-initdb.d'),
    '-e','MYSQL_ROOT_PASSWORD_FILE=/lab/root',mysqlImage,'--ssl-ca=/lab/ca.pem',
    '--ssl-key=/lab/server.key','--ssl-cert=/lab/server.pem','--local-infile=1','--max-allowed-packet=64M',
    '--performance-schema=ON','--mysqlx=0','--skip-name-resolve','--innodb-buffer-pool-size=96M');
  for (let attempt=0;attempt<80;attempt++) {
    await delay(1000);
    try {
      docker('exec',id+'-db','mysqladmin','ping','--host=127.0.0.1','--silent');
      console.log('Isolated SSH and MySQL lab ready. All published ports are on 127.0.0.1.');
      return;
    } catch { /* The entrypoint keeps networking off during initialization. */ }
  }
  throw new Error('MySQL startup timed out.');
}

async function main() {
  const dir = process.env.SFTP_SYNC_TEST_LAB;
  assert(dir && path.isAbsolute(dir) && !dir.includes(','),'Choose a new absolute SFTP_SYNC_TEST_LAB directory.');
  const root = path.resolve(dir);
  const relative = path.relative(path.resolve(__dirname,'../../..'),root);
  assert(path.isAbsolute(relative) || relative.startsWith('..'+path.sep) ||
    relative.startsWith('_debug'+path.sep),'Keep private lab files outside source control.');
  const host = docker('context','inspect',context,'--format','{{.Endpoints.docker.Host}}');
  assert(/^(?:unix|npipe):\/\//.test(host),'The lab requires a local Docker Engine.');
  if (process.argv[2] === 'down') {
    down(loadLab(root).id);
    console.log('Stopped this lab. Dispose of its private fixture directory after collecting results.');
    return;
  }
  assert.equal(process.argv[2],'up','Choose up or down.');
  const data = createFixtures(root);
  try { await up(root,data); }
  catch (error) { down(data.id); throw error; }
}

main().catch(error=>{
  // Do not surface the Docker entrypoint's raw diagnostics or generated input.
  console.error(error instanceof assert.AssertionError ? error.message :
    'Lab setup failed (' + (error.code || error.status || error.name) + '). Check local Docker and OpenSSL.');
  process.exitCode = 1;
});
