'use strict';
// A fresh disposable suite. The two VSIX files are inputs and never repacked.
const fs = require('node:fs/promises');
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {readArchive, sha256} = require('../artifacts');
const source = path.join(__dirname, 'controllers');
const root = path.resolve(__dirname, '../../..');
const legacySha = 'e6ea449fd916d7ddb6f6ac80ccb1ed34653b5017d4ade6fa6c6508cf44cdd381';

async function verify(file, expected, version) {
  const bytes = await fs.readFile(file);
  assert.equal(sha256(bytes), expected, 'Unexpected VSIX digest');
  const files = await readArchive(file);
  const pkg = JSON.parse(files.get('extension/package.json'));
  assert.equal(pkg.publisher+'.'+pkg.name,'Timorfiy.sftp-sync-ai');
  assert.equal(pkg.version, version);
  const server = files.get('extension/dist/mcp-server.js');
  assert(server?.length > 0);
  return {bytes, server, files};
}

async function main() {
  const [name, archive, hash, legacy = path.join(root,'sftp-sync-ai-0.10.0.vsix')] = process.argv.slice(2);
  assert.match(name, /^qa-[a-z0-9][a-z0-9-]{0,32}$/, 'Use a fresh name such as qa-example');
  assert.match(hash, /^[a-f0-9]{64}$/i, 'Supply the recorded SHA-256');
  const expected = hash.toLowerCase();
  const current = await verify(archive, expected, '1.0.0');
  const base = await verify(legacy, legacySha, '0.10.0');
  const parent = path.join(root, '_debug');
  await fs.mkdir(parent,{recursive:true});
  assert.equal(await fs.realpath(parent),parent,'Only an unaliased scratch directory is allowed');
  const dest = path.join(parent, name);
  await fs.mkdir(dest, {mode:0o700});
  if (process.platform === 'win32') {
    const sid = execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',
      '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],{windowsHide:true,encoding:'utf8'}).trim();
    assert.match(sid,/^S-1-[\d-]+$/);
    execFileSync('icacls.exe',[dest,'/inheritance:r','/grant:r','*'+sid+':(OI)(CI)F','*S-1-5-18:(OI)(CI)F'],
      {windowsHide:true,stdio:'ignore'});
  }
  // Take only the reviewed, tracked test sources. Never copy a profile, a
  // downloaded runtime, a fixture key or untracked local development input.
  const tracked = execFileSync('git',['ls-files','-z','--','.'],{cwd:source,windowsHide:true})
    .toString().split('\0').filter(Boolean);
  for(const name of ['harness.js','owned.js','owned.ps1','installed-a.js','installed-b.js','netlab/lab.js']) {
    assert(tracked.includes(name),'Missing tracked test controller '+name);
  }
  for(const item of tracked) {
    assert(/^[a-zA-Z0-9._/-]+\.(?:js|cjs|java|MF|xml|md|ps1|py)$/.test(item)&&!item.includes('..'));
    const file = path.join(source,item);
    assert((await fs.lstat(file)).isFile());
    await fs.mkdir(path.dirname(path.join(dest,item)),{recursive:true});
    await fs.copyFile(file, path.join(dest,item), fs.constants.COPYFILE_EXCL);
  }
  const stage = path.join(dest,'builds','rc');
  for(const folder of ['profiles','filelab','baseline','evidence','docqa','temp','builds/rc/source/dist']) {
    await fs.mkdir(path.join(dest,folder),{recursive:true});
  }
  await fs.writeFile(path.join(stage,'sftp-sync-ai-1.0.0.vsix'),current.bytes,{flag:'wx'});
  const sourceDir = path.join(stage,'source');
  for(const [entry, bytes] of current.files) {
    if (!entry.startsWith('extension/')) continue;
    const name = entry.slice('extension/'.length);
    const file = path.resolve(sourceDir, name);
    assert(file.startsWith(sourceDir+path.sep) && !name.includes(':') && !name.includes('\\'));
    await fs.mkdir(path.dirname(file),{recursive:true});
    await fs.writeFile(file, bytes, {flag:'wx'});
  }
  await fs.writeFile(path.join(dest,'baseline','sftp-sync-ai-0.10.0.vsix'),base.bytes,{flag:'wx'});
  const info = {name, expected, legacySha, server:sha256(current.server), files:tracked.length};
  await fs.writeFile(path.join(dest,'qualification.json'),JSON.stringify(info,null,2)+'\n',{flag:'wx'});
  console.log(dest, expected, tracked.length+' isolated controller files');
}
main().catch(e=>{ console.error(e.message); process.exitCode = 1; });
