'use strict';
const fs = require('node:fs');
const path = require('node:path');
const root = path.dirname(__dirname);

// Collect from installed, locked production dependencies only. Tree shaking
// can remove unused modules, so the list can be wider than the final bundles.
function notices() {
  const licenses = new Map();
  const packages = require('../package-lock.json').packages;
  for (const [location, spec] of Object.entries(packages)) {
    if (!location || spec.dev || spec.optional) continue;
    if (!/^node_modules\/[\w@./-]+$/.test(location) || location.split('/').includes('..')) {
      throw Error('Unexpected dependency path.');
    }
    const dir = path.join(root, location);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.version !== spec.version) throw Error('Run npm ci to install the locked version of ' + pkg.name);
    const files = fs.readdirSync(dir).filter(name=>/^(?:license|licence|notice)(?:-mit|\.(?:txt|md))?$/i.test(name));
    if (!files.length) throw Error('Review the missing license for ' + pkg.name);
    const license = files.sort().map(file=>fs.readFileSync(path.join(dir,file),'utf8').trim()).join('\n\n').replace(/\r\n/g,'\n');
    if (!licenses.has(license)) licenses.set(license,new Set());
    licenses.get(license).add(pkg.name + ' ' + pkg.version + (spec.license ? ' (' + spec.license + ')' : ''));
  }
  const header = 'SFTP Sync AI\nThird-party notices for direct and transitive runtime dependencies\n' +
    'The bundles can omit unused modules. This file includes their notices for completeness.';
  return [header,...Array.from(licenses,([content,names])=>[...names].sort().join('\n')+'\n\n'+content)]
    .join('\n\n'+'-'.repeat(72)+'\n\n')+'\n';
}

if (require.main===module) fs.writeFileSync(path.join(root,'dist','NOTICES.txt'),notices());
module.exports = { notices };
