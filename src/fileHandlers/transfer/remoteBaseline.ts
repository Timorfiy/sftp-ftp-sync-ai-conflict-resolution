import type { Memento } from 'vscode';
import type { ServiceConfig } from '../../core/fileService';

export interface RemoteBaseline {
  mtime: number;
  size: number;
  savedAt: number;
  sha256?: string;
  previousPaths?: string[];
  movedSha256?: string;
  removed?: boolean;
}

const STORE_KEY = 'sftpNeo.remoteBaseline.v1';
const MAX_ENTRIES = 2000;

let workspaceState: Memento | undefined;
let writeQueue: Promise<void> = Promise.resolve();

export function initRemoteBaselineStore(state: Memento) {
  workspaceState = state;
}

function baselineKey(config: ServiceConfig, remoteFsPath: string): string {
  if (config.targetId) return JSON.stringify([config.targetId, remoteFsPath]);
  return [
    config.protocol,
    config.username,
    config.host,
    config.port,
    remoteFsPath,
  ].join('|');
}

function readStore(): Record<string, RemoteBaseline> {
  return workspaceState?.get<Record<string, RemoteBaseline>>(STORE_KEY, {}) || {};
}

export async function getRemoteBaseline(
  config: ServiceConfig,
  remoteFsPath: string
): Promise<RemoteBaseline | undefined> {
  await writeQueue;
  const baseline = readStore()[baselineKey(config, remoteFsPath)];
  return baseline?.removed ? undefined : baseline;
}

export async function wasRemoteRemoved(config: ServiceConfig, remoteFsPath: string): Promise<boolean> {
  await writeQueue;
  return !!readStore()[baselineKey(config, remoteFsPath)]?.removed;
}

type Metadata = Pick<RemoteBaseline, 'mtime' | 'size' | 'sha256'>;
export function recordRemoteBaseline(
  config: ServiceConfig,
  remoteFsPath: string,
  metadata: Metadata
): Promise<void> {
  return updateBaselines(store => {
    const key = baselineKey(config, remoteFsPath);
    store[key] = { mtime: metadata.mtime, size: metadata.size, sha256: metadata.sha256,
      previousPaths: store[key]?.previousPaths, movedSha256: store[key]?.movedSha256, savedAt: Date.now() };
  });
}

/** Retire the source and install the verified destination in one memento update. */
export function recordRemoteChange(
  config: ServiceConfig, source: string, destination?: { path: string; metadata: Metadata }
): Promise<void> {
  return updateBaselines(store => {
    const key = baselineKey(config, source);
    const savedAt = Date.now();
    if (destination) {
      const { path, metadata } = destination;
      const history = store[key]?.previousPaths || [];
      store[baselineKey(config, path)] = {
        mtime: metadata.mtime, size: metadata.size, sha256: metadata.sha256, movedSha256: metadata.sha256, savedAt,
        previousPaths: [source, ...history.filter(name => name !== source && name !== path)].slice(0, 32),
      };
    }
    store[key] = { removed: true, mtime: 0, size: 0, savedAt };
  });
}

function updateBaselines(change: (store: Record<string, RemoteBaseline>) => void): Promise<void> {
  if (!workspaceState) {
    return Promise.resolve();
  }

  const write = async () => {
    const store = { ...readStore() };
    change(store);

    const keys = Object.keys(store);
    if (keys.length > MAX_ENTRIES) {
      keys
        .sort((a, b) => store[a].savedAt - store[b].savedAt)
        .slice(0, keys.length - MAX_ENTRIES)
        .forEach(key => delete store[key]);
    }

    await workspaceState!.update(STORE_KEY, store);
  };

  const result = writeQueue.then(write);
  writeQueue = result.catch(() => undefined);
  return result;
}
