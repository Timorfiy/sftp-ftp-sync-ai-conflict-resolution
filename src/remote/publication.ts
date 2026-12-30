import { posix } from 'path';
import type { Project } from '../access/project';
import { reservePaths } from '../access/locks';
import { codeError } from '../access/storage';
import { beforeChange, changeConfirmed, changeRejected, currentTrace } from '../access/trace';
import {
  BackupContext, checkBackupLocation, CopyOutcome, prepareBackup, PreparedBackup, recordBackupChange, recordBackupCreation,
  protectRestoreSource, requireManagedBackup,
} from '../core/backup';
import { FileType, FileStats } from '../core/fs/fileSystem';
import { changeRemote, inspectPath, serverRefused, unknownTransfer } from '../core/fs/guardedPath';
import { withFileDispatch } from '../core/fs/dispatch';
import { stageReceipt } from './cleanup';
import { invalidateDirectory } from './directory';
import type { WriteOptions, WritePlan, WriteResult, WriteSource } from './files';
import { prepareSource, receive, sameAttributes, send, Source } from './io';
import { RemoteSession, stale, unavailable } from './session';

type Replacement = WritePlan['replacement'];
interface Move { to: string; fromRevision: string; toRevision: string; time: number }
const moves = new WeakMap<Project, Map<string, Move>>();

function warn(code: string) {
  const operation = currentTrace();
  if (operation) operation.entry.warning = code;
}
function targetTaken(): never {
  throw codeError('target_exists', 'The destination already exists. Choose a free name or review the current version.');
}
function unsupported(): never {
  throw codeError('safe_commit_unsupported', 'Safe replacement is unavailable. Review the private staging directory and Direct Overwrite settings.');
}
function backupUnavailable(): never {
  throw codeError('backup_unavailable', 'The required backup could not be verified. No file was replaced or deleted.');
}
function verificationFailed(): never {
  throw codeError('verification_failed', 'The server accepted the change, but verification disagreed. Compare the actual server bytes before continuing.');
}
function changedMethod(): never {
  throw codeError('replacement_changed', 'The replacement method changed. Review the operation again.');
}
function invalidate(session: RemoteSession, file: string) {
  invalidateDirectory(session.project, posix.dirname(file));
  const history = moves.get(session.project);
  if (!history) return;
  for (const [source, row] of history) if (source === file || row.to === file) history.delete(source);
}
function address(session: RemoteSession): BackupContext {
  return {
    config: { ...session.config, assertCurrent: session.check }, remoteMode: true,
    remoteFs: session.fs, localBasePath: session.project.service.baseDir,
  };
}
function required(session: RemoteSession, deleting = false) {
  const options = session.config.backup;
  return !!(options?.enabled && options.versions > 0 && (!deleting || options.onDelete));
}

async function protect(session: RemoteSession, file: string, hash: string, deleting = false) {
  if (!required(session, deleting)) return;
  const release = session.reserveHandle();
  try {
    const copy = await prepareBackup(address(session), session.absolute(file), {
      expectedSha256: hash, deleting, restoreId: session.options.restoreId,
    });
    if (!copy) return backupUnavailable();
    return copy;
  } catch (error) {
    session.check();
    if (error.code === 'stale_revision') return stale();
    return backupUnavailable();
  } finally { release(); }
}

async function replacement(session: RemoteSession, file: string, stat: FileStats): Promise<'safe' | 'direct'> {
  session.check();
  if (stat.specialMode) throw codeError('attributes_unsupported', 'The original has special permission bits that cannot be preserved.');
  const folder = session.config.privateStageDirectory;
  const remote = session.fs;
  if (session.project.config.privateStageDirectory !== folder) return changedMethod();
  if (folder && remote.supportsAtomicReplacement() !== false) {
    if (!posix.isAbsolute(folder) || posix.relative(session.config.remotePath, folder).split('/')[0] !== '..') return changedMethod();
    const stage = await inspectPath(remote, folder, FileType.Directory, session.check);
    if (!stage || (stage.mode & 0o077) || (stage.mode & 0o700) !== 0o700) {
      session.observe('safeReplace', 'unknown');
      throw codeError('private_stage_required', 'Verify the private staging directory, ownership and permissions.');
    }
    const source = await remote.fileSystemId(folder);
    const target = await remote.fileSystemId(posix.dirname(session.absolute(file)));
    session.check();
    if (source === undefined || target === undefined || remote.supportsAtomicReplacement() !== true) {
      session.observe('safeReplace', 'unknown');
      throw codeError('safe_commit_unknown', 'The server could not confirm atomic replacement on the same filesystem.');
    }
    if (source === target) {
      if (stat.uid === undefined || stat.gid === undefined) {
        throw codeError('attributes_unsupported', 'The server did not report the original owner and group.');
      }
      session.observe('safeReplace');
      return 'safe';
    }
  }
  session.observe('safeReplace', 'unavailable');
  if (session.project.policy.directOverwrite) return 'direct';
  return unsupported();
}

