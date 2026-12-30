import * as vscode from 'vscode';
import * as path from 'path';
import app from './app';
import initCommands from './initCommands';
import { reportError } from './helper';
import fileActivityMonitor from './modules/fileActivityMonitor';
import { getWorkspaceFolders, setContextValue, registerCommand } from './host';
import RemoteExplorer from './modules/remoteExplorer';
import { initSecrets } from './modules/secrets';
import { transferQueueProvider } from './modules/transferQueue';
import { remoteBackupsProvider, backupContentProvider, BACKUP_SCHEME } from './modules/remoteBackups';
import { initBackupCatalog } from './core/backup';
import { initRemoteBaselineStore } from './fileHandlers/transfer/remoteBaseline';
import { disposeConflictBridge, initializeConflictBridge, listConflictState } from './fileHandlers/transfer/conflictBridge';
import { COMMAND_TRANSFER_QUEUE_CANCEL } from './constants';
import { initializeErrorReporter } from './errors';
import { initializeActivityUi } from './ui/activity';
import { activityStore } from './modules/activity';
import { MysqlAdapter } from './mysql/adapter';
import { Tunnels } from './ssh/tunnels';
import { Projects } from './access/registry';
import { ProjectControls } from './access/controls';
import { trusted } from './access/guards';
import { McpHost } from './mcp/host';
import { registerMcp } from './mcp/registration';
import { RemoteDocuments } from './remote/documents';
import { RemoteView } from './remote/explorer';
import { RemoteMcp } from './mcp/remote';
import { bindRemoteBackupDocuments } from './commands/commandRemoteBackupsRestore';

let projects: Projects | undefined;

export async function activate(context: vscode.ExtensionContext) {
  initializeErrorReporter(context);
  const registry = projects = new Projects(context);
  const documents = new RemoteDocuments(registry);
  const database = new MysqlAdapter();
  const tunnels = new Tunnels();
  context.subscriptions.push(tunnels, database);
  const controls = new ProjectControls(registry, documents, database, tunnels);
  let started = false;
  const start = async () => {
    if (started || !trusted()) return;
    started = true;
    const folders = (getWorkspaceFolders() || []).filter(folder => folder.uri.scheme === 'file');
    initRemoteBaselineStore(context.workspaceState);
    initSecrets(context);
    initBackupCatalog(path.join(context.globalStorageUri.fsPath, 'backup-catalog'));
    await registry.start();
    const roots = folders.map(folder => folder.uri.fsPath);
    await initializeConflictBridge(roots, String(context.extension.packageJSON.version), {
      globalStorageRoot: registry.root,
    });
    await documents.initialize();
    context.subscriptions.push(documents);
    bindRemoteBackupDocuments(documents);
    const host = new McpHost(registry,{remote:new RemoteMcp(documents),database});
    controls.operations = host.operations;
    context.subscriptions.push(host);
    try { await registerMcp(context, host.invoke); }
    catch {
      void vscode.window.showWarningMessage('SFTP · MCP could not start. Check editor support and private storage, then reload this window.');
    }
    try { initCommands(context); }
    catch (error) { reportError(error, 'initCommands'); }
    transferQueueProvider.bind(registry);
    initializeActivityUi(context);
    for (const record of await listConflictState(roots)) {
      if (record.status === 'uploaded' || record.status === 'cancelled') continue;
      activityStore.registerConflict({ id:record.id, status:record.status, revision:record.revision, reason:record.reason },
        record.localFile, record.remoteFile, record.workspaceRoot);
    }
    fileActivityMonitor.init();
    setContextValue('enabled', true);
    setContextValue('hasConfig', registry.all.length > 0);
    app.sftpBarItem.show();
    app.remoteExplorer = new RemoteExplorer(context,new RemoteView(controls,documents));
    const backups = vscode.window.createTreeView('remoteBackups', {treeDataProvider:remoteBackupsProvider});
    remoteBackupsProvider.setTreeView(backups);
    context.subscriptions.push(backups, vscode.workspace.registerTextDocumentContentProvider(BACKUP_SCHEME, backupContentProvider),
      app.remoteExplorer.onDidChangeSelection(event => {
        const selected = event.selection[0];
        const project = selected && registry.all.find(p => p.service.id === selected.resource.remoteId);
        if (project) registry.select(project);
        if (selected && !selected.isDirectory && (!selected.managed || selected.managed.kind === 'file')) {
          remoteBackupsProvider.setSelectedFile(selected.resource.remoteId, selected.resource.fsPath);
        } else remoteBackupsProvider.clearSelectedFile();
      }));
    registerCommand(context, COMMAND_TRANSFER_QUEUE_CANCEL, item => {
      if (item?.id) transferQueueProvider.cancel(item.id);
    });
    controls.render();
  };
  context.subscriptions.push(vscode.workspace.onDidGrantWorkspaceTrust(() => void start().catch(error => reportError(error))));
  await start();
}

export async function deactivate() {
  fileActivityMonitor.destory();
  await projects?.dispose();
  projects = undefined;
  await disposeConflictBridge();
}
