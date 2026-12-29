const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { digest } = require('../src/access/storage');
const { WorkingCopies, cacheId, binding, diskBytes, editorLimit } = require('../src/remote/cache');
const { encodeText } = require('../src/remote/text');
const { LineEndings } = require('../src/remote/endings');

const check = () => {};
const make = value => ({ local: Buffer.from(value), base: Buffer.from(value), encoding: 'utf-8' });
const edit = (start, end, text, rangeOffset = 0) => ({
  rangeOffset, text, range: { start: { line: start }, end: { line: end } },
});

describe('T20: mixed line endings in editor models', () => {
  const raw = 'A\r\nБ\nC\r\nD';
  const visible = raw.replace(/\r?\n/g, '\r\n');
  test('a formatter replacing the document preserves untouched separators, including no final newline', () => {
    const model = new LineEndings(raw);
    model.update([edit(0, 3, visible.replace('Б', 'ББ'))]);
    expect(model.restore(visible.replace('Б', 'ББ'))).toBe(raw.replace('Б', 'ББ'));
  });
  test('structural edits, undo and redo use separator metadata without tracking content history', () => {
    const model = new LineEndings(raw);
    model.update([edit(1, 2, '')]);
    expect(model.restore('A\r\nБC\r\nD')).toBe('A\r\nБC\r\nD');
    model.update([edit(1, 1, '\r\n')], 'undo');
    expect(model.restore(visible)).toBe(raw);
    model.update([edit(1, 2, '')], 'redo');
    expect(model.restore('A\r\nБC\r\nD')).toBe('A\r\nБC\r\nD');
  });
  test('multi-cursor additions leave the old separators in place and preserve new final newline choices', () => {
    const model = new LineEndings(raw);
    model.update([edit(0, 0, 'start\n', 0), edit(3, 3, '\r\n', visible.length)]);
    expect(model.restore('start\n' + visible + '\n')).toBe('start\n' + raw + '\r\n');
    expect(() => model.restore(visible)).toThrow(expect.objectContaining({ code: 'line_endings_changed' }));
  });
  test('restoring an edit in the middle keeps the surrounding mixed EOLs', () => {
    const after = visible.replace('Б', 'Б\r\nadded');
    expect(new LineEndings(raw, after).restore(after)).toBe('A\r\nБ\r\nadded\nC\r\nD');
  });
});

