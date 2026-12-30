'use strict';
// Make a source-only working tree from a clean local branch, preserving the
// actual checkout bytes, including platform line endings. Do not copy a .git
// directory, owner notes, specifications, editor state, or an earlier build.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const {createHash} = require('node:crypto');
const root = path.resolve(__dirname, '../../..');
const git = (...args) => execFileSync('git',args,{cwd:root,windowsHide:true,encoding:'utf8',maxBuffer:16777216});
const [stage] = process.argv.slice(2);
assert.match(stage,/^[a-z0-9][a-z0-9-]{0,40}$/);
const base = git('rev-parse','HEAD').trim();
assert.equal(git('diff','--name-only','HEAD','--'),'', 'Commit or set aside tracked changes before qualifying this revision.');
const list = git('ls-files','-z','--cached').split('\0').filter(name =>
  name && !/^(?:AGENTS\.md$|docs\/development\/SFTP-Sync-AI-|\.codegraph\/)/i.test(name)
).sort();
const parent = path.join(root,'_debug','builds');
fs.mkdirSync(parent,{recursive:true});
assert.equal(fs.realpathSync.native(parent),parent);
const dest = path.join(parent,stage);
const source = path.join(dest,'source');
fs.mkdirSync(dest);
fs.mkdirSync(source);
const paths = {};
const hash = createHash('sha256');
for(const name of list) {
  assert(!/(?:^|\/)(?:_debug|node_modules|\.git|dist|\.env|sftp\.json|\.ssh|\.kent-tmp|\.codegraph)(?:\/|$)/i.test(name));
  const file = path.join(root,name);
  assert(fs.lstatSync(file).isFile());
  const bytes = fs.readFileSync(file);
  paths[name] = createHash('sha256').update(bytes).digest('hex');
  hash.update(name+'\0'+paths[name]+'\n');
  const copy = path.join(source,name);
  fs.mkdirSync(path.dirname(copy),{recursive:true});
  fs.writeFileSync(copy,bytes,{flag:'wx'});
}
assert.equal(git('rev-parse','HEAD').trim(),base);
assert.equal(git('diff','--name-only','HEAD','--'),'','Source changed during copy');
const tree = hash.digest('hex');
fs.writeFileSync(path.join(dest,'snapshot.json'),JSON.stringify({stage,base,tree,paths},null,2)+'\n');
console.log(dest,base,tree,list.length,'source files');
