const os = require('os');
const fs = require('node:fs/promises');
const path = require('path');
const mockHome = require('node:fs').mkdtempSync(path.join(os.tmpdir(), 'sftp-host-key-'));
const store = path.join(mockHome, '.vscode-sftp', 'known_hosts.json');
jest.spyOn(os, 'homedir').mockReturnValue(mockHome);
const { checkHostKey, fingerprint, displayFingerprint } = require('../../src/core/remote-client/hostKeyStore');
jest.restoreAllMocks();

const host = 'synthetic.test';
const port = 2222;
const fpA = fingerprint(Buffer.from('a'));
const fpB = fingerprint(Buffer.from('b'));
const current = host + ':' + port + ':/workspace/one';
const legacy = host + ':' + port;
const read = async () => JSON.parse(await fs.readFile(store, 'utf8'));
const write = data => fs.writeFile(store, JSON.stringify(data));
const prompt = jest.fn();
const check = (hash = fpA, readonly = false) =>
  checkHostKey(host, port, hash, prompt, '/workspace/one', readonly);

beforeAll(async () => fs.mkdir(path.dirname(store)));
beforeEach(async () => {
  await fs.rm(store, {force:true});
  prompt.mockReset().mockResolvedValue('accept');
});
afterAll(async () => fs.rm(mockHome, {recursive:true, force:true}));

test('unknown key uses a verified prompt and saves the legacy-compatible scoped hex digest', async () => {
  expect(displayFingerprint(fpA)).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
  await expect(check()).resolves.toBe(true);
  expect(prompt).toHaveBeenCalledWith(fpA, host + ':' + port);
  expect(await read()).toEqual({[current]:fpA});
  await check();
  expect(prompt).toHaveBeenCalledTimes(1);
});

test('reject and unattended first contact never create trust', async () => {
  await expect(check(fpA, true)).rejects.toMatchObject({code:'host_key_unknown'});
  expect(prompt).not.toHaveBeenCalled();
  prompt.mockResolvedValue('reject');
  await expect(check()).rejects.toMatchObject({failureId:'host-key.rejected'});
  await expect(read()).rejects.toMatchObject({code:'ENOENT'});
});

test('migrates only matching legacy keys and does not migrate during unattended reads', async () => {
  await write({[legacy]:fpA});
  await check(fpA, true);
  expect(await read()).toEqual({[legacy]:fpA});
  await check();
  expect(await read()).toEqual({[legacy]:fpA,[current]:fpA});
  expect(prompt).not.toHaveBeenCalled();
});

test('a conflicting legacy key requires reconciliation, never first-contact acceptance', async () => {
  await write({[legacy]:fpA});
  await expect(check(fpB)).rejects.toMatchObject({code:'host_key_conflict'});
  await write({[legacy]:fpA,[current]:fpB});
  await expect(check(fpB)).rejects.toMatchObject({code:'host_key_conflict'});
  expect(prompt).not.toHaveBeenCalled();
  expect(await read()).toEqual({[legacy]:fpA,[current]:fpB});
});

test('different workspaces can use different keys, a changed scoped key fails closed', async () => {
  await write({[current]:fpA});
  await checkHostKey(host, port, fpB, prompt, '/workspace/two');
  await expect(check(fpB)).rejects.toThrow(/has CHANGED/);
  expect(await read()).toEqual({[current]:fpA,[legacy+':/workspace/two']:fpB});
});

test('legacy behavior without workspace still works', async () => {
  await checkHostKey(host,port,fpA,prompt);
  expect(await read()).toEqual({[legacy]:fpA});
});

test.each(['{','null','[]','{"synthetic:2222":42}','{"synthetic:2222":"short"}'])(
  'invalid store is not replaced after a failed read %s', async contents => {
    await fs.writeFile(store,contents);
    await expect(check()).rejects.toMatchObject({code:'host_key_store_invalid'});
    expect(prompt).not.toHaveBeenCalled();
    expect(await fs.readFile(store,'utf8')).toBe(contents);
  }
);

test('a read error does not offer a trust reset', async () => {
  await fs.mkdir(store);
  try {
    await expect(check()).rejects.toMatchObject({code:'host_key_store_unavailable'});
    expect(prompt).not.toHaveBeenCalled();
  } finally { await fs.rmdir(store); }
});

test('a competing accepted key cannot be silently replaced', async () => {
  prompt.mockImplementation(async () => { await write({[current]:fpB}); return 'accept'; });
  await expect(check()).rejects.toMatchObject({code:'host_key_changed'});
  expect(await read()).toEqual({[current]:fpB});
  await expect(fs.stat(store + '.lock')).rejects.toMatchObject({code:'ENOENT'});
});
