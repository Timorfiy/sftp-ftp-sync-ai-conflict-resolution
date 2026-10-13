const fs = require('fs');
const os = require('os');
const path = require('path');
const yazl = require('yazl');
const crc32 = require('buffer-crc32');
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
    const fixture = await createVsix([
      ['extension/resources/alternate-icon.png', Buffer.alloc(bytes)],
      ['extension/package.json', JSON.stringify({ icon: './resources/alternate-icon.png' })],
    ]);
    roots.push(fixture.root);

    // ZIP compression makes this fixture tiny; the limit applies to the extracted icon.
    expect(fs.statSync(fixture.filename).size).toBeLessThan(1024 * 1024);
    if (accepted) {
      await expect(inspectVsix(fixture.filename)).resolves.toBe(2);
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
    const fixture = await createVsix([
      ['extension/resources/alternate-icon.png', pngIcon(width, height)],
      ['extension/package.json', JSON.stringify({ icon: 'resources/alternate-icon.png' })],
    ]);
    roots.push(fixture.root);

    if (accepted) {
      await expect(inspectVsix(fixture.filename)).resolves.toBe(2);
    } else {
      await expect(inspectVsix(fixture.filename)).rejects.toThrow(
        /extension icon extension\/resources\/alternate-icon\.png.*exceeds the Marketplace limit of 1024x1024 pixels/
      );
    }
  });
});
