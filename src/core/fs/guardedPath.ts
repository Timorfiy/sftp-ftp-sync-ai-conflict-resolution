import { posix } from 'path';
import { codeError } from '../../access/storage';
import { beforeChange, changeConfirmed, changeRejected } from '../../access/trace';
import { withFileDispatch } from './dispatch';
import FileSystem, { FileStats, FileType } from './fileSystem';

export function missingFile(error: unknown): boolean {
  const code = (error as { code?: string | number })?.code;
  return code === 2 || code === 'ENOENT';
}

export async function statOrMissing(fs: FileSystem, name: string): Promise<FileStats | undefined> {
  try { return await fs.lstat(name); }
  catch (error) {
    if (missingFile(error)) return undefined;
    throw error;
  }
}

/** No realpath shortcut: an ancestor link inside the permitted root is still a link. */
export async function inspectPath(
  fs: FileSystem, name: string, type?: FileType, guard?: () => void, onMissing?: (path: string) => void
): Promise<FileStats | undefined> {
  if (!name || /[\p{Cc}\\]/u.test(name) || name.split('/').includes('..')) {
    throw codeError('unsafe_path', 'Expected an unambiguous server path.');
  }
  const parts = name.split('/').filter(p => p && p !== '.');
  let current = posix.isAbsolute(name) ? '/' : '.';
  let stat: FileStats | undefined;
  for (let i = 0; i < parts.length; i++) {
    guard?.();
    current = posix.join(current, parts[i]);
    stat = await statOrMissing(fs, current);
    if (!stat) {
      onMissing?.(current);
      return undefined;
    }
    if (stat.type === FileType.SymbolicLink || stat.type === FileType.Unknown || stat.target ||
        (i + 1 < parts.length && stat.type !== FileType.Directory)) {
      throw codeError('unsafe_path', 'Links, unknown entries and non-directory parents are not supported.');
    }
  }
  if (!parts.length) stat = await fs.lstat(current);
  if (type !== undefined && stat?.type !== type) {
    throw codeError('unsafe_path', 'The server object has an unexpected type.');
  }
  return stat;
}

export function assertChild(root: string, name: string): void {
  const relative = posix.relative(root, name);
  if (!relative || relative === '..' || relative.startsWith('../') ||
      posix.isAbsolute(name) !== posix.isAbsolute(root) || name.split('/').includes('..') ||
      /[\p{Cc}\\]/u.test(name)) {
    throw codeError('unsafe_path', 'Choose a path below the configured remote root.');
  }
}

export function serverRefused(error: unknown): boolean {
  const code = Number((error as {code?: unknown})?.code);
  return [2, 3, 4, 8, 450, 550, 553].includes(code);
}

export function unknownTransfer() {
  return codeError('outcome_unknown', 'The server may have changed. Compare the remote file before taking further action. Do not retry automatically.');
}

/** Record dispatch before a single mutation. Never replay if the reply is lost. */
export async function changeRemote(
  name: string, check: () => void, action: () => Promise<void>,
  options: { preflight?: () => Promise<void>; beforeDispatch?: () => void; verify?: () => Promise<void>; sha256?: string; backupId?: string } = {}
): Promise<void> {
  check();
  await beforeChange(name, options.sha256, options.backupId);
  let dispatched = false;
  let accepted = false;
  let refused: unknown;
  const checkDispatch = () => {
    try { check(); options.beforeDispatch?.(); }
    catch (error) { refused = error; throw error; }
  };
  try {
    check();
    if (options.preflight) { await options.preflight(); check(); }
    checkDispatch();
    dispatched = true;
    await withFileDispatch(checkDispatch, action);
    accepted = true;
    if (options.verify) {
      check();
      await options.verify();
    }
  } catch (error) {
    if (!dispatched || (!accepted && (refused || serverRefused(error)))) {
      await changeRejected(name);
      throw refused || error;
    }
    throw unknownTransfer();
  }
  await changeConfirmed(name, options.sha256);
}
