import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import * as sshConfig from 'ssh-config';
import app from '../app';
import logger from '../logger';
import { getUserSetting, showWarningMessage } from '../host';
import { registerActivityCancellation, currentActivity } from '../modules/activity';
import { replaceHomePath, resolvePath } from '../helper';
import {
  createCredentialEndpoint,
  CredentialMigrationCandidate,
  getCredential,
} from '../modules/secrets';
import { SETTING_KEY_REMOTE, EXTENSION_NAME } from '../constants';
import upath from './upath';
import Ignore from './ignore';
import { FileSystem } from './fs';
import Scheduler from './scheduler';
import { createRemoteIfNoneExist, removeRemoteFs } from './remoteFs';
import { localPathContains } from '../helper/localPaths';
import TransferTask from './transferTask';
import {
  TransferBatchFailure,
  TransferOperation,
  TransferOperationResult,
} from './transferOperation';
import { TypedFailure } from '../errors/actionable';
import localFs from './localFs';
import { isConflictStatePath } from '../fileHandlers/transfer/conflictStateIsolation';

type Omit<T, U> = Pick<T, Exclude<keyof T, U>>;

interface Root {
  name: string;
  context: string;
  watcher: WatcherConfig;
  defaultProfile: string;
}

interface Host {
  networkInterface?: string | null;
  host: string;
  port: number;
  username: string;
  password: string;
  remotePath: string;
  connectTimeout: number;
}

interface ServiceOption {
  protocol: string;
  remote?: string;
  uploadOnSave: boolean;
  conflictCheck: boolean;
  useTempFile: boolean;
  openSsh: boolean;
  downloadOnOpen: boolean | 'confirm';
  filePerm?: number;
  dirPerm?: number;
  syncOption: {
    delete: boolean;
    skipCreate: boolean;
    ignoreExisting: boolean;
    update: boolean;
  };
  backup: BackupConfig;
  ignore: string[];
  ignoreFile: string;
  remoteExplorer: {
    filesExclude?: string[];
    order: number;
    enableDragAndDrop?: boolean;
  };
  remoteTimeOffsetInHours: number;
  limitOpenFilesOnRemote: number | true;
}

interface WatcherConfig {
  files: false | string;
  autoUpload: boolean;
  autoDelete: boolean;
  autoRename: boolean;
}

export interface BackupConfig {
  enabled: boolean;
  location?: 'local' | 'remote';
  folder: string;
  versions: number;
  onDelete: boolean;
}

interface SftpOption {
  // sftp
  agent?: string;
  privateKeyPath?: string;
  passphrase: string | true;
  interactiveAuth: boolean | string[];
  algorithms: any;
  sshConfigPath?: string;
  concurrency: number;
  sshCustomParams?: string;
  hop: (Host & SftpOption)[] | (Host & SftpOption);
}

interface FtpOption {
  secure: boolean | 'control' | 'implicit';
  secureOptions: any;
  ftpKeepAliveInterval?: number;
  ftpReconnectAttempts?: number;
}

export interface FileServiceConfig
  extends Root,
    Host,
    ServiceOption,
    SftpOption,
    FtpOption {
  profiles?: {
    [x: string]: FileServiceConfig;
  };
}

export interface ServiceConfig
  extends Root,
    Host,
    Omit<ServiceOption, 'ignore'>,
    SftpOption,
    FtpOption {
  ignore?: ((fsPath: string) => boolean) | null;
  hooks?: {
    preUpload?: string;
    postUpload?: string;
    preDownload?: string;
    postDownload?: string;
    preSync?: string;
    postSync?: string;
  };
}

export interface WatcherService {
  create(
    watcherBase: string,
    watcherConfig: WatcherConfig,
    ignore?: (fsPath: string) => boolean
  ): any;
  dispose(watcherBase: string): void;
}

interface TransferScheduler {
  // readonly _scheduler: Scheduler;
  size: number;
  add(x: TransferTask): void;
  run(): Promise<TransferOperationResult>;
  stop(): void;
  readonly operation: TransferOperation;
}

function hasBlockingTransferOutcome(result: TransferOperationResult): boolean {
  return (
    result.failed > 0 ||
    result.cancelled > 0 ||
    result.notStarted > 0
  );
}

type ConfigValidator = (x: any) => { message: string } | null | undefined;

const DEFAULT_SSHCONFIG_FILE = '~/.ssh/config';

