'use strict';
const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {utils} = require('ssh2');

// A disposable fixture must be readable by the same client that runs the
// tests. Never persist an unusable pair or print a key in an error message.
function fixturePair(options) {
  for(let attempt=0;attempt<3;attempt++) {
    const pair=utils.generateKeyPairSync('ed25519',options);
    const key=utils.parseKey(pair.private,options?.passphrase);
    const published=utils.parseKey(pair.public);
    if(!(key instanceof Error)&&!(published instanceof Error)&&
      key.getPublicSSH().equals(published.getPublicSSH()))return pair;
  }
  throw new Error('Cannot prepare a readable disposable SSH key pair.');
}

function createFixtures(root) {
  const file = name => path.join(root,name);
  const write = (name,body) => fs.writeFileSync(file(name),body,{mode:0o600,flag:'wx'});
  const random = () => crypto.randomBytes(24).toString('hex');
  const keyDigest = key => crypto.createHash('sha256')
    .update(utils.parseKey(key.private).getPublicSSH()).digest('base64');
  const run = (...args) => execFileSync(process.env.OPENSSL_BIN || 'openssl',args,
    {cwd:root,windowsHide:true,stdio:'ignore'});

  // mkdir without recursive mode refuses existing directories, including links.
  fs.mkdirSync(root,{mode:0o700});
  if (process.platform === 'win32') {
    const sid = execFileSync('powershell.exe',['-NoProfile','-Command',
      '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
      {windowsHide:true,encoding:'utf8'}).trim();
    if (!/^S-1-[0-9-]+$/.test(sid)) throw new Error('Lab directory ACL unavailable');
    execFileSync('icacls.exe',[root,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F'],
      {windowsHide:true,stdio:'ignore'});
  }
  const data = {id:'synclab-'+random().slice(0,12), password:random(), passphrase:random(), sql:{}, ports:{}};
  for(const dir of ['ssh','db','init']) fs.mkdirSync(file(dir),{mode:0o700});
  for(const k of ['host','hop']){
    const pair=fixturePair();
    write('ssh/'+k,pair.private); data[k]=keyDigest(pair);
  }
  const client=fixturePair();
  const encrypted=fixturePair({cipher:'aes256-ctr',passphrase:data.passphrase});
  write('client',client.private);write('encrypted',encrypted.private);
  write('ssh/authorized_keys',client.public+'\n'+encrypted.public+'\n');
  write('ssh/passwd','lab:'+data.password+'\n');
  write('ssh/start.sh',fs.readFileSync(path.join(__dirname,'image','start.sh'),'utf8').replace(/\r/g,''));
  run('req','-x509','-newkey','rsa:2048','-sha256','-nodes','-days','4','-subj','/CN=Local Testing CA','-keyout','ca.key','-out','db/ca.pem');
  run('req','-new','-newkey','rsa:2048','-sha256','-nodes','-subj','/CN=mysql.test','-keyout','db/server.key','-out','server.csr');
  write('server.ext','basicConstraints=CA:FALSE\nsubjectAltName=DNS:mysql.test\nextendedKeyUsage=serverAuth\nkeyUsage=digitalSignature,keyEncipherment\n');
  run('x509','-req','-in','server.csr','-CA','db/ca.pem','-CAkey','ca.key','-CAcreateserial','-out','db/server.pem','-days','4','-sha256','-extfile','server.ext');
  write('ssh/ca.pem',fs.readFileSync(file('db/ca.pem')));
  write('db/root',random()+'\n');
  for(const u of ['writer','reader','mixed','callable','tester']) data.sql[u]=random();
  // Only the synthetic CLI user receives these server-side credentials.
  // The adapter and editor never read this file or receive that password.
  const cliPassword=random();
  write('ssh/cli.cnf',['[client]','host=mysql.test','user=cli_reader','password='+cliPassword,
    'ssl-ca=/home/lab/ca.pem','ssl-verify-server-cert=1',''].join('\n'));
  const accounts=Object.entries(data.sql).map(([name,password])=>"CREATE USER '"+name+"'@'%' IDENTIFIED BY '"+password+"';").join('\n');
  write('init/01.sql',[
    'CREATE DATABASE synclab CHARACTER SET utf8mb4;',
    'CREATE DATABASE disposable CHARACTER SET utf8mb4;',
    'USE synclab;',
    'CREATE TABLE cells (id INT PRIMARY KEY, score INT NOT NULL, label VARCHAR(50)) ENGINE=InnoDB;',
    "INSERT INTO cells VALUES (1,10,'alpha'),(2,20,'beta'),(3,30,'gamma');",
    'CREATE TABLE audit_log (id INT NOT NULL, at_time TIMESTAMP DEFAULT CURRENT_TIMESTAMP) ENGINE=InnoDB;',
    'CREATE TRIGGER cells_updated AFTER UPDATE ON cells FOR EACH ROW INSERT INTO audit_log (id) VALUES (NEW.id);',
    'CREATE VIEW cell_names AS SELECT id,label FROM cells;',
    'CREATE TABLE infile_probe (label VARCHAR(100)) ENGINE=InnoDB;',
    'DELIMITER //',
    "CREATE PROCEDURE pages() SQL SECURITY INVOKER BEGIN SELECT 1 AS first_num; SELECT 2 AS second_num,3 AS third_num; END//",
    "CREATE PROCEDURE mutate() SQL SECURITY DEFINER BEGIN UPDATE cells SET score=score+1 WHERE id=2; END//",
    'DELIMITER ;', accounts,
    "CREATE USER 'cli_reader'@'%' IDENTIFIED BY '"+cliPassword+"' REQUIRE SSL;",
    "GRANT SELECT ON synclab.* TO 'cli_reader'@'%';",
    "CREATE ROLE 'readrole','writerole';",
    "GRANT SELECT ON synclab.* TO 'readrole';",
    "GRANT UPDATE ON synclab.* TO 'writerole';",
    "GRANT 'readrole','writerole' TO 'mixed'@'%';",
    "SET DEFAULT ROLE 'readrole' TO 'mixed'@'%';",
    "GRANT SELECT ON synclab.* TO 'reader'@'%','callable'@'%';",
    "GRANT EXECUTE ON PROCEDURE synclab.mutate TO 'callable'@'%';",
    "GRANT SELECT,INSERT,UPDATE,DELETE,CREATE TEMPORARY TABLES,EXECUTE ON synclab.* TO 'writer'@'%','tester'@'%';",
    "GRANT ALL ON disposable.* TO 'writer'@'%','tester'@'%';"
  ].join('\n')+'\n');
  // Linux containers run mysqld as an unprivileged user. Only these two
  // read-only bind mounts are exposed to that container. Their parent on the
  // host remains private and is never mounted into a container.
  if (process.platform !== 'win32') {
    for (const dir of ['db','init']) {
      fs.chmodSync(file(dir),0o755);
      for (const name of fs.readdirSync(file(dir))) fs.chmodSync(file(dir+'/'+name),0o644);
    }
  }
  write('lab.json',JSON.stringify(data));
  return data;
}

module.exports = {createFixtures};
