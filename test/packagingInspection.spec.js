const fs = require('fs');
const os = require('os');
const path = require('path');
const yazl = require('yazl');
const crc32 = require('buffer-crc32');
const {packageContents} = require('./fixtures/packageContents');
const zlib = require('zlib');
const {
  formatInspectionFailure,
  inspectVsix,
} = require('../scripts/inspect-vsix');

function pngIcon(width, height) {
  const chunk = (type, data) => {
    const length = Buffer.alloc(4);
    length.writeUInt32BE(data.length);
    const contents = Buffer.concat([Buffer.from(type), data]);
    return Buffer.concat([length, contents, crc32(contents)]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.alloc(height * (1 + width * 3)))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function createVsix(entries) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sftpsync-package-'));
  const filename = path.join(root, 'fixture.vsix');
  const zip = new yazl.ZipFile();
  for (const [name, content] of entries) {
    zip.addBuffer(Buffer.from(content), name);
  }
  zip.end();
  return new Promise((resolve, reject) => {
    const output = fs.createWriteStream(filename);
    output.on('close', () => resolve({ filename, root }));
    output.on('error', reject);
    zip.outputStream.on('error', reject);
    zip.outputStream.pipe(output);
  });
}

describe('VSIX actionable packaging inspection', () => {
  const roots = [];

  afterEach(() => {
    while (roots.length > 0) {
      fs.rmSync(roots.pop(), { recursive: true, force: true });
    }
  });

  test.each(['extension/resources/mcp/launch.cjs','extension/resources/mcp/conflict-resolution-instructions.md',
    'extension/docs/mcp-tools.md','extension/docs/remote-editor.md','extension/docs/mysql.md',
    'extension/schema/definitions.json','extension/dist/mcp-server.js'])('refuses a package without %s', async absent=>{
    const fixture=await createVsix(packageContents().filter(([file])=>file!==absent));
    roots.push(fixture.root);
    await expect(inspectVsix(fixture.filename)).rejects.toThrow('missing required file: '+absent);
  });

  test.each(['extension/.codegraph/local.db','extension/docs/development/internal.md',
    'extension/_debug/log.txt','extension/AGENTS.md','extension/sftp.json','extension/src/main.ts',
    'extension/reports/lab.md','extension/resources/old.vsix','extension/dist/extension.js.map',
    'extension/resources/mcp/backup/launch.cjs'])('rejects internal files including %s', async name=>{
    const fixture=await createVsix([...packageContents(),[name,'internal']]);
    roots.push(fixture.root);
    await expect(inspectVsix(fixture.filename)).rejects.toThrow('unexpected file: '+name);
  });

  test('rejects a conflicting package identity or platform-specific manifest',async()=>{
    const entries=new Map(packageContents({...require('../package.json'),name:'other'}));
    entries.set('extension.vsixmanifest','<Identity TargetPlatform="win32-x64" />');
    const fixture=await createVsix(entries);
    roots.push(fixture.root);
    const inspected=inspectVsix(fixture.filename);
    await expect(inspected).rejects.toThrow('Wrong product');
    await expect(inspected).rejects.toThrow('universal');
  });

  test.each([
    ['[Offline upgrade](https://github.com/example/site/blob/HEAD/docs/upgrade.md)','repository HEAD'],
    ['[Notes](CHANGELOG.md)','matching case'],
    ['![Example](assets/missing.png)','matching case'],
  ])('refuses offline help that would be broken in the installed package %s',async (markdown,message)=>{
    const entries = new Map(packageContents());
    entries.set('extension/readme.md',markdown);
    const fixture = await createVsix(entries);
    roots.push(fixture.root);
    await expect(inspectVsix(fixture.filename)).rejects.toThrow(message);
  });

  test('includes the locked MySQL and SSH runtime license notices',()=>{
    const text=require('../scripts/runtime-notices').notices();
    const deps=require('../package.json').dependencies;
    expect(text).toContain('mysql2 '+deps.mysql2+' (MIT)');
    expect(text).toContain('Andrey Sidorov');
    expect(text).toContain('ssh2 '+require('ssh2/package.json').version);
    expect(text).not.toContain('jest '+require('jest/package.json').version);
  });

  test('missing VSIX produces an actionable packaging failure', async () => {
    await expect(inspectVsix(path.join(os.tmpdir(), 'missing-r8.vsix'))).rejects.toThrow(
      /VSIX not found/
    );
    const output = formatInspectionFailure(new Error('VSIX not found'));
    expect(output).toContain('[packaging.inspection-failed]');
    expect(output).toContain('docs/troubleshooting.md#packaging');
  });

  test('forbidden content names the path without dumping package contents', async () => {
    const fixture = await createVsix([
      ['extension/test/fixture.txt', 'ordinary fixture content'],
    ]);
    roots.push(fixture.root);

    await expect(inspectVsix(fixture.filename)).rejects.toThrow(
      /forbidden path: extension\/test\/fixture.txt/
    );
  });

  test('secret canaries are detected but redacted from CLI diagnostics', async () => {
    const canary = 'SFTPSYNC8_PACKAGE_CANARY_37c7ef84';
    const fixture = await createVsix([
      ['extension/README.md', `accidental ${canary}`],
    ]);
    roots.push(fixture.root);

    let error;
    try {
      await inspectVsix(fixture.filename);
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toContain('secret canary in extension/README.md');
    const output = formatInspectionFailure(error);
    expect(output).not.toContain(canary);
    expect(output).toContain('packaging.inspection-failed');
  });

  test.each([
    [1024 * 1024, true],
    [1024 * 1024 + 1, false],
  ])('Marketplace icon size limit is enforced at %i bytes', async (bytes, accepted) => {
    const contents = packageContents({...require('../package.json'),icon:'./resources/alternate-icon.png'}, Buffer.alloc(bytes));
    const fixture = await createVsix(contents);
    roots.push(fixture.root);

    // ZIP compression makes this fixture tiny; the limit applies to the extracted icon.
    expect(fs.statSync(fixture.filename).size).toBeLessThan(1024 * 1024);
    if (accepted) {
      await expect(inspectVsix(fixture.filename)).resolves.toBe(contents.length);
    } else {
      await expect(inspectVsix(fixture.filename)).rejects.toThrow(
        /extension icon extension\/resources\/alternate-icon\.png.*exceeds the Marketplace limit of 1024 KB/
      );
    }
  });

  test.each([
    [1024, 1024, true],
    [1025, 1, false],
    [1, 1025, false],
  ])('Marketplace icon dimension limit is enforced at %ix%i', async (width, height, accepted) => {
    const contents = packageContents({...require('../package.json'),icon:'resources/alternate-icon.png'}, pngIcon(width,height));
    const fixture = await createVsix(contents);
    roots.push(fixture.root);

    if (accepted) {
      await expect(inspectVsix(fixture.filename)).resolves.toBe(contents.length);
    } else {
      await expect(inspectVsix(fixture.filename)).rejects.toThrow(
        /extension icon extension\/resources\/alternate-icon\.png.*exceeds the Marketplace limit of 1024x1024 pixels/
      );
    }
  });
});
