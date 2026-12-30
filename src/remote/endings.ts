import type { TextDocumentContentChangeEvent } from 'vscode';
import { codeError } from '../access/storage';

const LF = 10, CR = 13, BOTH = 3;

// The editor exposes one EOL for the entire model.
function separators(text: string): string {
  if (!/[\r\n]/.test(text)) return '';
  const values = Buffer.allocUnsafe(text.length);
  let count = 0;
  for (let i = 0; i < text.length; i++) {
    const n = text.charCodeAt(i);
    if (n === LF) values[count++] = LF;
    if (n === CR) {
      const both = text.charCodeAt(i + 1) === LF;
      values[count++] = both ? BOTH : CR;
      if (both) i++;
    }
  }
  return values.toString('latin1', 0, count);
}

/** A global regexp replacement can allocate a temporary entry per CRLF. */
function render(value: string, marks?: string) {
  const narrow = !/[\u0100-\uffff]/.test(value);
  const bytes = Buffer.allocUnsafe((value.length + (marks?.length || 0)) * (narrow ? 1 : 2));
  let at = 0, line = 0;
  for (let i = 0; i < value.length; i++) {
    let c = value.charCodeAt(i);
    if (c === CR || c === LF) {
      if (c === CR && value.charCodeAt(i + 1) === LF) i++;
      c = marks ? marks.charCodeAt(line++) : LF;
      if (c === BOTH) {
        bytes[at++] = CR;
        if (!narrow) bytes[at++] = 0;
        c = LF;
      }
    }
    bytes[at++] = c;
    if (!narrow) bytes[at++] = c >>> 8;
  }
  return bytes.toString(narrow ? 'latin1' : 'utf16le', 0, at);
}
export function normalizedLines(value: string) {
  return value.includes('\r') ? render(value) : value;
}

/**
 * Hot Exit, a formatter and structural Undo can all supply normalized text
 * without identifying the unchanged lines. Keep their original separators.
 * The two ends are exact character matches. Inside, use unique lines in
 * source order as anchors rather than building a quadratic edit matrix.
 */
function align(a: string, original: string, current: string, visible: string) {
  const b = normalizedLines(current);
  if (a === b) return original;
  let head = 0, tail = 0, prefix = 0;
  let i = a.length - 1, j = b.length - 1;
  // Prefer the suffix when text is inserted immediately before a separator.
  while (i >= 0 && j >= 0 && a[i] === b[j]) {
    if (a[i] === '\n') tail++;
    --i;
    --j;
  }
  while (prefix <= i && prefix <= j && a[prefix] === b[prefix]) {
    if (a[prefix++] === '\n') head++;
  }
  const oldEnd = original.length - tail, newEnd = visible.length - tail;
  const result = Buffer.from(visible, 'latin1');
  const copy = (from: number, to: number, count: number) => {
    if (count > 0) result.write(original.slice(from, from + count), to, 'latin1');
  };
  copy(0, 0, head);
  copy(oldEnd, newEnd, tail);
  if (head < oldEnd && head < newEnd) {
    // Sample at most 16K anchor keys even for a document of millions of
    // short lines. Equal-sized runs keep their exact positional metadata.
    const anchors = new Map<string, number>();
    const step = Math.ceil((oldEnd - head) / 16384);
    const start = head ? a.lastIndexOf('\n', prefix - 1) + 1 : 0;
    let pos = start;
    for (let line = head; line < oldEnd; line++) {
      const end = a.indexOf('\n', pos);
      if ((line - head) % step === 0) {
        const key = a.slice(pos, end).trim();
        if (key) anchors.set(key, anchors.has(key) ? -1 : line);
      }
      pos = end + 1;
    }
    let from = head, to = head;
    pos = start;
    for (let line = head; line < newEnd; line++) {
      const end = b.indexOf('\n', pos);
      const match = anchors.get(b.slice(pos, end).trim());
      pos = end + 1;
      if (match === undefined || match < from) continue;
      if (match - from === line - to) copy(from, to, line - to);
      result[line] = original.charCodeAt(match);
      from = match + 1;
      to = line + 1;
    }
    if (oldEnd - from === newEnd - to) copy(from, to, newEnd - to);
  }
  return result.toString('latin1');
}

interface Shape { line: number; before: string; after: string }