function filesIgnoredFromConfig(config: FileServiceConfig): string[] {
  const cache = app.fsCache;
  const ignore: string[] =
    config.ignore && config.ignore.length ? config.ignore : [];

  // Auto-exclude system files that FTP servers often reject (e.g. cPanel quota file).
  const systemFiles = ['**/.ftpquota'];
  systemFiles.forEach(pattern => {
    if (ignore.indexOf(pattern) === -1) {
      ignore.push(pattern);
    }
  });

  // Always exclude .vscode, regardless of user config: it commonly holds
  // sftp.json (server host/credentials), and bots actively probe the web
  // for /.vscode/sftp.json, so this stays non-optional.
  const securityPatterns = ['.vscode'];
  securityPatterns.forEach(pattern => {
    if (ignore.indexOf(pattern) === -1) {
      ignore.push(pattern);
    }
  });

  // Auto-exclude backup folder from sync operations.
  if (config.backup && config.backup.enabled && config.backup.versions > 0 && config.backup.folder) {
    const backupPattern = config.backup.folder.endsWith('/')
      ? `${config.backup.folder}**`
      : `${config.backup.folder}/**`;
    if (ignore.indexOf(backupPattern) === -1) {
      ignore.push(backupPattern);
    }
  }

  const ignoreFile = config.ignoreFile;
  if (!ignoreFile) {
    return ignore;
  }

  let ignoreFromFile;
  if (cache.has(ignoreFile)) {
    ignoreFromFile = cache.get(ignoreFile);
  } else if (fs.existsSync(ignoreFile)) {
    ignoreFromFile = fs.readFileSync(ignoreFile).toString();
    cache.set(ignoreFile, ignoreFromFile);
  } else {
    throw new TypedFailure(
      'configuration.invalid',
      `File ${ignoreFile} not found. Check your config of "ignoreFile".`,
      { openConfig: true }
    );
  }

  return ignore.concat(ignoreFromFile.split(/\r?\n/g));
}

function getHostInfo(config) {
  const ignoreOptions = [
    'name',
    'remotePath',
    'uploadOnSave',
    'conflictCheck',
    'useTempFile',
    'openSsh',
    'downloadOnOpen',
    'ignore',
    'ignoreFile',
    'watcher',
    'concurrency',
    'syncOption',
    'sshConfigPath',
  ];

  return Object.keys(config).reduce((obj, key) => {
    if (ignoreOptions.indexOf(key) === -1) {
      obj[key] = config[key];
    }
    return obj;
  }, {});
}

export async function prepareRemoteConnectionOption(
  config: ServiceConfig,
  workspace: string,
  unattended = false
): Promise<any> {
  const hostInfo = getHostInfo(config) as any;
  const credentialEndpoint = createCredentialEndpoint(hostInfo);
  const passwordIsPlaintext =
    typeof hostInfo.password === 'string' &&
    hostInfo.password.length > 0 &&
    hostInfo.password !== 'secretStorage' &&
    hostInfo.password !== 'prompt';

  if (passwordIsPlaintext) {
    const extConfig = getUserSetting(EXTENSION_NAME);
    if (!unattended && !extConfig.get<boolean>('suppressPlaintextPasswordWarning', false)) {
      const result = await showWarningMessage(
        'Security warning: this endpoint has a plaintext password in sftp.json. ' +
        `Use \`"password": null\` and store credentials via "SFTP: Delete Saved Password" / Secret Storage instead.`,
        "Don't show again"
      );
      if (result === "Don't show again") {
        await extConfig.update('suppressPlaintextPasswordWarning', true, true);
      }
    }
  } else {
    hostInfo.password =
      (await getCredential(credentialEndpoint, 'password')) || undefined;
  }

  hostInfo.workspace = workspace;

  const passphraseIsPlaintext =
    typeof hostInfo.passphrase === 'string' &&
    hostInfo.passphrase.length > 0 &&
    hostInfo.passphrase !== 'secretStorage' &&
    hostInfo.passphrase !== 'prompt';

  if (!passphraseIsPlaintext) {
    const stored = await getCredential(credentialEndpoint, 'passphrase');
    if (stored) {
      hostInfo.passphrase = stored;
    }
  }

  return hostInfo;
}

function chooseDefaultPort(protocol) {
  return protocol === 'ftp' ? 21 : 22;
}

function setConfigValue(config, key, value) {
  if (config[key] === undefined) {
    if (key === 'port') {
      config[key] = parseInt(value, 10);
    } else {
      config[key] = value;
    }
  }
}

