'use strict';
// Credentials never enter the test command line or editor environment.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {randomUUID} = require('node:crypto');

const ports = {
  full: 2222, hop: 2223, single: 2224, noForward: 2225, noSftp: 2226,
  sftpOnly: 2227, execOnly: 2228, shellOnly: 2229, differentRoot: 2230, noCli: 2231,
};

function loadLab(directory = process.env.SFTP_SYNC_TEST_LAB) {
  assert(directory, 'Create a synthetic managed SSH lab first.');
  const root = path.resolve(directory);
  const file = name => path.join(root, name);
  const read = name => fs.readFileSync(file(name), 'utf8');
  const data = JSON.parse(read('lab.json'));
  assert.match(data.id, /^synclab-[a-f0-9]{12}$/);
  function ssh(name = 'full') {
    assert(Object.hasOwn(ports, name));
    const port = data.ports[name];
    assert(Number.isInteger(port) && port > 1024 && port <= 65535);
    return {host:'127.0.0.1', port, username:'lab', password:data.password, connectTimeout:5000};
  }
  function db(user = 'reader') {
    assert(Object.hasOwn(data.sql, user));
    return {
      host:'mysql.test', port:3306, user, password:data.sql[user], database:'synclab',
      ssl:{ca:read('ssh/ca.pem'), rejectUnauthorized:true, verifyIdentity:true},
    };
  }
  const verifyHostKey = async (hex, host, port) => host === '127.0.0.1' &&
    Buffer.from(hex, 'hex').toString('base64') === (port === data.ports.hop ? data.hop : data.host);
  const requestSecret = async () => { throw new Error('Unexpected credential request.'); };
  return {
    id:data.id, ssh, db, file, read, ports, auth:{verifyHostKey, requestSecret},
    passphrase:data.passphrase, cwd:'/home/lab/bench/public',
  };
}

/** Change only the disposable OS fixture. The extension still runs as lab. */
async function withProgramChange(lab, action) {
  const engine = process.platform === 'win32' ? ['--host','npipe:////./pipe/dockerDesktopLinuxEngine'] : ['--context','default'];
  const docker = (...args) => execFileSync('docker',[...engine,...args],{
    windowsHide:true,encoding:'utf8',stdio:['ignore','pipe','pipe'],timeout:10000,
  }).trim();
  assert(/^synclab-[a-f0-9]{12}$/.test(lab.id));
  if (process.platform !== 'win32') assert(/^unix:\/\//.test(docker('context','inspect','default','--format','{{.Endpoints.docker.Host}}')));
  const node = lab.id + '-ssh';
  assert.equal(docker('inspect','--format','{{index .Config.Labels "synclab"}}',node),lab.id);
  const exec = (...args) => docker('exec',node,...args);
  const name = 'verify-' + randomUUID();
  const program = '/opt/' + name;
  const marker = '/tmp/' + name;
  exec('ln','-s','/usr/bin/true',program);
  let markerAbsent = false;
  try {
    const swap = () => exec('ln','-sTf','/usr/bin/touch',program);
    await action({program,marker,swap});
    exec('test','!','-e',marker);
    markerAbsent = true;
  } finally {
    exec('unlink',program);
    // The marker is created only if the changed program was run incorrectly.
    if (!markerAbsent) try {exec('unlink',marker);} catch { /* Expected to be absent. */ }
  }
}

module.exports = {loadLab, ports,withProgramChange};
