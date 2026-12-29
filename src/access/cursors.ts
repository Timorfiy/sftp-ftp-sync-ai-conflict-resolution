import { codeError } from './storage';

let count = 0;

/** One shared ceiling for directory, search and database continuations. */
export function reserveCursor(): () => void {
  if (count >= 128) throw codeError('cursor_limit', 'Close a pending listing or wait for an older cursor to expire.');
  ++count;
  let released = false;
  return () => { if (!released) { released = true; --count; } };
}