describe('T17/T25: physical private working records', () => {
  let root, project, cache;
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(await fs.realpath(os.tmpdir()), 'remote-cache-test-'));
    project = {
      active: true, connectionId: randomUUID(), targetId: digest('dev'),
      folder: { bucket: digest('work') }, profile: 'DEV',
    };
    cache = new WorkingCopies(root);
  });
  afterEach(async () => {
    jest.restoreAllMocks();
    await cache.flush();
    await fs.rm(root, { recursive: true, force: true });
  });
  const dir = () => path.join(root, 'remote-cache', project.connectionId);
  const record = b => path.join(dir(), cacheId(b) + '.work');
  const put = async (b, data) => cache.update(b, () => data, check);

  test('paths are represented only by hashes on disk, including names unavailable on Windows', async () => {
    const names = ['site/Ёж.php', 'site/Ёж.php'.normalize('NFD'), 'site/ёж.php', 'site/CON.php', 'site/a:b.php'];
    const entries = [];
    for (const [i, file] of names.entries()) entries.push(await put(binding(project, file), make('file-' + i)));
    project.targetId = digest('prod');
    project.profile = 'PROD';
    entries.push(await put(binding(project, names[0]), make('other')));
    const files = await fs.readdir(dir());
    expect(files).toHaveLength(6);
    expect(files.every(name => /^[a-f0-9]{64}\.work$/.test(name))).toBe(true);
    for (const [i, meta] of entries.entries()) {
      const copy = await cache.read(meta);
      expect(copy.local.toString()).toBe(i < 5 ? 'file-' + i : 'other');
      expect((await fs.stat(record(meta))).size).toBe(diskBytes(meta));
    }
    const restored = new WorkingCopies(root);
    expect(await restored.scan(project)).toBe(0);
    expect(restored.all(project)).toHaveLength(6);
    expect(restored.all({ ...project, connectionId: randomUUID() })).toEqual([]);
  });

  test('the startup list reads only bounded headers and keeps original and working source bytes', async () => {
    const b = binding(project, 'site/main.php');
    const base = encodeText('код\r\n'.repeat(50000), 'windows-1251');
    const local = Buffer.concat([base, encodeText('ещё', 'windows-1251')]);
    const meta = await put(b, { local, base, encoding: 'windows-1251' });
    expect(meta.status).toBe('modified');
    expect(meta.localSize).toBe(local.length);
    const open = fs.open.bind(fs);
    let bytes = 0;
    const hook = jest.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await open(...args);
      const read = handle.read.bind(handle);
      handle.read = async (...input) => { const result = await read(...input); bytes += result.bytesRead; return result; };
      return handle;
    });
    const recovered = new WorkingCopies(root);
    try { expect(await recovered.scan(project)).toBe(0); }
    finally { hook.mockRestore(); }
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThan(2048);
    const copy = await recovered.read(recovered.get(cacheId(b)));
    expect(copy.local.equals(local)).toBe(true);
    expect(copy.base.equals(base)).toBe(true);
    expect(copy.meta).not.toHaveProperty('revision');
    expect(copy.meta).not.toHaveProperty('sessionId');
  });

  test.each(['ENOSPC', 'EACCES'])('%s while committing a working copy preserves its previous atomic record', async code => {
    const meta = await put(binding(project, 'main.txt'), make('kept'));
    const before = await fs.readFile(record(meta));
    jest.spyOn(fs, 'rename').mockRejectedValueOnce(Object.assign(Error('storage failure'), { code }));
    await expect(put(meta, make('attempt'))).rejects.toMatchObject({ code });
    expect((await fs.readFile(record(meta))).equals(before)).toBe(true);
    expect((await cache.read(meta)).local.toString()).toBe('kept');
    expect(await fs.readdir(dir())).toEqual([path.basename(record(meta))]);
  });

  test('a change during staging aborts before replacing the local file', async () => {
    const meta = await put(binding(project, 'draft.txt'), make('preserved'));
    let checks = 0;
    await expect(cache.update(meta, () => make('stale'), () => {
      if (++checks === 3) throw Error('newer editor input');
    })).rejects.toThrow('newer editor input');
    expect((await cache.read(meta)).local.toString()).toBe('preserved');
    expect(await fs.readdir(dir())).toHaveLength(1);
  });

  test('newer snapshots and unknown files are protected from stale cleanup, including restart', async () => {
    const first = await put(binding(project, 'main.txt'), make('initial'));
    const sidecar = path.join(dir(), 'foreign.data');
    await fs.writeFile(sidecar, 'outside scope');
    const queued = cache.update(first, prev => ({ ...prev, local: Buffer.from('edited'), encoding: first.encoding }), check);
    const oldClear = cache.remove(first, check);
    const current = await queued;
    await expect(oldClear).rejects.toMatchObject({ code: 'local_changed' });
    expect(current.status).toBe('modified');
    const restored = new WorkingCopies(root);
    await restored.scan(project);
    const meta = restored.get(cacheId(first));
    expect((await restored.read(meta)).local.toString()).toBe('edited');
    await restored.remove(meta, check);
    expect(await fs.readdir(dir())).toEqual(['foreign.data']);
    expect(await fs.readFile(sidecar, 'utf8')).toBe('outside scope');
  });

  test('corruption blocks reading and cleanup, and a linked cache directory cannot redirect writes', async () => {
    const original = await put(binding(project, 'test.txt'), make('payload'));
    const raw = await fs.readFile(record(original));
    raw[raw.length - 1] ^= 1;
    await fs.writeFile(record(original), raw);
    await expect(cache.read(original)).rejects.toMatchObject({ code: 'cache_invalid' });
    await expect(cache.remove(original, check)).rejects.toMatchObject({ code: 'cache_invalid' });
    const other = path.join(root, 'preserve');
    await fs.rename(dir(), other);
    await fs.symlink(other, dir(), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(put(binding(project, 'new.txt'), make('another'))).rejects.toBeInstanceOf(Error);
    expect(await fs.readdir(other)).toHaveLength(1);
  });

  test('refuses oversized or protected documents before creating a cache', async () => {
    for (const name of ['../test', '.git/config', '.env', '.vscode/sftp.json', 'keys/id_rsa']) {
      await expect(put(binding(project, name), make('no'))).rejects.toMatchObject({ code: 'cache_invalid' });
    }
    const over = Buffer.alloc(editorLimit + 1, 35);
    await expect(put(binding(project, 'large.txt'), { local: over, base: over, encoding: 'utf-8' }))
      .rejects.toMatchObject({ code: 'file_too_large' });
    expect(await fs.readdir(root)).toEqual([]);
  });
});