function getDirectiveValue(line: any): string | undefined {
  const value = line.value;
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && value.length > 0) {
    return value[0].val;
  }
  return undefined;
}

function mergeConfigWithExternalRefer(
  config: FileServiceConfig
): FileServiceConfig {
  const copyed = Object.assign({}, config);

  if (config.remote) {
    const remoteMap = getUserSetting(SETTING_KEY_REMOTE);
    const remote = remoteMap.get<Record<string, any>>(config.remote);
    if (!remote) {
      throw new TypedFailure(
        'configuration.invalid',
        `Cannot find the configured remote reference "${config.remote}".`,
        { openConfig: true }
      );
    }
    const remoteKeyMapping = new Map([['scheme', 'protocol']]);

    const remoteKeyIgnored = new Map([['rootPath', 1]]);

    Object.keys(remote).forEach(key => {
      if (remoteKeyIgnored.has(key)) {
        return;
      }

      const targetKey = remoteKeyMapping.has(key)
        ? remoteKeyMapping.get(key)
        : key;
      setConfigValue(copyed, targetKey, remote[key]);
    });
  }

  if (config.protocol !== 'sftp') {
    return copyed;
  }

  const sshConfigPath = replaceHomePath(
    config.sshConfigPath || DEFAULT_SSHCONFIG_FILE
  );

  const cache = app.fsCache;
  let sshConfigContent;
  if (cache.has(sshConfigPath)) {
    sshConfigContent = cache.get(sshConfigPath);
  } else {
    try {
      sshConfigContent = fs.readFileSync(sshConfigPath, 'utf8');
    } catch (error) {
      logger.warn(error.message, `load ${sshConfigPath} failed`);
      sshConfigContent = '';
    }
    cache.set(sshConfigPath, sshConfigContent);
  }

  if (!sshConfigContent) {
    return copyed;
  }

  const parsedSSHConfig = sshConfig.parse(sshConfigContent);
  const section = parsedSSHConfig.find({
    Host: copyed.host,
  });

  if (!section) {
    return copyed;
  }

  const mapping = new Map([
    ['hostname', 'host'],
    ['port', 'port'],
    ['user', 'username'],
    ['identityfile', 'privateKeyPath'],
    ['serveraliveinterval', 'keepalive'],
    ['connecttimeout', 'connTimeout'],
  ]);

  (section as any).config.forEach(line => {
    const param = (line as any).param;
    if (!param) {
      return;
    }

    const key = mapping.get(param.toLowerCase());

    if (key !== undefined) {
      const value = getDirectiveValue(line as any);
      if (value !== undefined) {
        if (key === 'host') {
          copyed[key] = value;
        } else if (key === 'keepalive') {
          // ServerAliveInterval in ssh_config is seconds; convert to milliseconds.
          const ms = parseInt(value, 10) * 1000;
          setConfigValue(copyed, key, ms);
        } else {
          setConfigValue(copyed, key, value);
        }
      }
    }
  });

  // Bug introduced in pull request #69 : Fix ssh config resolution
  /* const parsedSSHConfig = sshConfig.parse(sshConfigContent);
  const computed = parsedSSHConfig.compute(copyed.host);

  const mapping = new Map([
    ['hostname', 'host'],
    ['port', 'port'],
    ['user', 'username'],
    ['serveraliveinterval', 'keepalive'],
    ['connecttimeout', 'connTimeout'],
  ]);

  Object.entries<any>(computed).forEach(([param, value]) => {
    if (param.toLowerCase() === 'identityfile') {
      setConfigValue(copyed, 'privateKeyPath', value[0]);
      return;
    }

    const key = mapping.get(param.toLowerCase());

    if (key !== undefined) {
      // don't need consider config priority, always set to the resolve host.
      if (key === 'host') {
        copyed[key] = value;
      } else {
        setConfigValue(copyed, key, value);
      }
    }
  }); */

  return copyed;
}

