import { randomUUID } from 'crypto';

const provider = { dispose: jest.fn() };
const registerMcpServerDefinitionProvider = jest.fn(() => provider);
const registerServer = jest.fn();
const unregisterServer = jest.fn();
const showWarningMessage = jest.fn(async (): Promise<string | undefined> => undefined);
const executeCommand = jest.fn();
const inspection = jest.fn();
const value = jest.fn();
const trustSetting = jest.fn();
const unsubscribe = jest.fn();
let onChange: (event: { affectsConfiguration(section: string): boolean }) => void;
const mockVscode = {
  workspace: {
    isTrusted: true as boolean | undefined,
    getConfiguration: (section: string) => section === 'sftp'
      ? { inspect: inspection, get: value }
      : { get: trustSetting },
    onDidChangeConfiguration: jest.fn(callback => { onChange = callback; return { dispose: unsubscribe }; }),
  },
  window: { showWarningMessage },
  commands: { executeCommand },
  lm: { registerMcpServerDefinitionProvider },
  cursor: undefined as any,
  McpStdioServerDefinition: class {
    cwd: unknown;
    constructor(
      readonly label: string,
      readonly command: string,
      readonly args: string[],
      readonly env: Record<string, string>,
      readonly version: string
    ) {}
  },
};

const address = { version: 2 as const, instance: randomUUID() };
const builtin = { ...address, key: 'a'.repeat(64) };
const external = jest.fn((enabled: boolean) => enabled ? 'b'.repeat(64) : undefined);
const close = jest.fn();
const listen = jest.fn(async (_handler: unknown, _mismatch: () => void) => ({ address, builtin, external, close }));
const publication = { dispose: jest.fn() };
const publishExternalConnection = jest.fn(async () => publication);
const removeClosedExchanges = jest.fn();

jest.mock('vscode', () => mockVscode);
jest.mock('../ipc', () => ({ listen }));
jest.mock('../externalConnection', () => ({ publishExternalConnection, removeClosedExchanges }));

import { MCP_CONFIG_ENV, MCP_PROVIDER_ID, MCP_SERVER_NAME } from '../conflictContract';
import { externalAllowed, registerConflictMcpProvider, registerMcp } from '../registration';

const extension = {
  extension: { packageJSON: { version: '1.0.0' } },
  extensionUri: { fsPath: '/private/extension' },
  globalStorageUri: { fsPath: '/private/state' },
  subscriptions: [] as { dispose(): void }[],
  asAbsolutePath: (relative: string) => '/private/extension/' + relative,
};
const context = extension as any;
const notify = (key = 'sftp.externalMcp.enable') =>
  onChange({ affectsConfiguration: candidate => candidate === key });
const settled = () => new Promise(resolve => setImmediate(resolve));
const handler = jest.fn(async () => ({ data: { ok: true } }));

beforeEach(() => {
  jest.clearAllMocks();
  mockVscode.cursor = undefined;
  mockVscode.workspace.isTrusted = true;
  trustSetting.mockReturnValue(true);
  inspection.mockReturnValue({ globalValue: true });
  value.mockReturnValue(true);
});
afterEach(() => {
  for (const subscription of extension.subscriptions.splice(0)) subscription.dispose();
});

test('VS Code uses the stable provider ID and a bundled stdio process bound to this live window', () => {
  expect(registerConflictMcpProvider(context, builtin)).toBe(provider);
  expect(registerMcpServerDefinitionProvider).toHaveBeenCalledWith(
    MCP_PROVIDER_ID, expect.objectContaining({ provideMcpServerDefinitions: expect.any(Function) })
  );
  expect(MCP_PROVIDER_ID).toBe('sftpSyncAI.conflicts');
  const definitionProvider = (registerMcpServerDefinitionProvider.mock.calls as any)[0][1];
  const [definition] = definitionProvider.provideMcpServerDefinitions();
  expect(definition).toMatchObject({
    label: expect.stringMatching(/Files.*SSH.*MySQL/), command: process.execPath,
    args: ['/private/extension/dist/mcp-server.js'], cwd: extension.extensionUri, version: '1.0.0',
  });
  expect(definition.env.ELECTRON_RUN_AS_NODE).toBe('1');
  expect(JSON.parse(definition.env[MCP_CONFIG_ENV])).toEqual(builtin);
  expect(definition.args.join(' ')).not.toContain(builtin.key);
  expect(publishExternalConnection).not.toHaveBeenCalled();
});

test('Cursor registers exactly one compatible provider without writing mcp.json', () => {
  mockVscode.cursor = { mcp: { registerServer, unregisterServer } };
  const dispose = registerConflictMcpProvider(context, builtin);
  expect(MCP_SERVER_NAME).toBe('sftp-sync-ai-conflicts');
  expect(registerMcpServerDefinitionProvider).not.toHaveBeenCalled();
  expect(registerServer).toHaveBeenCalledTimes(1);
  expect(registerServer).toHaveBeenCalledWith({
    name: MCP_SERVER_NAME,
    server: {
      command: process.execPath, args: ['/private/extension/dist/mcp-server.js'],
      env: { ELECTRON_RUN_AS_NODE: '1', [MCP_CONFIG_ENV]: JSON.stringify(builtin) },
    },
  });
  dispose.dispose();
  expect(unregisterServer).toHaveBeenCalledWith(MCP_SERVER_NAME);
});

