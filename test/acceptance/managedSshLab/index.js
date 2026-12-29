'use strict';
// Credentials never enter the test command line or editor environment.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');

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

module.exports = {loadLab, ports};