function getCompleteConfig(
  config: FileServiceConfig,
  workspace: string
): FileServiceConfig {
  const mergedConfig = mergeConfigWithExternalRefer(config);

  if (mergedConfig.agent && mergedConfig.privateKeyPath) {
    logger.warn(
      'Config Option Conflicted. You are specifing "agent" and "privateKey" at the same time, ' +
        'the later will be ignored.'
    );
  }

  // remove the './' part from a relative path
  mergedConfig.remotePath = upath.normalize(mergedConfig.remotePath);
  if (mergedConfig.privateKeyPath) {
    mergedConfig.privateKeyPath = resolvePath(
      workspace,
      mergedConfig.privateKeyPath
    );
  }

  if (mergedConfig.ignoreFile) {
    mergedConfig.ignoreFile = resolvePath(workspace, mergedConfig.ignoreFile);
  }

  // convert ingore config to ignore function
  if (mergedConfig.agent && mergedConfig.agent.startsWith('$')) {
    const evnVarName = mergedConfig.agent.slice(1);
    const val = process.env[evnVarName];
    if (!val) {
      throw new TypedFailure(
        'configuration.invalid',
        `Environment variable "${evnVarName}" configured for agent was not found.`,
        { openConfig: true }
      );
    }
    mergedConfig.agent = val;
  }

  return mergedConfig;
}

function mergeProfile(
  target: FileServiceConfig,
  source: FileServiceConfig
): FileServiceConfig {
  const res = Object.assign({}, target);
  delete res.profiles;

  const keys = Object.keys(source);
  for (const key of keys) {
    if (key === 'ignore') {
      res.ignore = res.ignore.concat(source.ignore);
    } else {
      res[key] = source[key];
    }
  }

  return res;
}

enum Event {
  QUEUED_TRANSFER = 'QUEUED_TRANSFER',
  BEFORE_TRANSFER = 'BEFORE_TRANSFER',
  AFTER_TRANSFER = 'AFTER_TRANSFER',
}

let id = 0;

export default class FileService {
  private _eventEmitter: EventEmitter = new EventEmitter();
  private _name: string;
  private _profiles: string[];
  private _pendingTransferTasks: Set<TransferTask> = new Set();
  private _transferSchedulers: TransferScheduler[] = [];
  private _config: FileServiceConfig;
  private _configValidator: ConfigValidator;
  private _watcherService: WatcherService = {
    create() {
      /* do nothing  */
    },
    dispose() {
      /* do nothing  */
    },
  };
  id: number;
  baseDir: string;
  workspace: string;

  constructor(baseDir: string, workspace: string, config: FileServiceConfig) {
    this.id = ++id;
    this.workspace = workspace;
    this.baseDir = baseDir;
    this._config = config;
    if (config.profiles) {
      this._profiles = Object.keys(config.profiles);
    }
  }

  get name(): string {
    return this._name ? this._name : '';
  }

  set name(name: string) {
    this._name = name;
  }

  setConfigValidator(configValidator: ConfigValidator) {
    this._configValidator = configValidator;
  }

  setWatcherService(watcherService: WatcherService) {
    if (this._watcherService) {
      this._disposeWatcher();
    }

    this._watcherService = watcherService;
    this._createWatcher();
  }

  /**
   * Rebuild the file watcher from the currently active profile.
   *
   * The watcher config is resolved through `getConfig`, so switching profiles
   * has no effect until the watcher is recreated.
   */
  reloadWatcher() {
    if (!this._watcherService) {
      return;
    }

    this._disposeWatcher();
    this._createWatcher();
  }

  getAvailableProfiles(): string[] {
    return this._profiles || [];
  }

  getConnectionLabel(profile: string | null = app.state.profile): string {
    if (profile) {
      return `Profile "${profile}"`;
    }

    const connectionName = this.name.trim();
    if (this.getAvailableProfiles().length > 0) {
      return connectionName
        ? `Base connection "${connectionName}"`
        : 'Base connection';
    }

    return connectionName
      ? `Connection "${connectionName}"`
      : 'Default connection';
  }

  getPendingTransferTasks(): TransferTask[] {
    return Array.from(this._pendingTransferTasks);
  }

  isTransferring() {
    return this._transferSchedulers.length > 0;
  }

  cancelTransferTasks() {
    // keep the order
    // 1, remove tasks not start
    this._transferSchedulers.forEach(transfer => transfer.stop());
    this._transferSchedulers.length = 0;

    // 2. cancel running task
    this._pendingTransferTasks.forEach(t => t.cancel());
    this._pendingTransferTasks.clear();
  }

  beforeTransfer(listener: (task: TransferTask) => void) {
    this._eventEmitter.on(Event.BEFORE_TRANSFER, listener);
  }

  queuedTransfer(listener: (task: TransferTask) => void) {
    this._eventEmitter.on(Event.QUEUED_TRANSFER, listener);
  }

  afterTransfer(listener: (err: Error | null, task: TransferTask) => void) {
    this._eventEmitter.on(Event.AFTER_TRANSFER, listener);
  }