test.each([
  ['workspace only', true, true, undefined, true],
  ['global denial overrides a workspace request', true, true, false, true],
  ['disabled effective value', true, true, true, false],
  ['restricted workspace', false, true, true, true],
  ['Workspace Trust switched off', true, false, true, true],
  ['no trust API', undefined, true, true, true],
  ['no trust setting', true, undefined, true, true],
] as const)('T16: %s never publishes an external capability', async (_, trusted, enabled, global, effective) => {
  mockVscode.workspace.isTrusted = trusted;
  trustSetting.mockReturnValue(enabled);
  inspection.mockReturnValue({ globalValue: global, workspaceValue: true, workspaceFolderValue: true });
  value.mockReturnValue(effective);
  expect(externalAllowed()).toBe(false);
  await registerMcp(context, handler);
  await settled();
  expect(publishExternalConnection).not.toHaveBeenCalled();
  expect(external).not.toHaveBeenCalledWith(true);
  expect(registerMcpServerDefinitionProvider).toHaveBeenCalledTimes(1);
});

test('T16: losing the trust API closes access rather than treating an unavailable API as permission', () => {
  trustSetting.mockImplementationOnce(() => { throw new Error('Editor unavailable'); });
  expect(externalAllowed()).toBe(false);
  inspection.mockImplementationOnce(() => { throw new Error('Settings provenance unavailable'); });
  expect(externalAllowed()).toBe(false);
});

test('a provider registration failure closes the new IPC listener before propagating the editor error', async () => {
  registerMcpServerDefinitionProvider.mockImplementationOnce(() => { throw new Error('Provider unavailable'); });
  await expect(registerMcp(context, handler)).rejects.toThrow('Provider unavailable');
  expect(close).toHaveBeenCalledTimes(1);
  expect(publishExternalConnection).not.toHaveBeenCalled();
  expect(extension.subscriptions).toHaveLength(0);
});

test('external opt-in and withdrawal rotate only the external channel and dispose the provider on shutdown', async () => {
  value.mockReturnValue(false);
  await registerMcp(context, handler);
  expect(extension.subscriptions).toHaveLength(1);
  expect(removeClosedExchanges).toHaveBeenCalledWith(extension.globalStorageUri.fsPath);
  value.mockReturnValue(true);
  notify();
  await settled();
  expect(inspection).toHaveBeenCalledWith('externalMcp.enable');
  expect(publishExternalConnection).toHaveBeenCalledWith(
    extension.globalStorageUri.fsPath, address, 'b'.repeat(64), expect.any(Function)
  );
  notify('editor.fontSize');
  expect(publication.dispose).not.toHaveBeenCalled();
  mockVscode.workspace.isTrusted = false;
  notify('security.workspace.trust');
  expect(external).toHaveBeenLastCalledWith(false);
  expect(publication.dispose).toHaveBeenCalledTimes(1);
  expect(provider.dispose).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  extension.subscriptions.pop()!.dispose();
  expect(unsubscribe).toHaveBeenCalledTimes(1);
  expect(provider.dispose).toHaveBeenCalledTimes(1);
  expect(close).toHaveBeenCalledTimes(1);
});

test('a late registration cannot resurrect a disabled external exchange', async () => {
  let complete!: (result: typeof publication) => void;
  publishExternalConnection.mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }));
  await registerMcp(context, handler);
  await settled();
  expect(external).toHaveBeenLastCalledWith(true);
  value.mockReturnValue(false);
  notify();
  expect(external).toHaveBeenLastCalledWith(false);
  complete(publication);
  await settled();
  expect(publication.dispose).toHaveBeenCalledTimes(1);
  expect(external).toHaveBeenLastCalledWith(false);
  expect(provider.dispose).not.toHaveBeenCalled();
});

test('discovery failure revokes only the external channel and does not print private error details', async () => {
  publishExternalConnection.mockRejectedValueOnce(new Error('private-error-marker'));
  await registerMcp(context, handler);
  await settled();
  expect(external).toHaveBeenLastCalledWith(false);
  expect(showWarningMessage).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(showWarningMessage.mock.calls)).not.toContain('private-error-marker');
  expect(provider.dispose).not.toHaveBeenCalled();
});

test('T46: repeated old handshakes produce one manual restart instruction', async () => {
  await registerMcp(context, handler);
  const mismatch = listen.mock.calls[0][1];
  showWarningMessage.mockResolvedValueOnce('View Instructions');
  mismatch();
  mismatch();
  await settled();
  expect(showWarningMessage).toHaveBeenCalledTimes(1);
  expect(showWarningMessage).toHaveBeenCalledWith(expect.stringContaining('Restart your MCP connection'), 'View Instructions');
  expect(executeCommand).toHaveBeenCalledWith('sftpSyncAI.projectHelp');
  expect(handler).not.toHaveBeenCalled();
});
