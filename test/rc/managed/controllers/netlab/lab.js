'use strict';
// Read only this run's managedSshLab. All real file transfers use the extension.
const path = require('node:path');
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {loadLab} = require('../../../test/acceptance/managedSshLab');
const root = path.resolve(__dirname,'private');
const file = (...parts) => path.join(root,...parts);
const fixture = () => loadLab(root);
const read = () => {
  const lab = fixture();
  return {id:lab.id, ports:JSON.parse(lab.read('lab.json')).ports};
};
function docker(...args) {
  const id = read().id;
  assert(['exec','inspect'].includes(args[0]) && args.some(name => name === id+'-ssh' || name === id+'-db'));
  return execFileSync('docker',['--host','npipe:////./pipe/dockerDesktopLinuxEngine',...args],{
    encoding:'utf8', windowsHide:true, timeout:30000, stdio:['ignore','pipe','pipe']
  }).trim();
}
function ssh(kind = 'full', auth = 'password') {
  assert(['password','none'].includes(auth));
  const options = fixture().ssh(kind);
  if (auth === 'none') delete options.password;
  return options;
}
function fingerprint(kind = 'full') {
  const data = JSON.parse(fixture().read('lab.json'));
  return 'SHA256:' + (kind === 'hop' ? data.hop : data.host).replace(/=+$/,'');
}
function paths(site='stage4') {
  assert(['public','stage4','dev','prod','remote','local','bench'].includes(site));
  return {root:'/home/lab/'+site+'/public',private:'/home/lab/'+site+'/private'};
}
module.exports = {root, file, read, docker, ssh, db:user=>fixture().db(user), fingerprint, paths};