  createTransferScheduler(
    concurrency,
    operation: TransferOperation = new TransferOperation()
  ): TransferScheduler {
    // eslint-disable-next-line @typescript-eslint/no-this-alias -- captured for use inside the scheduler closures below
    const fileService = this;
    const scheduler = new Scheduler({
      autoStart: false,
      concurrency,
    });
    scheduler.onTaskStart(task => {
      operation.start(task as TransferTask);
      this._pendingTransferTasks.add(task as TransferTask);
      this._eventEmitter.emit(Event.BEFORE_TRANSFER, task);
    });
    scheduler.onTaskDone((err, task) => {
      operation.finish(task as TransferTask, err);
      this._pendingTransferTasks.delete(task as TransferTask);
      this._eventEmitter.emit(Event.AFTER_TRANSFER, err, task);
    });

    let runningPromise: Promise<TransferOperationResult> | null = null;
    let isStopped: boolean = false;
    let firstError: unknown;
    scheduler.onTaskDone(error => {
      if (error && firstError === undefined) {
        firstError = error;
      }
    });
    const transferScheduler: TransferScheduler = {
      operation,
      get size() {
        return scheduler.size;
      },
      stop() {
        isStopped = true;
        for (const queued of scheduler.drain()) {
          const task = queued as TransferTask;
          operation.cancelQueued(task);
          fileService._eventEmitter.emit(Event.AFTER_TRANSFER, null, task);
        }
        if (scheduler.pendingCount <= 0) {
          fileService._removeScheduler(transferScheduler);
        }
      },
      add(task: TransferTask) {
        if (isStopped) {
          operation.markNotStarted(task);
          return;
        }

        operation.add(task);
        fileService._eventEmitter.emit(Event.QUEUED_TRANSFER, task);
        scheduler.add(task);
      },
      run() {
        if (currentActivity()?.group?.cancelRequested) transferScheduler.stop();
        if (isStopped) {
          const result = operation.result();
          return hasBlockingTransferOutcome(result)
            ? Promise.reject(new TransferBatchFailure(result, firstError))
            : Promise.resolve(result);
        }

        if (scheduler.size <= 0) {
          fileService._removeScheduler(transferScheduler);
          const result = operation.result();
          return hasBlockingTransferOutcome(result)
            ? Promise.reject(new TransferBatchFailure(result, firstError))
            : Promise.resolve(result);
        }

        if (!runningPromise) {
          runningPromise = new Promise((resolve, reject) => {
            scheduler.onIdle(() => {
              runningPromise = null;
              fileService._removeScheduler(transferScheduler);
              const result = operation.result();
              if (hasBlockingTransferOutcome(result)) {
                reject(new TransferBatchFailure(result, firstError));
              } else {
                resolve(result);
              }
            });
            scheduler.start();
          });
        }
        return runningPromise;
      },
    };
    fileService._storeScheduler(transferScheduler);
    const releaseCancellation = registerActivityCancellation(() => transferScheduler.stop());
    scheduler.onIdle(releaseCancellation);

    return transferScheduler;
  }

  getLocalFileSystem(): FileSystem {
    return localFs;
  }

  async getRemoteFileSystem(config: ServiceConfig, unattended = false): Promise<FileSystem> {
    const hostInfo = await prepareRemoteConnectionOption(config, this.workspace, unattended);
    return unattended ? createRemoteIfNoneExist(hostInfo, true) : createRemoteIfNoneExist(hostInfo);
  }

  clearRemoteFileSystem(config: ServiceConfig): void {
    const hostInfo = getHostInfo(config) as any;
    hostInfo.workspace = this.workspace;
    removeRemoteFs(hostInfo);
  }

  getConfig(useProfile = app.state.profile): ServiceConfig {
    let config = this._config;
    const hasProfile =
      config.profiles && Object.keys(config.profiles).length > 0;
    if (hasProfile && useProfile) {
      logger.info(`Using profile: ${useProfile}`);
      const profile = config.profiles![useProfile];
      if (!profile) {
        throw new TypedFailure(
          'configuration.invalid',
          `Unkown Profile "${useProfile}".` +
            ' Please check your profile setting.' +
            ' You can set a profile by running command `SFTP: Set Profile`.',
          { openConfig: true }
        );
      }
      config = mergeProfile(config, profile);
    }

    const completeConfig = getCompleteConfig(config, this.workspace);
    const error =
      this._configValidator && this._configValidator(completeConfig);
    if (error) {
      let errorMsg = `Config validation fail: ${error.message}.`;
      // tslint:disable-next-line triple-equals
      if (hasProfile && app.state.profile == null) {
        errorMsg += ' You might want to set a profile first.';
      }
      throw new TypedFailure(
        'configuration.invalid',
        errorMsg,
        { openConfig: true }
      );
    }

    return this._resolveServiceConfig(completeConfig);
  }

