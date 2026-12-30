const fs = require('fs');
const path = require('path');
const yauzl = require('yauzl');
const guides = require('../resources/mcp/guides.json');

const metadata = ['[Content_Types].xml', 'extension.vsixmanifest'];
const files = [
  'package.json', 'readme.md', 'changelog.md', 'FAQ.md', 'LICENSE.txt',
  'dist/extension.js', 'dist/mcp-server.js', 'dist/extension.js.LICENSE.txt', 'dist/NOTICES.txt',
  'schema/config.schema.json', 'schema/simple-config.schema.json', 'schema/definitions.json',
  'schema/sftp.schema.json', 'schema/ftp.schema.json',
  'resources/mcp/launch.cjs', 'resources/mcp/conflict-resolution-instructions.md', 'resources/mcp/guides.json',
  'resources/remote-explorer.svg', 'resources/dark/refresh.svg', 'resources/light/refresh.svg',
  'resources/dark/upload.svg', 'resources/light/upload.svg',
  'assets/showcase/remote-compare.png', 'assets/showcase/unpublished.png', 'assets/showcase/remote-published.png',
  'docs/home.md', 'docs/common_configuration.md', 'docs/sftp_configuration.md', 'docs/ftp_configuration.md',
  ...Object.values(guides).map(([, file])=>file).filter(file=>file.startsWith('docs/')),
];
const requiredPaths = [...metadata, ...files.map(file=>'extension/'+file)];
const allowed = new Set(requiredPaths);
const maxUncompressed = 32 * 1024 * 1024;

const FAILURE_ID = 'packaging.inspection-failed';
const TROUBLESHOOTING = 'docs/troubleshooting.md#packaging';
const MAX_ICON_BYTES = 1024 * 1024;
const MAX_ICON_DIMENSION = 1024;
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const forbiddenPath = /(?:^|\/)(?:test|tests|__mocks__|fixtures|node_modules|\.vscode|\.kent-tmp)(?:\/|$)|(?:^|\/)\.env(?:\.|$)|\.(?:pem|key|p12|pfx|crt|cer|log)$|release-readiness-roadmap|preview-sync-feature-spec/i;
const textFile = /\.(?:c?js|json|md|txt|xml|ya?ml|css|html|schema|svg|vsixmanifest)$/i;
const canaries = [
  'PW-8a751a67-246f-4a51',
  'PP-8da76fe1-06bf-48b8',
  'KI-6df65e87-9839-4737',
  'conflict-password-canary-2d719b2c',
  'SFTPSYNC8_PACKAGE_CANARY_37c7ef84',
];

function redactedMessage(error) {
  let message = error instanceof Error ? error.message : String(error);
  message = message.replace(/\bPASS\s+[^\r\n]*/gi, 'PASS [REDACTED]');
  for (const canary of canaries) {
    message = message.split(canary).join('[REDACTED]');
  }
  return message;
}

