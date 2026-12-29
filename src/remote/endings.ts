import type { TextDocumentContentChangeEvent } from 'vscode';
import { codeError } from '../access/storage';

const LF = 10, CR = 13, BOTH = 3;

// The editor exposes one EOL for the entire model. Keep only the original
// separator of each line, never a parallel copy of the user's draft.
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

function normalized(value: string) { return value.replace(/\r\n?/g, '\n'); }

interface Shape { line: number; before: string; after: string }

export class LineEndings {
  private marks: string;
  // Metadata for structural Undo/Redo only. Character edits don't grow this list.
  private undo: Shape[] = [];
  private redo: Shape[] = [];
  constructor(source: string, restored?: string) {
    this.marks = separators(source);
    if (restored === undefined || source === restored) return;
    const visible = separators(restored);
    if (visible.length === this.marks.length) return;
    // Hot Exit can reconstruct a dirty model before the provider reads its
    // file. Preserve untouched line breaks on both sides of the restored edit.
    const a = normalized(source), b = normalized(restored);
    let prefix = 0, head = 0, tail = 0;
    let i = a.length - 1, j = b.length - 1;
    // Prefer the common suffix when a new line was inserted immediately
    // before an existing separator. The original break then stays in place.
    while (i >= 0 && j >= 0 && a[i] === b[j]) {
      if (a[i] === '\n') tail++;
      i--;
      j--;
    }
    while (prefix <= i && prefix <= j && a[prefix] === b[prefix]) {
      if (a[prefix++] === '\n') head++;
    }
    this.marks = this.marks.slice(0, head) + visible.slice(head, visible.length - tail) +
      this.marks.slice(this.marks.length - tail);
  }

  update(changes: readonly TextDocumentContentChangeEvent[], reason?: 'undo' | 'redo') {
    if (!reason) this.redo = [];
    for (const change of [...changes].sort((a, b) => b.rangeOffset - a.rangeOffset)) {
      const line = change.range.start.line;
      const end = change.range.end.line;
      const inserted = separators(change.text);
      if (end - line === inserted.length) continue;
      const before = this.marks.slice(line, end);
      let after = before.slice(0, inserted.length) + inserted.slice(before.length);
      const source = reason === 'undo' ? this.undo : this.redo;
      const target = reason === 'undo' ? this.redo : this.undo;
      const last = source[source.length - 1];
      if (reason && last && line === last.line && before === last.after && inserted.length === last.before.length) {
        after = last.before;
        source.pop();
      }
      if (before.length + after.length <= 4096) {
        target.push({ line, before, after });
        if (target.length > 64) target.shift();
      }
      this.marks = this.marks.slice(0, line) + after + this.marks.slice(end);
    }
  }

  restore(current: string) {
    const edited = separators(current);
    if (edited === this.marks) return current;
    if (edited.length !== this.marks.length) {
      throw codeError('line_endings_changed', 'The document changed during save. Save the current version again.');
    }
    const result = Buffer.allocUnsafe((current.length + edited.length) * 2);
    let line = 0, offset = 0;
    for (let i = 0; i < current.length; i++) {
      let code = current.charCodeAt(i);
      if (code === LF || code === CR) {
        if (code === CR && current.charCodeAt(i + 1) === LF) i++;
        code = this.marks.charCodeAt(line++);
        if (code === BOTH) {
          result.writeUInt16LE(CR, offset);
          offset += 2;
          code = LF;
        }
      }
      result.writeUInt16LE(code, offset);
      offset += 2;
    }
    return result.toString('utf16le', 0, offset);
  }
}