  getAllConfig(): Array<ServiceConfig> {
    const profiles = this._config.profiles;
    return profiles ? Object.keys(profiles).map(p => this.getConfig(p)) : [];
  }

  isConnectionFile(file: string, active: ServiceConfig): boolean {
    const profiles = [active, this._config, ...Object.values(this._config.profiles || {})];
    return profiles.some(profile => {
      const hops = Array.isArray(profile.hop) ? profile.hop : [profile.hop];
      return [profile, ...hops].some(c => [c?.privateKeyPath, c?.sshConfigPath].some(key =>
        key && path.relative(resolvePath(this.workspace, key), file) === ''));
    });
  }

  getCredentialMigrationCandidates(): CredentialMigrationCandidate[] {
    const configs = [this.getConfig(), ...this.getAllConfig()];
    const candidates = new Map<string, CredentialMigrationCandidate>();
    for (const config of configs) {
      const endpoint = createCredentialEndpoint(config);
      const candidate = { endpoint, legacyHost: config.host };
      candidates.set(
        `${JSON.stringify(endpoint)}\u0000${candidate.legacyHost}`,
        candidate
      );
    }
    return [...candidates.values()];
  }

  dispose() {
    this._disposeWatcher();
    this._disposeFileSystem();
  }

  private _resolveServiceConfig(
    fileServiceConfig: FileServiceConfig
  ): ServiceConfig {
    const serviceConfig: ServiceConfig = fileServiceConfig as any;

    if (serviceConfig.port === undefined) {
      serviceConfig.port = chooseDefaultPort(serviceConfig.protocol);
    }
    if (serviceConfig.protocol === 'ftp') {
      serviceConfig.concurrency = 1;
    }
    serviceConfig.ignore = this._createIgnoreFn(fileServiceConfig);

    return serviceConfig;
  }

  private _storeScheduler(scheduler: TransferScheduler) {
    this._transferSchedulers.push(scheduler);
  }

  private _removeScheduler(scheduler: TransferScheduler) {
    const index = this._transferSchedulers.findIndex(s => s === scheduler);
    if (index !== -1) {
      this._transferSchedulers.splice(index, 1);
    }
  }

  private _createIgnoreFn(config: FileServiceConfig): ServiceConfig['ignore'] {
    const localContext = this.baseDir;
    const remoteContext = config.remotePath;

    const ignoreConfig = filesIgnoredFromConfig(config);
    if (ignoreConfig.length <= 0) {
      return null;
    }

    const ignore = Ignore.from(ignoreConfig);
    const ignoreFunc = fsPath => {
      if (isConflictStatePath(fsPath)) {
        return true;
      }
      // vscode will always return path with / as separator
      const normalizedPath = path.normalize(fsPath);
      const localRelativePath = path.relative(localContext, normalizedPath);
      const legacyConflictPrefix = path.join('.kent-tmp', 'sftp-conflicts');
      if (
        localRelativePath === legacyConflictPrefix ||
        localRelativePath.startsWith(`${legacyConflictPrefix}${path.sep}`)
      ) {
        return true;
      }
      let relativePath;
      if (localPathContains(localContext, normalizedPath)) {
        // local path
        relativePath = path.relative(localContext, fsPath);
      } else {
        // remote path
        relativePath = upath.relative(remoteContext, fsPath);
      }

      // skip root
      return relativePath !== '' && ignore.ignores(relativePath);
    };

    return ignoreFunc;
  }

  private _createWatcher() {
    // Read from the profile-merged config, so a profile can override the
    // watcher the same way it overrides everything else.
    const config = this.getConfig();
    this._watcherService.create(this.baseDir, config.watcher, config.ignore || undefined);
  }

  private _disposeWatcher() {
    this._watcherService.dispose(this.baseDir);
  }

  // fixme: remote all profiles
  private _disposeFileSystem() {
    const hostInfo = getHostInfo(this.getConfig()) as any;
    hostInfo.workspace = this.workspace;
    return removeRemoteFs(hostInfo);
  }
}