function inspectVsix(vsixPath, manifest = require('../package.json')) {
  const vsix = path.resolve(vsixPath || `${manifest.name}-${manifest.version}.vsix`);
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(vsix)) {
      reject(new Error(`VSIX not found: ${vsix}`));
      return;
    }

    yauzl.open(vsix, { lazyEntries: true }, (openError, zip) => {
      if (openError || !zip) {
        reject(openError || new Error('VSIX could not be opened.'));
        return;
      }
      const entries = [];
      const entrySizes = new Map();
      const names = new Set();
      let bytes = 0;
      const pngDimensions = new Map();
      const guideTargets = new Set();
      const violations = [];
      let iconPath;
      let settled = false;
      const fail = error => {
        if (!settled) {
          settled = true;
          zip.close();
          reject(error);
        }
      };

      zip.readEntry();
      zip.on('error', fail);
      zip.on('entry', entry => {
        const name = entry.fileName.replace(/\\/g, '/');
        entries.push(name);
        bytes += entry.uncompressedSize;
        if (entries.length > 256 || bytes > maxUncompressed) {
          fail(new Error('VSIX exceeds the inspection size limit.'));
          return;
        }
        const key = name.toLowerCase();
        if (names.has(key)) violations.push('duplicate path: ' + name);
        names.add(key);
        if (!entry.uncompressedSize) violations.push('empty entry: ' + name);
        entrySizes.set(name, entry.uncompressedSize);
        if (forbiddenPath.test(name)) {
          violations.push(`forbidden path: ${name}`);
        }
        const isPng = /\.png$/i.test(name);
        if (/\/$/.test(name) || (!textFile.test(name) && !isPng)) {
          zip.readEntry();
          return;
        }
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError || !stream) {
            fail(streamError || new Error(`Could not inspect ${name}`));
            return;
          }
          const chunks = [];
          stream.on('error', fail);
          stream.on('data', chunk => chunks.push(chunk));
          stream.on('end', () => {
            const contents = Buffer.concat(chunks);
            if (isPng) {
              if (contents.length >= 24 && contents.subarray(0, 8).equals(PNG_SIGNATURE) &&
                  contents.toString('ascii', 12, 16) === 'IHDR') {
                pngDimensions.set(name, {
                  width: contents.readUInt32BE(16),
                  height: contents.readUInt32BE(20),
                });
              }
              zip.readEntry();
              return;
            }
            const text = contents.toString('utf8');
            if (name.endsWith('.md')) {
              const markdown = text.replace(/^`{3}[^\n]*\n[\s\S]*?^`{3}.*$/gm, '');
              const links = /(?:\[[^\]\n]*\]\(|<img\s+src=")([^"\s)]*)/g;
              for (const match of markdown.matchAll(links)) {
                const target = match[1].split('#')[0];
                if (!target) continue;
                if (/^https?:\/\/[^/]+\/.*\/(?:blob|raw)\/HEAD\//i.test(target)) {
                  violations.push('Offline guide points to repository HEAD in ' + name);
                }
                if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
                guideTargets.add(path.posix.join(path.posix.dirname(name),target));
              }
            }
            if (name === 'extension/package.json') {
              try {
                const packagedManifest = JSON.parse(text);
                if (['name','version','publisher'].some(key=>packagedManifest[key] !== manifest[key]) ||
                    !/^([.][\/])?dist\/extension(?:\.js)?$/.test(packagedManifest.main || '')) {
                  violations.push('Wrong product, version, publisher or entry point.');
                }
                if (typeof packagedManifest.icon === 'string') {
                  iconPath = `extension/${packagedManifest.icon.replace(/\\/g, '/').replace(/^\.\//, '')}`;
                }
              } catch {
                fail(new Error('Invalid VSIX manifest JSON.'));
                return;
              }
            }
            if (name === 'extension.vsixmanifest' && /\bTargetPlatform=["'](?!universal["'])/i.test(text)) {
              violations.push('Expected a universal VSIX.');
            }
            if (name === 'extension/resources/mcp/guides.json' || name.startsWith('extension/schema/')) {
              try {
                const parsed = JSON.parse(text);
                if (name.endsWith('guides.json') && JSON.stringify(parsed) !== JSON.stringify(guides)) {
                  violations.push('MCP documentation index mismatch.');
                }
              } catch { violations.push('Invalid JSON in ' + name); }
            }
            if (canaries.some(canary => text.includes(canary))) {
              violations.push(`secret canary in ${name}`);
            }
            zip.readEntry();
          });
        });
      });
      zip.on('end', () => {
        if (settled) {
          return;
        }
        settled = true;
        for (const name of requiredPaths) if (!entrySizes.has(name)) violations.push('missing required file: ' + name);
        for (const name of guideTargets) {
          if (!entrySizes.has(name)) violations.push('Missing offline document or image with matching case: ' + name);
        }
        if (!iconPath || !/^extension\/resources\/[a-z\d_-]+\.png$/i.test(iconPath) || !entrySizes.has(iconPath)) {
          violations.push('Missing or invalid extension icon.');
        }
        for (const name of entries) {
          if (!allowed.has(name) && name !== iconPath && !forbiddenPath.test(name)) violations.push('unexpected file: ' + name);
        }
        if (iconPath && entrySizes.get(iconPath) > MAX_ICON_BYTES) {
          violations.push(`extension icon ${iconPath} is ${entrySizes.get(iconPath)} bytes; exceeds the Marketplace limit of 1024 KB (${MAX_ICON_BYTES} bytes)`);
        }
        const dimensions = pngDimensions.get(iconPath);
        if (dimensions && (dimensions.width > MAX_ICON_DIMENSION || dimensions.height > MAX_ICON_DIMENSION)) {
          violations.push(`extension icon ${iconPath} is ${dimensions.width}x${dimensions.height} pixels; exceeds the Marketplace limit of ${MAX_ICON_DIMENSION}x${MAX_ICON_DIMENSION} pixels`);
        }
        if (violations.length > 0) {
          reject(new Error(`VSIX security inspection failed:\n${violations.join('\n')}`));
          return;
        }
        resolve(entries.length);
      });
    });
  });
}

function formatInspectionFailure(error) {
  return [
    `[${FAILURE_ID}] Package inspection failed.`,
    'Next step: review the redacted local output, fix the VSIX contents, and rebuild.',
    `Troubleshooting: ${TROUBLESHOOTING}`,
    `Detail: ${redactedMessage(error)}`,
  ].join('\n');
}

async function main() {
  try {
    const entries = await inspectVsix(process.argv[2]);
    process.stdout.write(
      `VSIX security inspection passed: ${entries} entries, no forbidden paths or secret canaries.\n`
    );
  } catch (error) {
    process.stderr.write(`${formatInspectionFailure(error)}\n`);
    process.exitCode = 1;
  }
}

module.exports = {
  requiredPaths,
  formatInspectionFailure,
  inspectVsix,
};

if (require.main === module) {
  void main();
}