async function checkIntent(session: RemoteSession, file: string, options: WriteOptions) {
  if (!['create', 'replace'].includes(options.mode) ||
      (options.mode === 'create' ? options.expectedRevision !== undefined : options.createParents)) {
    throw codeError('invalid_request', 'Choose create with a free name or replace with an existing revision.');
  }
  const create = options.mode === 'create';
  if (create) session.require(file, 'create');
  else session.require(file, 'read', 'write');
  const expected = create ? undefined : session.expected(file, options.expectedRevision);
  const { stat, missing } = await session.inspect(file);
  if (create && stat) return targetTaken();
  if (!create && (!stat || stat.type !== FileType.File)) return stale();
  if (missing.length && !options.createParents) throw codeError('parent_missing', 'Create the missing parent folders first.');
  for (const parent of missing) session.require(parent, 'createParents');
  return { stat, missing, expected };
}

export async function writePlan(session: RemoteSession, file: string, options: WriteOptions): Promise<WritePlan> {
  const { stat, expected, missing } = await checkIntent(session, file, options);
  if (stat && (await session.hash(file, stat, true)) !== expected) return stale();
  const method = stat ? await replacement(session, file, stat) : 'create';
  if (options.expectedReplacement && options.expectedReplacement !== method) return changedMethod();
  const backupRequired = !!stat && required(session);
  if (backupRequired) {
    try { await checkBackupLocation(address(session)); }
    catch { session.check(); return backupUnavailable(); }
  }
  session.check();
  return { replacement: method, directoriesNeeded: missing, backupRequired };
}

async function createParents(session: RemoteSession, missing: string[], created: string[]) {
  for (const directory of missing) {
    session.require(directory, 'createParents');
    const before = await session.inspect(directory);
    if (before.stat?.type === FileType.Directory) continue;
    if (before.stat || before.missing.length) return targetTaken();
    const name = session.absolute(directory);
    await changeRemote(name, session.check, () => session.fs.mkdir(name), {
      verify: async () => { await session.directory(directory); },
    });
    created.push(directory);
    invalidateDirectory(session.project, posix.dirname(directory));
  }
}

async function verifyOriginal(session: RemoteSession, file: string, before: FileStats, hash: string) {
  const { stat } = await session.inspect(file);
  if (!stat || !sameAttributes(stat, before) || stat.size !== before.size ||
      await session.hash(file, stat) !== hash) return stale();
  session.check();
}

async function writeBytes(
  session: RemoteSession, destination: string, source: Source, method: Replacement, previous: FileStats | undefined,
  opened: () => void | Promise<void>
) {
  const release = session.reserveHandle();
  const remote = session.fs;
  const mode = method === 'safe' ? 0o600 : parseInt(String(session.config.filePerm ?? 644), 8);
  try {
    session.check();
    const fd = await withFileDispatch(session.check, () => method === 'direct'
      ? remote.openExisting(destination) : remote.open(destination, 'wx', mode));
    try {
      await opened();
      await send(session, fd, source);
      if (method === 'safe') {
        try { await remote.preserveAttributes(fd, previous!); }
        catch {
          session.check();
          throw codeError('attributes_unsupported', 'The server could not preserve the owner, group or mode. The original is unchanged.');
        }
      }
      const after = await remote.fstat(fd);
      if (after.type !== FileType.File || after.size !== source.size ||
          (previous ? !sameAttributes(after, previous) : !!(after.mode & ~mode))) return verificationFailed();
    } finally { await remote.close(fd); }
  } finally { release(); }
}

async function verifyBytes(session: RemoteSession, name: string, sha256: string, mode?: FileStats) {
  const stat = await inspectPath(session.fs, name, FileType.File, session.check);
  if (!stat || (mode && !sameAttributes(mode, stat)) || (await receive(session, name, stat)).sha256 !== sha256) {
    return verificationFailed();
  }
  session.check();
  return stat;
}

