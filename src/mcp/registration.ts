import * as vscode from 'vscode';
import { trusted } from '../access/guards';
import { publishExternalConnection, removeClosedExchanges } from './externalConnection';
import { Invoke, Launch, listen } from './ipc';
import { MCP_CONFIG_ENV, MCP_PROVIDER_ID, MCP_SERVER_NAME } from './conflictContract';

interface CursorMcpApi {
  registerServer(config: { name: string; server: { command: string; args:string[]; env:Record<string,string> } }): void;
  unregisterServer(name:string): void;
}

export function registerConflictMcpProvider(context: vscode.ExtensionContext, config: Launch): vscode.Disposable {
  const version = String(context.extension.packageJSON.version);
  const command = process.execPath;
  const args = [context.asAbsolutePath('dist/mcp-server.js')];
  const env = { ELECTRON_RUN_AS_NODE:'1', [MCP_CONFIG_ENV]:JSON.stringify(config) };
  const cursor = (vscode as typeof vscode & {cursor?:{mcp?:CursorMcpApi}}).cursor?.mcp;
  if (cursor) {
    cursor.registerServer({name:MCP_SERVER_NAME,server:{command,args,env}});
    return {dispose:()=>cursor.unregisterServer(MCP_SERVER_NAME)};
  }
  return vscode.lm.registerMcpServerDefinitionProvider(MCP_PROVIDER_ID,{
    provideMcpServerDefinitions() {
      const definition = new vscode.McpStdioServerDefinition(
        'SFTP Sync AI · Files, SSH and MySQL', command, args, env, version);
      definition.cwd = context.extensionUri;
      return [definition];
    },
  });
}

export function externalAllowed() {
  if (!trusted()) return false;
  try {
    const settings = vscode.workspace.getConfiguration('sftp');
    const source = settings.inspect<boolean>('externalMcp.enable');
    return source?.globalValue === true && settings.get<boolean>('externalMcp.enable',false);
  } catch { return false; }
}

/** There is only one protocol. The registry describes a live window; the host checks every call. */
export async function registerMcp(context: vscode.ExtensionContext, invoke: Invoke) {
  removeClosedExchanges(context.globalStorageUri.fsPath);
  let prompted = false;
  const bridge = await listen(invoke,()=>{
    if (prompted) return;
    prompted = true;
    void vscode.window.showWarningMessage('SFTP Sync AI has been updated. Restart your MCP connection to continue.', 'View Instructions')
      .then(action => action ? vscode.commands.executeCommand('sftpSyncAI.projectHelp') : undefined);
  });
  let provider: vscode.Disposable;
  try { provider = registerConflictMcpProvider(context,bridge.builtin); }
  catch (error) { bridge.close(); throw error; }
  let external: vscode.Disposable | undefined;
  let revision = 0;
  let changes: Promise<void> = Promise.resolve();
  function disable() {
    bridge.external(false);
    external?.dispose();
    external = undefined;
  }
  function update() {
    const current = ++revision;
    disable();
    if (!externalAllowed()) return;
    changes = changes.then(async () => {
      if (current !== revision || !externalAllowed()) return;
      const key = bridge.external(true)!;
      try {
        const publication = await publishExternalConnection(context.globalStorageUri.fsPath,bridge.address,key,disable);
        if (current !== revision || !externalAllowed()) publication.dispose();
        else external = publication;
      } catch {
        disable();
        void vscode.window.showWarningMessage('SFTP · External MCP is off. Check permissions on the editor user data directory.');
      }
    });
  }
  const settings = vscode.workspace.onDidChangeConfiguration(event => {
    if (event.affectsConfiguration('sftp.externalMcp.enable') || event.affectsConfiguration('security.workspace.trust')) update();
  });
  update();
  context.subscriptions.push({dispose(){
    ++revision;
    settings.dispose();
    disable();
    provider.dispose();
    bridge.close();
  }});
}
