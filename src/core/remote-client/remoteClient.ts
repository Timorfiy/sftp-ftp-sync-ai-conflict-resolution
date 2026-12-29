import CustomError from '../customError';

export interface ConnectOption {
  // common
  host: string;
  port: number;
  username?: string;
  password?: string;
  connectTimeout?: number;
  debug(x: string): void;
  workspace?: string;
  networkInterface?: string | null;

  // ssh-only
  privateKeyPath?: string;
  privateKey?: string;
  passphrase?: string | boolean;
  interactiveAuth?: boolean | string[];
  agent?: string;
  algorithms?: Record<string, unknown>;
  sock?: any;
  hop?: ConnectOption | ConnectOption[];
  limitOpenFilesOnRemote?: boolean | number;

  // connection keepalive (milliseconds)
  keepalive?: number;

  // ftp-only
  secure?: any;
  secureOptions?: object;
  passive?: boolean;
  ftpKeepAliveInterval?: number;
  ftpReconnectAttempts?: number;
}

export enum ErrorCode {
  CONNECT_CANCELLED,
}

export type SecretRequestKind =
  | 'password'
  | 'passphrase'
  | 'interactive-answer';

export interface SecretRequest {
  kind: SecretRequestKind;
  prompt: string;
  persist: boolean;
  endpoint?: {host: string; port: number; username: string};
  /** Zero-based index in the effective route, including the final host. */
  hopIndex?: number;
}

export interface Config {
  requestSecret(request: SecretRequest): Promise<string | undefined>;
  verifyHostKey(fingerprint: string, host: string, port: number): Promise<boolean>;
}

export default abstract class RemoteClient {
  protected _client: any;
  protected _option: ConnectOption;

  constructor(option: ConnectOption) {
    this._option = option;
    this._client = this._initClient();
  }

  abstract end(): void;
  abstract getFsClient(): any;
  protected abstract _doConnect(connectOption: ConnectOption, config: Config): Promise<void>;
  protected abstract _hasProvideAuth(connectOption: ConnectOption): boolean;
  protected abstract _initClient(): any;

  abstract isClosed(): boolean;
  checkReuse?(): Promise<void> | undefined;

  async connect(connectOption: ConnectOption, config: Config) {
    if (this._hasProvideAuth(connectOption)) {
      return this._doConnect(connectOption, config);
    }

    const password = await config.requestSecret({
      kind: 'password',
      prompt: `[${connectOption.host}]: Enter your password`,
      persist: true,
    });

    // cancel connect
    if (password === undefined) {
      throw new CustomError(ErrorCode.CONNECT_CANCELLED, 'cancelled');
    }

    return this._doConnect({ ...connectOption, password }, config);
  }

  onDisconnected(cb) {
    this._client
      .on('end', () => {
        cb('end');
      })
      .on('close', () => {
        cb('close');
      })
      .on('error', () => {
        cb('error');
      });
  }
}