async function publish(
  session: RemoteSession, file: string, source: Source, before: FileStats | undefined,
  method: Replacement, expected: string | undefined, copy: PreparedBackup | undefined
) {
  const destination = session.absolute(file);
  let stage: ReturnType<typeof stageReceipt> | undefined;
  let stageOpened = false;
  let sent = false;
  let wrote = false;
  let outcome: CopyOutcome = 'unchanged';
  try {
    if (method === 'safe') stage = stageReceipt(session, source.sha256, source.size);
    if (stage) {
      // Write the receipt only for a successfully acquired exclusive handle.
      await writeBytes(session, stage.path, source, method, before, async () => {
        stageOpened = true;
        await stage!.remember();
      });
      await verifyBytes(session, stage.path, source.sha256, before);
    }
    await source.check();
    await beforeChange(destination, source.sha256, copy?.id);
    try {
      if (before) {
        session.require(file, 'read', 'write');
        if (await replacement(session, file, before) !== method) return changedMethod();
        await verifyOriginal(session, file, before, expected!);
      } else {
        session.require(file, 'create');
        const live = await session.inspect(file);
        if (live.stat) return targetTaken();
        if (live.missing.length) return unavailable();
      }
      await source.check();
      session.check();
      sent = true;
      if (stage) {
        await withFileDispatch(session.check, () => session.fs.renameAtomic(stage!.path, destination));
        wrote = true;
      } else {
        await writeBytes(session, destination, source, method, before, () => { wrote = true; });
      }
      invalidate(session, file);
      await verifyBytes(session, destination, source.sha256, before);
      outcome = 'confirmed';
      await changeConfirmed(destination, source.sha256);
    } catch (error) {
      if (!sent || (!wrote && (serverRefused(error) ||
          ['file_handle_limit','dirty_remote_buffer','invalid_source','target_changed','file_access_denied'].includes(error.code)))) {
        await changeRejected(destination);
        if (sent && error.code === 3) session.observe(method === 'safe' ? 'safeReplace' : method === 'direct' ? 'directReplace' : 'create', 'unavailable');
        if (sent && method === 'direct' && error.code === 2) return stale();
        if (sent && method === 'create' && error.code === 4 && (await session.inspect(file)).stat) return targetTaken();
        throw error;
      }
      outcome = 'unknown';
      if (error.code === 'verification_failed') throw error;
      throw unknownTransfer();
    }
  } finally {
    if (stage) {
      if ((!stageOpened && !sent) || outcome === 'confirmed') await stage.forget();
      else if (outcome === 'unchanged' && stageOpened) {
        try {
          session.check();
          await verifyBytes(session, stage.path, source.sha256);
          await session.fs.unlink(stage.path);
          await stage.forget();
        } catch { warn('staging_cleanup_pending'); }
      }
      stage.release();
    }
    await copy?.finish(outcome).catch(() => warn('backup_cleanup_pending'));
  }
}

export async function commitFile(
  session: RemoteSession, file: string, input: WriteSource, options: WriteOptions
): Promise<WriteResult> {
  const name = session.absolute(file);
  const release = reservePaths(session.config, [name]);
  const created: string[] = [];
  let source: Source | undefined;
  try {
    const { stat, missing, expected } = await checkIntent(session, file, options);
    if (missing.length) release.include(session.absolute(missing[0]));
    if (session.options.restoreId) {
      const { copy } = await requireManagedBackup(address(session), name, session.options.restoreId);
      if (stat && copy.history.deleted) return targetTaken();
      if (Buffer.isBuffer(input) || copy.sha256 !== input.sha256) return backupUnavailable();
    }
    source = await prepareSource(session, input);
    if (stat && source.sha256 === expected) {
      await verifyOriginal(session, file, stat, expected);
      return { status: 'unchanged', revision: options.expectedRevision!, sha256: expected, backupCreated: false };
    }
    const method = stat ? await replacement(session, file, stat) : 'create';
    if (options.expectedReplacement && options.expectedReplacement !== method) return changedMethod();
    if (stat && method === 'safe' && !required(session) && await session.hash(file, stat, true) !== expected) return stale();
    await createParents(session, missing, created);
    const copy = expected ? await protect(session, file, expected) : undefined;
    const protection = !copy && session.options.restoreId
      ? await protectRestoreSource(address(session), name, session.options.restoreId, source.sha256)
      : copy;
    await publish(session, file, source, stat, method, expected, protection);
    session.observe(method === 'safe' ? 'safeReplace' : method === 'direct' ? 'directReplace' : 'create');
    if (session.options.restoreId) session.observe('restore');
    if (!stat) await recordBackupCreation(session.config, name).catch(() => warn('backup_history_failed'));
    return {
      status: stat ? 'updated' : 'created', revision: session.revision(file, source.sha256),
      sha256: source.sha256, backupCreated: !!copy, replacement: method, directoriesCreated: created,
    };
  } catch (error) {
    if (created.length) Object.assign(error, { directoriesCreated: created });
    throw error;
  } finally {
    if (source) await source.close().catch(() => warn('local_close_failed'));
    release();
  }
}

