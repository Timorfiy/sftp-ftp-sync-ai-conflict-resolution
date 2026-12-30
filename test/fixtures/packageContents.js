const { requiredPaths } = require('../../scripts/inspect-vsix');
const guides = require('../../resources/mcp/guides.json');

function packageContents(manifest = require('../../package.json'), icon = Buffer.from('icon')) {
  const descriptor = { name:manifest.name, version:manifest.version, publisher:manifest.publisher,
    main:'./dist/extension',icon:manifest.icon || 'resources/icon.png' };
  const entries = new Map(requiredPaths.map(file=>[file, file.endsWith('.json') ? '{}' : 'fixture']));
  entries.set('extension/package.json',JSON.stringify(descriptor));
  entries.set('extension/resources/mcp/guides.json',JSON.stringify(guides));
  entries.set('extension/'+descriptor.icon.replace(/^\.\//,''),icon);
  return [...entries];
}

module.exports = { packageContents };