// Equal text can have different breaks on successive lines. Prefer an exact
// inverse for recent structural changes. Charge for the record as well as its
// bytes, and fall back to the opening reference beyond the memory budget.
class Shapes {
  private stack: Shape[] = [];
  private used = 0;
  clear() { this.stack.length = 0; this.used = 0; }
  push(line: number, before: string, after: string) {
    const cost = before.length + after.length + 128;
    const budget = 512 * 1024;
    if (this.used + cost > budget) this.clear();
    if (cost > budget) return;
    // A sliced string could otherwise retain the entire previous line map.
    const copy = (s: string) => Buffer.from(s, 'latin1').toString('latin1');
    this.stack.push({line, before: copy(before), after: copy(after)});
    this.used += cost;
  }
  take(line: number, before: string, length: number) {
    const last = this.stack.pop();
    if (!last || last.line !== line || last.after !== before || last.before.length !== length) {
      this.clear();
      return;
    }
    this.used -= last.before.length + last.after.length + 128;
    return last.before;
  }
}

export class LineEndings {
  private readonly source: string;
  private readonly original: string;
  private marks: string;
  private undo = new Shapes();
  private redo = new Shapes();
  private recoverOnSave = false;
  // Keep one bounded opening reference, never a stack of text versions.
  constructor(source: string, restored?: string) {
    this.source = normalizedLines(source);
    this.original = separators(source);
    this.marks = restored === undefined || restored === source ? this.original :
      align(this.source, this.original, restored, separators(restored));
  }

  update(changes: readonly TextDocumentContentChangeEvent[], reason?: 'undo' | 'redo', current?: () => string) {
    if (!reason) this.redo.clear();
    // A replacement containing just one old and one new break cannot
    // rearrange the breaks within its range.
    const edits = changes.map(change => ({change, inserted: separators(change.text)}))
      .filter(({change, inserted}) => {
        const removed = change.range.end.line - change.range.start.line;
        return removed !== inserted.length || removed > 1;
      })
      .sort((a, b) => a.change.rangeOffset - b.change.rangeOffset);
    if (!edits.length) return;
    const start = edits[0].change.range.start.line;
    const pieces: string[] = [];
    let offset = start;
    let recover = false;
    for (const {change, inserted} of edits) {
      const line = change.range.start.line;
      const end = change.range.end.line;
      if (inserted && (end > line || reason)) recover = true;
      pieces.push(this.marks.slice(offset, line), inserted);
      offset = end;
    }
    const before = this.marks.slice(start, offset);
    const proposed = pieces.join('');
    const previous = reason === 'undo' ? this.undo : this.redo;
    const next = reason === 'undo' ? this.redo : this.undo;
    const inverse = reason && previous.take(start, before, proposed.length);
    const head = this.marks.slice(0, start), tail = this.marks.slice(offset);
    let after = inverse ?? proposed;
    if (recover && reason && inverse === undefined) {
      // One editor Undo can coalesce multiple events. Realign once at save
      // rather than rescanning the model for each step of a deep Undo.
      this.recoverOnSave = true;
    } else if (recover && inverse === undefined) {
      const text = current ? current() : edits.length === 1 && !head && !tail ? edits[0].change.text : undefined;
      if (text !== undefined) {
        const aligned = align(this.source, this.original, text, head + proposed + tail);
        // The editor can report several disjoint edits at once. Only replace
        // metadata inside the supplied ranges, never the gaps between them.
        let line = start;
        for (let i = 0; i < edits.length; i++) {
          line += pieces[2 * i].length;
          const length = pieces[2 * i + 1].length;
          if (edits[i].change.range.end.line !== edits[i].change.range.start.line) {
            pieces[2 * i + 1] = aligned.slice(line, line + length);
          }
          line += length;
        }
        after = pieces.join('');
      }
    }
    next.push(start, before, after);
    this.marks = head + after + tail;
  }

  restore(current: string) {
    const edited = separators(current);
    if (edited.length !== this.marks.length) {
      throw codeError('line_endings_changed', 'The document changed during save. Save the current version again.');
    }
    if (this.recoverOnSave) {
      this.marks = align(this.source, this.original, current, this.marks);
      this.recoverOnSave = false;
    }
    return edited === this.marks ? current : render(current, this.marks);
  }
}
