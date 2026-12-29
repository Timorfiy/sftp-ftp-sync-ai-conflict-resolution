const { TextDecoder } = require('node:util');
const { decodeText, encodeText, encodingKey, textEncoding, textBom, textPage, textRangePage } = require('../src/remote/text');

const utf = 'utf-8', cp = 'windows-1251';
const bomBytes = Buffer.from([0xef, 0xbb, 0xbf]);
const error = code => expect.objectContaining({ code });

test('T20: all defined Windows-1251 characters round-trip to their original bytes', () => {
  const bytes = Buffer.from(Array.from({ length: 128 }, (_, i) => 128 + i).filter(i => i !== 0x98));
  const reference = new TextDecoder(cp).decode(bytes);
  expect(decodeText(bytes, cp)).toEqual({ text: reference, encoding: cp, bom: false });
  expect(encodeText(reference, cp)).toEqual(bytes);
  expect(decodeText(Buffer.from('cff0e8e2e5f22c20ece8f021', 'hex'), cp).text).toBe('Привет, мир!');
  expect(() => decodeText(Buffer.from([0x98]), cp)).toThrow(error('encoding_unsupported'));
  expect(() => encodeText('Тест 😀', cp)).toThrow(error('encoding_unrepresentable'));
  expect(() => encodeText('\ud800', utf)).toThrow(error('encoding_unrepresentable'));
});

test.each([[utf, false], [utf, true], [cp, false]])('T19/T20: exact text and source offsets for %s (BOM %s)', (encoding, bom) => {
  const text = 'Ёж\r\nцена €\n№ 1\r\n' + (encoding === utf ? '🍎' : 'Я') + '!';
  const bytes = encodeText(text, encoding, bom);
  expect(decodeText(bytes, encoding)).toEqual({ text, encoding, bom });
  expect(textBom(bytes.subarray(0, 11), encoding)).toBe(bom);
  for (const limit of [4, 5, 6, 8, 11, 64]) {
    let output = '', offset = 0;
    for (let count = 0; count <= bytes.length; count++) {
      const page = textPage(bytes, encoding, offset, limit);
      const slice = textRangePage(bytes.subarray(offset, offset + limit + 4), encoding, offset, limit, bytes.length, bom);
      expect(slice).toEqual(page);
      expect(page).toMatchObject({ encoding, bom, size: bytes.length });
      expect(Buffer.byteLength(page.content)).toBeLessThanOrEqual(limit);
      output += page.content;
      if (page.eof) { expect(page.nextOffset).toBeNull(); break; }
      expect(page.nextOffset).toBeGreaterThan(offset);
      offset = page.nextOffset;
      expect(offset).toBe(encodeText(output, encoding, bom).length);
    }
    expect(output).toBe(text);
  }
  expect(textPage(bytes, encoding, bytes.length, 1)).toMatchObject({ content: '', eof: true, nextOffset: null });
});

test('T19: explicitly accounts for a BOM, the minimum next character and invalid continuation offsets', () => {
  const bytes = encodeText('😀B', utf, true);
  expect(() => textPage(bytes, utf, 0, 1)).toThrow('at least 4');
  expect(() => textRangePage(bytes.subarray(0, 5), utf, 0, 1, bytes.length, true)).toThrow(error('page_too_small'));
  for (const offset of [-1, 1, 2, 4, 5, 6, bytes.length + 1, 2.5]) {
    expect(() => textPage(bytes, utf, offset, 4)).toThrow(error('invalid_offset'));
  }
  expect(textPage(bytes, utf, 0, 4)).toMatchObject({ content: '😀', nextOffset: 7 });
  expect(textPage(bytes, utf, 7, 1)).toMatchObject({ content: 'B', eof: true });
  const price = encodeText('€5', cp);
  expect(() => textPage(price, cp, 0, 2)).toThrow('at least 3');
  expect(textPage(price, cp, 0, 3)).toMatchObject({ content: '€', nextOffset: 1 });
  expect(() => textRangePage(price, cp, 0, 10, 90, false)).toThrow(error('partial_read'));
});

test('T20: empty documents retain their actual BOM and never acquire a new one', () => {
  expect(encodeText('', utf, true)).toEqual(bomBytes);
  expect(decodeText(bomBytes, utf)).toEqual({ text: '', encoding: utf, bom: true });
  expect(textPage(bomBytes, utf, 0, 1)).toMatchObject({ content: '', size: 3, eof: true, nextOffset: null });
  for (const encoding of [cp, utf]) {
    expect(encodeText('', encoding)).toHaveLength(0);
    expect(textPage(Buffer.alloc(0), encoding, 0, 1)).toMatchObject({ content: '', size: 0, eof: true, nextOffset: null });
  }
  const internal = encodeText('A\ufeffB', utf, true);
  expect(textPage(internal, utf, 4, 3).content).toBe('\ufeff');
  expect(() => encodeText('\ufeffB', utf, false)).toThrow(error('encoding_unsupported'));
  expect(() => decodeText(bomBytes, cp)).toThrow(error('encoding_unsupported'));
});

test('T23: binary signatures, unsupported encodings and invalid UTF-8 cannot become lossy edits', () => {
  for (const bytes of [Buffer.from('GIF89a'), Buffer.from('%PDF-1.6'), Buffer.from('wOF2'), Buffer.from('wOFF'),
    Buffer.from([0xff, 0xd8, 0xff]), Buffer.from([0x89, 80, 78, 71]), Buffer.from([80, 75, 3, 4]), Buffer.from('bad\0data')]) {
    for (const encoding of [cp, utf]) expect(() => decodeText(bytes, encoding)).toThrow(error('binary_unsupported'));
  }
  for (const bytes of [Buffer.from([0xff, 0xfe, 0x20, 0]), Buffer.from([0xfe, 0xff, 0, 1]), Buffer.from([0xc3, 0x28])]) {
    expect(() => decodeText(bytes, utf)).toThrow(error('encoding_unsupported'));
  }
  expect(() => decodeText(Buffer.from('abc'), 'utf-16')).toThrow(error('encoding_unsupported'));
  expect(() => encodeText('secret\0data', cp)).toThrow(error('binary_unsupported'));
});

test('T17/T20: overrides are bound to an exact target and path, including case and Unicode normalization', () => {
  const project = { targetId: 'target', saved: { encoding: utf, encodings: {} } };
  project.saved.encodings[encodingKey(project, 'Folder/ё.php')] = cp;
  expect(textEncoding(project, 'Folder/ё.php')).toBe(cp);
  for (const name of ['folder/ё.php', 'Folder/ё.php'.normalize('NFD'), 'Folder/Ё.php']) {
    expect(textEncoding(project, name)).toBe(utf);
  }
  project.targetId = 'new target';
  expect(textEncoding(project, 'Folder/ё.php')).toBe(utf);
});