export async function removeFile(session: RemoteSession, file: string, revision: string) {
  session.require(file, 'read', 'delete');
  const expected = session.expected(file, revision);
  const name = session.absolute(file);
  const release = reservePaths(session.config, [name]);
  let copy: PreparedBackup | undefined;
  let outcome: CopyOutcome = 'unchanged';
  try {
    const { stat } = await session.inspect(file);
    if (!stat) return { status: 'notFound' as const, backupCreated: false };
    if (stat.type !== FileType.File) throw codeError('not_file', 'Only regular files can be deleted.');
    copy = await protect(session, file, expected, true);
    await changeRemote(name, session.check, () => session.fs.unlink(name), {
      sha256: expected, backupId: copy?.id,
      preflight: async () => { await verifyOriginal(session, file, stat, expected); },
      verify: async () => { if ((await session.inspect(file)).stat) return verificationFailed(); },
    });
    outcome = 'confirmed';
    invalidate(session, file);
    await recordBackupChange(session.config, name).catch(() => warn('backup_history_failed'));
    session.observe('delete');
    return { status: 'deleted' as const, backupCreated: !!copy };
  } catch (error) {
    if (error.code === 'outcome_unknown') outcome = 'unknown';
    if (error.code === 3) session.observe('delete', 'unavailable');
    throw error;
  } finally {
    await copy?.finish(outcome).catch(() => warn('backup_cleanup_pending'));
    release();
  }
}

export async function alreadyMoved(session: RemoteSession, from: string, to: string, revision: string): Promise<boolean> {
  const action = posix.dirname(from) === posix.dirname(to) ? 'rename' : 'move';
  session.require(from, 'read', action);
  session.require(to, 'read', action);
  const expected = session.expected(from, revision);
  const known = moves.get(session.project)?.get(from);
  if (!known || known.to !== to || known.fromRevision !== revision || Date.now() - known.time >= 600000 ||
      known.toRevision !== session.revision(to, expected)) return false;
  if ((await session.inspect(from)).stat) return false;
  const { stat } = await session.inspect(to);
  return !!stat && stat.type === FileType.File && await session.hash(to, stat) === expected;
}

export async function moveFile(session: RemoteSession, from: string, to: string, revision: string) {
  const right = posix.dirname(from) === posix.dirname(to) ? 'rename' : 'move';
  session.require(from, 'read', right);
  session.require(to, right);
  if (from === to || from.startsWith(to + '/') || to.startsWith(from + '/')) {
    throw codeError('invalid_path', 'Use two distinct file paths without a parent overlap.');
  }
  const sha256 = session.expected(from, revision);
  const src = session.absolute(from);
  const dest = session.absolute(to);
  const release = reservePaths(session.config, [src, dest]);
  const created: string[] = [];
  try {
    const original = (await session.inspect(from)).stat;
    const target = await session.inspect(to);
    const history = moves.get(session.project) || new Map<string, Move>();
    if (target.stat) {
      if (!original && await alreadyMoved(session, from, to, revision)) {
        return { status: 'alreadyMoved' as const, revision: session.revision(to, sha256), sha256, directoriesCreated: created };
      }
      return targetTaken();
    }
    if (!original) return unavailable();
    if (original.type !== FileType.File) throw codeError('not_file', 'Select a regular file to move.');
    if (target.missing.length) {
      release.include(session.absolute(target.missing[0]));
      if (await session.hash(from, original) !== sha256) return stale();
      await createParents(session, target.missing, created);
    }
    await changeRemote(src, session.check, () => session.fs.rename(src, dest), {
      sha256,
      preflight: async () => {
        await verifyOriginal(session, from, original, sha256);
        const next = await session.inspect(to);
        if (next.stat) return targetTaken();
        if (next.missing.length) return unavailable();
      },
      verify: async () => {
        if ((await session.inspect(from)).stat) return verificationFailed();
        await verifyBytes(session, dest, sha256, original);
      },
    });
    invalidate(session, from);
    invalidate(session, to);
    const newRevision = session.revision(to, sha256);
    if (history.size >= 256) history.delete(history.keys().next().value!);
    history.set(from, { to, fromRevision: revision, toRevision: newRevision, time: Date.now() });
    moves.set(session.project, history);
    await recordBackupChange(session.config, src, dest).catch(() => warn('backup_history_failed'));
    session.observe('move');
    return { status: 'moved' as const, revision: newRevision, sha256, directoriesCreated: created };
  } catch (error) {
    if (created.length) Object.assign(error, { directoriesCreated: created });
    if (error.code === 3) session.observe('move', 'unavailable');
    throw error;
  } finally { release(); }
}
