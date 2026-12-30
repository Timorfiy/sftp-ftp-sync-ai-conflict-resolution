'use strict';
// Resolve a minimal X11 desktop using only authenticated, local Debian indexes.
const fs=require('node:fs');
const {execFileSync}=require('node:child_process');
const {createHash}=require('node:crypto');
const assert=require('node:assert/strict');
assert.equal(process.getuid(),1000);
assert.equal(process.cwd(),'/home/node');
fs.mkdirSync('proof');
function run(bin,args) {
  return execFileSync(bin,args,{encoding:'utf8',maxBuffer:80*1024*1024,stdio:'pipe'});
}
try {
  const base='/tmp/debian/dists/bookworm';
  const signed=fs.readFileSync(base+'/InRelease','utf8');
  const index=base+'/main/binary-amd64/Packages.xz';
  const expected=signed.match(/^\s+([a-f0-9]{64})\s+\d+\s+main\/binary-amd64\/Packages\.xz$/m)?.[1];
  assert.equal(createHash('sha256').update(fs.readFileSync(index)).digest('hex'),expected);
  for(const d of ['apt/lists/partial','apt/archives/partial','apt/conf','apt/log']) fs.mkdirSync(d,{recursive:true});
  fs.writeFileSync('apt/sources.list','deb [signed-by=/usr/share/keyrings/debian-archive-keyring.gpg] file:/tmp/debian bookworm main\n');
  fs.writeFileSync('apt/config',[
    'Dir::State::status "/var/lib/dpkg/status";',
    'Dir::State::lists "/home/node/apt/lists";',
    'Dir::State::extended_states "/home/node/apt/extended_states";',
    'Dir::Cache::archives "/home/node/apt/archives";',
    'Dir::Cache::pkgcache "";',
    'Dir::Cache::srcpkgcache "";',
    'Dir::Etc::parts "/home/node/apt/conf";',
    'Dir::Etc::main "/dev/null";',
    'Dir::Etc::sourcelist "/home/node/apt/sources.list";',
    'Dir::Etc::sourceparts "/home/node/apt/conf";',
    'Dir::Log "/home/node/apt/log";',
    'Acquire::Languages "none";',
    'Acquire::By-Hash "false";'
  ].join('\n'));
  process.env.APT_CONFIG='/home/node/apt/config';
  run('apt-get',['update','--error-on=any']);
  const packages=['xvfb','xauth','x11-xkb-utils','dbus-daemon','dbus-bin','dbus-x11','gnome-keyring',
    'libsecret-1-0','libsecret-tools','libglib2.0-bin','libgtk-3-0','libnss3','libgbm1','libasound2',
    'libxss1','libxkbfile1','libnotify4','libxtst6','libx11-xcb1','libxshmfence1','fonts-dejavu-core'];
  const list=run('apt-get',['--no-install-recommends','--yes','--download-only','--print-uris','install',...packages]);
  const requested=new Set([...list.matchAll(/^'file:\/tmp\/debian\/([^']+\.deb)' /gm)].map(m=>decodeURIComponent(m[1])));
  assert(requested.size>10&&requested.size<300,'Unexpected package count '+requested.size);
  const text=run('/usr/lib/apt/apt-helper',['cat-file',index]);
  const result=[];
  for(const block of text.split('\n\n')) {
    const file=block.match(/^Filename: (.+)$/m)?.[1];
    if(!requested.has(file))continue;
    const name=block.match(/^Package: (.+)$/m)[1];
    const version=block.match(/^Version: (.+)$/m)[1];
    const sha256=block.match(/^SHA256: ([0-9a-f]{64})$/m)[1];
    const bytes=Number(block.match(/^Size: (\d+)$/m)[1]);
    result.push({name,version,file,sha256,bytes});
    requested.delete(file);
  }
  assert.equal(requested.size,0,'Unresolved '+[...requested].slice(0,3).join(', '));
  const manifest={debIndex:expected,packages:result,bytes:result.reduce((s,p)=>s+p.bytes,0)};
  fs.writeFileSync('proof/packages.json',JSON.stringify(manifest,null,2)+'\n');
} catch(e) {
  const msg=[e.message,e.stderr].filter(Boolean).join('\n').slice(-1550);
  fs.writeFileSync('proof/error.txt',msg);
  console.log(msg.slice(-460));
  process.exitCode=1;
}
