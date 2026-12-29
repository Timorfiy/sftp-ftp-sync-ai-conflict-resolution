import { TextDecoder } from 'util';
import type { Project } from '../access/project';
import { codeError, digest } from '../access/storage';

export type Encoding = 'utf-8' | 'windows-1251';
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);

// The desktop extension must also work in runtimes with a reduced ICU build.
// Windows-1251 is a single-byte encoding. 98 hex has no defined character.
const punctuation =
  'ЂЃ‚ѓ„…†‡€‰Љ‹ЊЌЋЏ' +
  'ђ‘’“”•–—\u0000™љ›њќћџ' +
  '\u00a0ЎўЈ¤Ґ¦§Ё©Є«¬\u00ad®Ї' +
  '°±Ііґµ¶·ё№є»јЅѕї';
const characters = new Uint16Array(256);
const encoded = new Map<number, number>();
const costs = new Uint8Array(256);
for (let byte = 0; byte < 256; byte++) {
  if (byte === 0x98) continue;
  const code = byte < 128 ? byte : byte >= 192 ? 0x0410 + byte - 192 : punctuation.charCodeAt(byte - 128);
  characters[byte] = code;
  encoded.set(code, byte);
  costs[byte] = code < 128 ? 1 : code < 2048 ? 2 : 3;
}

function unsupported(): never {
  throw codeError('encoding_unsupported', 'Choose UTF-8 or Windows-1251 for this file. For other encodings use Download As.');
}
function invalidCharacter(): never {
  throw codeError('encoding_unrepresentable', 'This text cannot be saved in the selected encoding. Correct the unsupported characters.');
}
function binary(): never {
  throw codeError('binary_unsupported', 'Use Download As or Replace from Local File for binary data.');
}

export function encodingKey(project: Project, path: string): string {
  return digest(JSON.stringify([project.targetId, path]));
}

export function textEncoding(project: Project, path: string): Encoding {
  return project.saved.encodings?.[encodingKey(project, path)] ?? project.saved.encoding;
}

export function textBom(bytes: Buffer, encoding: Encoding): boolean {
  if (encoding !== 'utf-8' && encoding !== 'windows-1251') unsupported();
  const bom = bytes.subarray(0, 3).equals(utf8Bom);
  if (bom && encoding !== 'utf-8') unsupported();
  const mark = bytes.subarray(bom ? 3 : 0, (bom ? 3 : 0) + 8);
  if ((mark[0] === 0xff && mark[1] === 0xfe) || (mark[0] === 0xfe && mark[1] === 0xff) ||
    (mark.length >= 4 && mark.readUInt32BE(0) === 0xfeff)) unsupported();
  const prefix = mark.toString('latin1');
  if (/^(?:%PDF-|GIF8[79]a|wOF[F2]|\x89PNG|\xff\xd8\xff)/.test(prefix) ||
      (mark.length >= 4 && mark.readUInt32BE(0) === 0x504b0304)) binary();
  return bom;
}

function checkText(bytes: Buffer) {
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i];
    if ((b < 32 && b !== 9 && b !== 10 && b !== 12 && b !== 13) || b === 127) binary();
  }
}

function decodeBody(bytes: Buffer, encoding: Encoding): string {
  checkText(bytes);
  if (encoding === 'utf-8') {
    try { return utf8.decode(bytes); }
    catch { unsupported(); }
  }
  const output = Buffer.allocUnsafe(bytes.length * 2);
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0x98) unsupported();
    output.writeUInt16LE(characters[bytes[i]], i * 2);
  }
  return output.toString('utf16le');
}

export function decodeText(bytes: Buffer, encoding: Encoding) {
  const bom = textBom(bytes, encoding);
  const text = decodeBody(bom ? bytes.subarray(3) : bytes, encoding);
  return { text, encoding, bom };
}

export function encodeText(text: string, encoding: Encoding, bom = false): Buffer {
  let bytes: Buffer;
  if (encoding === 'utf-8') {
    // Buffer.from replaces unpaired UTF-16 surrogates. Never let this silently
    // change the source or a pasted edit.
    if (/\p{Cs}/u.test(text)) invalidCharacter();
    bytes = Buffer.from(text, 'utf8');
    if (bom) bytes = Buffer.concat([utf8Bom, bytes]);
  } else if (encoding === 'windows-1251' && !bom) {
    bytes = Buffer.allocUnsafe(text.length);
    for (let i = 0; i < text.length; i++) {
      const code = text.charCodeAt(i);
      const byte = code < 128 ? code : encoded.get(code);
      if (byte === undefined) invalidCharacter();
      bytes[i] = byte;
    }
  } else unsupported();
  if (textBom(bytes, encoding) !== bom) unsupported();
  checkText(bytes);
  return bytes;
}

function tooSmall(minimum: number): never {
  throw codeError('page_too_small', 'Increase maxBytes to at least ' + minimum + ' for the next character.');
}

/** The backing snapshot has source-byte offsets. Only the returned text is
 * budgeted in UTF-8. Never decode the entire snapshot for each continuation. */
export function textPage(bytes: Buffer, encoding: Encoding, offset: number, maxBytes: number) {
  const bom = textBom(bytes, encoding);
  return textRangePage(bytes.subarray(offset), encoding, offset, maxBytes, bytes.length, bom);
}

/** bytes starts at offset. Read up to maxBytes + 4 source bytes to include
 * the initial BOM and one look-ahead byte for detecting a partial character. */
export function textRangePage(bytes: Buffer, encoding: Encoding, offset: number, maxBytes: number,
  fileSize: number, bom: boolean) {
  if ((encoding !== 'utf-8' && encoding !== 'windows-1251') || (encoding === 'windows-1251' && bom)) unsupported();
  if (offset === 0 && textBom(bytes, encoding) !== bom) unsupported();
  const start = offset === 0 && bom ? 3 : 0;
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > fileSize || (offset && bom && offset < 3) ||
    (encoding === 'utf-8' && offset > 0 && (bytes[0] & 0xc0) === 0x80)) {
    throw codeError('invalid_offset', 'Use nextOffset from the preceding page.');
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) tooSmall(1);
  if (!Number.isSafeInteger(fileSize) || bytes.length > fileSize - offset ||
    bytes.length < Math.min(fileSize - offset, start + maxBytes + 1)) {
    throw codeError('partial_read', 'The file changed or the read was incomplete. Start again from the first page.');
  }
  let end = start;
  if (encoding === 'utf-8') {
    end = Math.min(start + maxBytes, bytes.length);
    while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    if (end === start && start < bytes.length) {
      const minimum = bytes[start] < 0xe0 ? 2 : bytes[start] < 0xf0 ? 3 : 4;
      if (bytes[start] < 0xc2 || bytes[start] >= 0xf5 || start + minimum > fileSize - offset) unsupported();
      if (start + minimum <= bytes.length) decodeBody(bytes.subarray(start, start + minimum), encoding);
      tooSmall(minimum);
    }
  } else {
    let remaining = maxBytes;
    while (end < bytes.length) {
      const size = costs[bytes[end]];
      if (!size) unsupported();
      if (size > remaining) {
        if (start === end) tooSmall(size);
        break;
      }
      remaining -= size;
      end++;
    }
  }
  const content = decodeBody(bytes.subarray(start, end), encoding);
  const eof = offset + end === fileSize;
  return { content, encoding, bom, size: fileSize, nextOffset: eof ? null : offset + end, eof };
}
