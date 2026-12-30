import * as vscode from 'vscode';
import * as path from 'path';
import app from '../app';
import { transferQueueProvider } from '../modules/transferQueue';
import { getFileService } from '../modules/serviceManager';
import { setProfile } from '../commands/commandSetProfile';
import { systemSsh } from '../commands/commandOpenSshConnection';
import { remoteBackupsProvider } from '../modules/remoteBackups';
import { backupContext } from '../modules/remoteBackups/backupItem';
import { testSsh } from '../ssh/diagnostics';
import { manageSshActions } from '../ssh/commands';
import type { Tunnels } from '../ssh/tunnels';
import type { Operations } from '../mcp/operations';
import type { MysqlAdapter } from '../mysql/adapter';
import { DatabaseControls } from '../mysql/controls';
import { openTerminal } from '../ssh/terminal';
import { SSHClient } from '../core/remote-client';
import { releaseReviewedBackup } from '../core/backup';
import { redactText, redactedErrorMessage } from '../security/redaction';
import { requireTrust, trusted } from './guards';
import { Project } from './project';
import { needsReview } from './trace';
import { Projects } from './registry';
import { checkChoice, choose, confirm, Dismissed, endpoint } from './choices';
import { permissions, setup, setOptions } from './setup';
import { codeError } from './storage';
import { COMMAND_NAMESPACE } from '../constants';
import type { RemoteDocuments } from '../remote/documents';
import { fileCapabilities, replacementState, pendingRemoteCleanup, cleanupRemoteStages } from '../remote/files';
import { automationSummary, compactName, displayPolicy, outcomeDetails, projectDescription, projectStatus } from './presentation';

type Action = (project: Project, target?: any) => Promise<unknown>;
type Item = {label:string; description?:string; detail?:string; run?: () => Promise<unknown>};

export class ProjectControls {
  readonly actions = new Map<string, Action>();
  operations?: Pick<Operations, 'cancelFromEditor'>;
  readonly status = vscode.window.createStatusBarItem('sftpSyncAI.projectAccess', vscode.StatusBarAlignment.Left, 99);
  constructor(readonly projects: Projects, readonly documents: RemoteDocuments, database: MysqlAdapter, readonly tunnels: Tunnels) {
    const databaseControls = new DatabaseControls(tunnels, database);
    const {context} = projects;
    this.status.name = 'SFTP Project Access';
    this.status.command = COMMAND_NAMESPACE + '.projectAccess';
    this.status.tooltip = 'Review the destination, AI permissions and open connections';
    context.subscriptions.push(this.status, projects.onChange(() => this.render()),
      vscode.window.onDidChangeActiveTextEditor(() => this.render()));
    this.register('projectHelp', async () => {
      await vscode.commands.executeCommand('markdown.showPreview', vscode.Uri.joinPath(context.extensionUri, 'docs', 'project-access.md'));
    }, false);
    this.register('setUpProjectAccess', async () => {
      const project = await setup(projects);
      if (project) await this.card(project);
    });
    this.register('emergencyDisconnect', async () => {
      await projects.emergency();
      void vscode.window.showWarningMessage('SFTP · All managed connections in this window stopped. Automatic sign-in is blocked.', 'Review Block')
        .then(choice => choice ? vscode.commands.executeCommand('sftpSyncAI.clearEmergencyBlock') : undefined);
    }, false);
    this.register('clearEmergencyBlock', async () => {
      const affected = projects.stores.filter(store => store.state.emergency);
      if (!affected.length) return;
      await confirm('Clear the emergency block for this workspace?', 'Clear Block',
        'Each disconnected connection stays blocked until you choose Connect Project.\n' + affected.map(s => s.workspace).join('\n'));
      for (const store of affected) { store.state.emergency = false; await store.save(); }
      this.render();
    });
    this.register('remoteBackups.deleted', async () => { await remoteBackupsProvider.showDeleted(); });
    this.add('projectAccess', p => this.card(p));
    this.add('projectSettings', p => setOptions(projects, p));
    this.add('setProfile', p => setProfile(p,p.isRemote ? () => this.documents.beforeClose(p) : undefined,
      () => ({tunnels:this.tunnels.list(p).length, transactions:database.activeTransactions(p)})));
    this.add('connectProject', p => this.connect(p));
    this.add('disconnectProject', p => this.disconnect(p));
    this.add('testConnection', p => this.test(p, false));
    this.add('testSshConnection', p => this.test(p, true));
    this.add('openConnectInTerminal', (p, target) => this.terminal(p, target));
    this.add('systemSsh', p => systemSsh(p));
    this.add('disconnectSshTerminal', p => this.closeTerminal(p, false));
    this.add('reconnectSshTerminal', p => this.closeTerminal(p, true));
    this.add('manageAiPermissions', p => permissions(p));
    this.add('manageSshActions', p => manageSshActions(p));
    this.add('manageDatabaseConnections', p => databaseControls.manage(p));
    this.add('startSshTunnel', p => databaseControls.start(p));
    this.add('stopSshTunnel', p => databaseControls.stop(p));
    this.add('revokeAiAccess', p => p.revoke());
    this.add('grantAiAccess', async p => {
      const check = checkChoice(p);
      if (!p.policy.aiAccess || p.policy.aiAccess === 'disabled') return permissions(p);
      await confirm(p.label + ' · Grant all connected agents access?', 'Grant Access', this.summary(p));
      check();
      await p.grant();
    });
    this.add('activity.history', (p,target) => this.history(p,target?.operationId));
    this.add('transferQueue.clear', async p => {
      const check = checkChoice(p);
      await confirm(p.label + ' · Clear completed activity?', 'Clear Completed',
        'Unfinished work, verification records, working files and backups are kept.');
      check();
      await p.journal.clearCompleted();
      transferQueueProvider.clearCompleted(p.connectionId);
    });
    this.render();
  }

  private register(id: string, handler: (target?: any) => Promise<unknown>, sensitive = true) {
    this.projects.context.subscriptions.push(vscode.commands.registerCommand(COMMAND_NAMESPACE + '.' + id, async target => {
      try {
        if (sensitive) requireTrust();
        return await handler(target);
      } catch (error) { this.report(error); }
    }));
  }
  private report(error: unknown, target?: string) {
    if (error instanceof Dismissed) return;
    const message = redactedErrorMessage(error).replace(/[\p{Cc}]/gu, ' ').slice(0, 512);
    const label = target ? redactText(target) : 'SFTP';
    void vscode.window.showErrorMessage(label + ' · ' + message, 'View Instructions').then(choice =>
      choice ? vscode.commands.executeCommand('sftpSyncAI.projectHelp') : undefined);
  }
  add(id: string, action: Action) {
    this.actions.set(id, action);
    this.register(id, async target => {
      const project = await this.select(target);
      if (!project) return;
      const label = [compactName(project.saved.label,48),
        project.profile && project.profile !== project.environment ? compactName(project.profile,24) : undefined,
        project.environment].filter(Boolean).join(' · ');
      try { return await action(project, target); }
      catch (error) { this.report(error, label); }
    });
  }
  async select(target?: any) {
    let candidate: Project | undefined;
    if (typeof target === 'string') candidate = this.projects.all.find(p => p.connectionId === target);
    else if (target?.operationId && target?.connectionId) candidate = this.projects.all.find(p=>p.connectionId===target.connectionId);
    else if (target?.resource) candidate = this.projects.all.find(p => p.service.id === target.resource.remoteId);
    else if (target instanceof vscode.Uri) candidate = this.projects.find(getFileService(target));
    else if (!target && this.projects.all.length === 1) candidate = this.projects.all[0];
    else if (!target && this.projects.all.length) {
      const chosen = await vscode.window.showQuickPick(this.projects.all.map(p => ({
        label:p.label, description:projectDescription(p), detail:p.service.workspace + ' · ' + endpoint(p), project:p, check:checkChoice(p),
      })), {title:'Choose a connection and profile',matchOnDescription:true,matchOnDetail:true});
      if (!chosen) return;
      chosen.check();
      candidate = chosen.project;
    }
    if (!candidate?.active) throw codeError('connection_required', 'No current destination. Choose Set Up Project Access or refresh the tree.');
    this.projects.select(candidate);
    return candidate;
  }
  render() {
    const projects = this.projects;
    const uri = vscode.window.activeTextEditor?.document.uri;
    const current = this.documents?.activeProject() || (uri?.scheme === 'file' ? projects.find(getFileService(uri)) : projects.selection);
    const p = current || (projects.all.length === 1 && !uri ? projects.all[0] : undefined);
    this.status.command = projects.all.length ? {title: 'Project Access', command: 'sftpSyncAI.projectAccess',
      arguments: p ? [p.connectionId] : []} : 'sftpSyncAI.setUpProjectAccess';
    this.status.text = !trusted() ? '$(lock) SFTP · Restricted' :
      projects.stores.some(s => s.state.emergency) ? '$(debug-stop) SFTP · Blocked' :
        p ? '$(plug) ' + projectStatus(p) :
          projects.all.length ? '$(plug) ' + projects.all.length + ' projects · ' + projects.all.filter(c => c.connected).length + ' connected' :
            '$(plug) Set Up Project Access';
    this.status.tooltip = trusted() && p ? p.label + '\n' + projectDescription(p) + '\nOpen Project Access'
      : 'Review destinations, AI permissions and open connections';
    this.status.show();
  }

  private summary(p: Project) {
    const policy = p.policy;
    const files = policy.files.map(rule => rule.path + ' · ' + rule.actions.join(', ')).join('\n');
    return [endpoint(p), projectDescription(p), files || 'No AI file access',
      'SSH commands · ' + displayPolicy[policy.sshCommands],
      ...policy.databases.map(database => 'MySQL · ' + database.alias + ' · ' + displayPolicy[database.policy])].join('\n');
  }
  async card(p: Project) {
    const config = p.config;
    const active = p.connected;
    const approval = p.missingProfile || !p.policy.automationConfirmed || !p.policy.targetConfirmed;
    const rows: Item[] = [];
    const add = (id: string, label: string, detail?: string, description?: string) =>
      rows.push({label, description, detail, run: () => this.actions.get(id)!(p)});
    if (p.folder.state.emergency) rows.push({ label:'Clear Emergency Block', run: async () => vscode.commands.executeCommand('sftpSyncAI.clearEmergencyBlock') });
    if (approval && !p.missingProfile) rows.push({
      label:'Confirm Destination', description:endpoint(p), detail:config.remotePath,
      run:async () => {
        const check = checkChoice(p);
        await confirm(p.label + ' · Use this destination?', 'Confirm Destination',
          endpoint(p) + '\n' + config.remotePath + '\nNew events may be sent here. Skipped events will not be replayed. This does not grant AI access.');
        check();
        await p.confirmTarget();
      },
    });
    if (p.missingProfile || p.service.getAvailableProfiles().length) add('setProfile', 'Set Profile', undefined, p.missingProfile ? 'Choose a replacement' : p.profile || 'Base');
    if (!p.filesConnected || (!!p.sshOptions && !p.sshConnected)) add('connectProject', 'Connect Project', endpoint(p), displayPolicy[p.policy.connectionMode]);
    if (active) add('disconnectProject', 'Disconnect Project', 'Stop all managed resources for this connection');
    if (p.isRemote && this.documents) {
      if (p.filesConnected) add('openRemoteFile', 'Open Remote File', 'Read a single file by its relative path');
      rows.push({label:'Unpublished Changes',description:String(this.documents.list(p).length),
        run:()=>this.documents!.showChanges(p)});
      const support=fileCapabilities(p);
      const replacement = replacementState(p);
      const mode = {safe:'Safe',direct:'Direct',unsupported:'Unavailable',unknown:'Not checked'}[replacement];
      rows.push({label:'Replacement · ' + mode,description:'Direct overwrite ' + (p.policy.directOverwrite?'allowed':'off'),
        detail:'Safe replacement ' + support.safeReplace + ' · Direct replacement ' + support.directReplace});
      rows.push({label:'File operations',description:'Read ' + support.read + ' · Create ' + support.create,
        detail:'Move ' + support.move + ' · Delete ' + support.delete + ' · Restore ' + support.restore});
    }
    if (p.state() === 'granted' || p.state() === 'readyToConnect') add('revokeAiAccess', 'Revoke AI Access', 'Stop all agents, keep personal resources');
    else if (active && p.policy.aiAccess && p.policy.aiAccess !== 'disabled') add('grantAiAccess','Grant AI Access');
    add('manageAiPermissions', 'Manage AI Permissions', this.summary(p).split('\n').slice(2).join(' · '), projectDescription(p));
    if (p.sshOptions) {
      add('openConnectInTerminal', 'Open SSH in Terminal', endpoint(p,true), (p.sshConnected?'Connected':'Offline') + ' · ' + p.terminals.size + ' terminals');
      add('manageSshActions', 'Manage SSH Actions', 'Set the command policy and trusted programs', displayPolicy[p.policy.sshCommands]);
      const tunnels = this.tunnels.list(p);
      const databases = p.policy.databases.map(db=>db.alias + ' · ' + displayPolicy[db.policy]);
      add('manageDatabaseConnections', 'Manage Database Connections',
        databases.join(' / ') || 'Set up MySQL over this SSH connection', databases.length ? String(databases.length) : 'Disabled');
      add('startSshTunnel', 'Start SSH Tunnel', 'Use a local port for a personal database client', tunnels.length + ' active');
      for (const tunnel of tunnels) {
        rows.push({label:'Copy Tunnel Address',description:tunnel.address,
          detail:tunnel.name + ' · ' + tunnel.clients + ' clients',run:async()=>{
            if (!this.tunnels.list(p).some(t=>t.id===tunnel.id && t.address===tunnel.address)) {
              throw codeError('tunnel_closed','This tunnel has stopped.');
            }
            await vscode.env.clipboard.writeText(tunnel.address);
          }});
      }
      if (tunnels.length) add('stopSshTunnel','Stop SSH Tunnel','Close this tunnel and all of its clients');
      add('testSshConnection', 'Test SSH Connection');
    }
    add('projectSettings', 'Project Settings', 'File mode, profiles, directories, encoding and backups', p.environment);
    add('activity.history', 'Activity History', 'Review unfinished changes and request IDs', String(p.journal.entries().length));
    if (p.isRemote) {
      rows.push({label:'Files · Remote',description:config.remotePath,
        detail:'Ctrl+S · ' + (p.saved.saveBehavior === 'server' ? 'Save to server' : 'Save locally') + ' · ' + p.saved.encoding});
    } else {
      const settings = automationSummary(p);
      rows.push({label:'Files · Local',description:config.remotePath,detail:settings.files},
        {label:'Automatic file events',description:settings.status,detail:settings.events});
    }
    rows.push({label:'Backups', description:config.backup.enabled && config.backup.versions > 0 ? config.backup.location + ' · ' + config.backup.versions : 'Off',
      detail:'Delete protection ' + (config.backup.enabled && config.backup.versions && config.backup.onDelete ? 'on' : 'off')});
    const check = checkChoice(p);
    const item = await vscode.window.showQuickPick(rows,{title:p.label, placeHolder:'Review access or choose an action', matchOnDescription:true});
    if (item?.run) { check(); await item.run(); }
  }

  async connect(p: Project, sshOnly = false) {
    const check = checkChoice(p);
    const config = p.config;
    if (p.blocked && p.folder.state.emergency) throw codeError('blocked', 'Run SFTP: Clear Emergency Block before reconnecting.');
    const separate = p.sshOptions && (config.protocol === 'ftp' || !p.sharedSsh);
    const choice = sshOnly ? 'ssh' : separate ? await choose('Connect · ' + p.label, [
      ['files','Files Only', endpoint(p)], ['ssh','SSH Only', endpoint(p,true)], ['both','Files and SSH'],
    ]) : 'files';
    const ftp = !sshOnly && choice !== 'ssh' && config.protocol === 'ftp' && !config.secure;
    await confirm(p.label + ' · Connect Project?', 'Connect', [
      ...(choice !== 'ssh' ? [endpoint(p), config.remotePath] : []),
      ...(choice !== 'files' ? [endpoint(p, true)] : []),
      ftp ? 'Plain FTP does not encrypt credentials or file contents.' : '',
      'AI · ' + (p.policy.aiAccess ? displayPolicy[p.policy.aiAccess] : 'Not configured'),
      p.policy.aiAccess === 'onConnect' ? this.summary(p) : '',
    ].filter(Boolean).join('\n'));
    check();
    if (choice !== 'ssh') await p.explicit('files');
    if (choice !== 'files') { check(); await p.explicit('ssh'); }
    if (p.isRemote && p.filesConnected && !sshOnly) {
      await this.revealRemote(p);
      void this.offerCleanup(p).catch(()=>undefined);
    }
    this.render();
  }

  private async offerCleanup(p: Project) {
    const check = checkChoice(p);
    const count = await pendingRemoteCleanup(p);
    if (!count) return;
    check();
    const action = await vscode.window.showInformationMessage(
      p.label + ' · ' + count + ' staged files may remain after interrupted transfers.', 'Clean Verified Files');
    if (!action) return;
    check();
    const result = await p.run(p.config,'removeRemoteStages','.',()=>cleanupRemoteStages(p));
    void vscode.window.showInformationMessage(p.label + ' · Removed ' + result.removed + ' verified files. Review ' + result.retained + ' remaining files.');
  }

  private async revealRemote(project: Project) {
    try {
      await app.remoteExplorer?.showProject(project.service.id);
    } catch { void vscode.window.showWarningMessage(project.label + ' · Connected. Refresh Remote Explorer to view the files.'); }
  }

  async disconnect(p: Project) {
    const check = checkChoice(p);
    p.setPaused(true);
    try {
      if (p.isRemote) await this.documents?.beforeClose(p);
      if (p.busy) await confirm(p.label + ' · Disconnect?', 'Disconnect',
        'Terminals and tunnels will close. Check unfinished server changes before retrying.');
      check();
      await p.disconnect();
    } finally { p.setPaused(false); }
  }
  async test(p: Project, ssh: boolean) {
    const check = checkChoice(p);
    const config = p.config;
    const plain = config.protocol === 'ftp' && !config.secure && !ssh;
    await confirm(p.label + ' · Test ' + (ssh ? 'SSH' : 'File') + ' Connection?', 'Continue',
      endpoint(p,ssh) + '\n' + (plain ? 'Plain FTP sends credentials and file contents without encryption.' :
        'Signing in can run server login scripts. Diagnostic sign-in does not grant AI access.'));
    check();
    const result = await p.diagnostic(ssh ? 'ssh' : 'files', async fs => {
      const client = fs.getClient();
      if (ssh) {
        if (!(client instanceof SSHClient)) throw new Error('SSH is not configured.');
        const report = await testSsh(client, p.policy.workingDirectory || p.sshOptions?.workingDirectory, p.policy.tunnels[0]);
        return Object.entries(report).map(([name,value]) => name + ' · ' + value).join('\n');
      }
      if (client instanceof SSHClient) await client.ensureSftp(p.guard());
      await fs.lstat(config.remotePath);
      return 'Connected to ' + endpoint(p) + ' · ' + config.remotePath + '\nNo remote data was changed.';
    });
    void vscode.window.showInformationMessage(p.label + ' · Connection test', {modal:true,detail:result});
  }

  async terminal(p: Project, target?: any, startDir?: string) {
    if (!p.sshConnected) await this.connect(p, true);
    const client = p.sshClient;
    if (!client) return;
    const check = p.guard();
    const base = p.policy.workingDirectory || p.sshOptions?.workingDirectory;
    let directory = startDir ?? base;
    if (!startDir && target && base) {
      const rel = target instanceof vscode.Uri ? path.relative(p.service.baseDir, target.fsPath).replace(/\\/g,'/')
        : target.resource?.fsPath ? path.posix.relative(p.config.remotePath,target.resource.fsPath) : '';
      if (rel && !rel.split('/').includes('..') && !path.posix.isAbsolute(rel)) directory = path.posix.join(base,rel);
    }
    if (directory && !p.policy.directoryConfirmed && (base !== p.config.remotePath || directory !== p.config.remotePath)) {
      await confirm(p.label + ' · Open the shell directory?', 'Open Terminal',
        'The file and shell roots have not been verified as the same site.\n' +
        'Files · ' + redactText(p.config.remotePath) + '\nShell · ' + redactText(base || directory) +
        (directory !== base ? '\nOpen · ' + redactText(directory) : ''));
    }
    check();
    const terminal = await openTerminal(client,p.label,directory,() => {
      p.terminals.delete(terminal);
      this.projects.changed(p,'state');
    });
    try { check(); } catch (error) { terminal.dispose(); throw error; }
    p.terminals.set(terminal,directory);
    this.projects.changed(p,'state');
  }
  private async closeTerminal(p: Project, restart: boolean) {
    const terminals = [...p.terminals.entries()];
    if (!terminals.length) throw new Error('No managed terminal is open for this project.');
    const item = await vscode.window.showQuickPick(terminals.map(([terminal,directory],index) => ({
      label:terminal.name + ' · ' + (index + 1),description:directory,terminal,directory,
    })),{title:restart?'Reconnect SSH Terminal':'Disconnect SSH Terminal'});
    if (item && p.terminals.has(item.terminal)) {
      item.terminal.dispose();
      if (restart) await this.terminal(p,undefined,item.directory);
    }
  }

  async history(p: Project,operationId?:string) {
    const check = checkChoice(p);
    const entries = p.journal.entries();
    const rows = entries.map(entry => ({
      label:new Date(entry.time).toLocaleString() + ' · ' + entry.source + ' · ' + (entry.transactionAction?.toUpperCase() || entry.action),
      description:[entry.profile || 'Base',entry.environment,entry.status,
        entry.cancelledItems ? entry.cancelledItems+' cancelled' : undefined].filter(Boolean).join(' · '),
      detail:[entry.requestId,entry.operationId,entry.batchId,entry.reviewed ? 'Reviewed' : undefined].filter(Boolean).join(' · '), entry,
    }));
    const item = operationId ? rows.find(row=>row.entry.operationId===operationId) :
      await vscode.window.showQuickPick(rows,{title:p.saved.label + ' · Activity History', matchOnDetail:true,
      placeHolder:'Find an operation or request ID'});
    if (!item) return;
    check();
    const {entry} = item;
    const review = entry.ended && !entry.transactionOpen && needsReview(entry);
    const choice = await vscode.window.showQuickPick([
      {label:entry.source + ' · ' + entry.action, description:entry.phase || entry.status, detail:entry.warning || entry.error},
      ...(outcomeDetails(entry) ? [{label:outcomeDetails(entry)}] : []),
      ...(!entry.ended && entry.source==='AI' && this.operations ?
        [{label:'Request Cancellation', detail:'Stop this job only. Check the result before retrying.', stop:true}] : []),
      ...entry.items.map(step => ({label:[step.path,step.destination].filter(Boolean).join(' → '), description:step.state, detail:step.sha256})),
      {label:'Check the actual server state before repeating an unconfirmed change.',
        detail:'Compare file bytes and both names after a move. For commands or SQL check their independent effects.'},
      ...(review ? [{label:'Mark Verification Reviewed', review:true}] : []),
    ],{ title: item.label + ' · ' + item.description, placeHolder:item.detail });
    if (choice && 'stop' in choice) {
      check();
      await confirm(p.label+' · Request cancellation?', 'Stop Operation',
        entry.action+' · '+entry.operationId+'\nA server process or committed change can survive cancellation.');
      check();
      if (!this.operations?.cancelFromEditor(p,entry.operationId)) {
        void vscode.window.showInformationMessage(p.label+' · This operation is no longer active. Check Activity History.');
      }
      return;
    }
    if (choice && 'review' in choice) {
      await confirm('Finish verification?', 'Mark Reviewed', 'This does not mark the operation as successful.');
      check();
      if (p.targetId !== entry.targetId) throw new Error('Select the original profile before reviewing this result.');
      for (const step of entry.items) {
        check();
        if (!step.backupId || (step.state !== 'unknown' && !step.backupPending)) continue;
        const selected = p.config;
        const config = selected.backup.location === 'local' ? {
          ...selected,
          // Reviewing a local copy is allowed after Disconnect. This check is
          // for local storage only. Never pass it to a transport.
          assertCurrent: () => {
            check();
            if (p.targetId !== entry.targetId || p.missingProfile || !p.policy.targetConfirmed || p.switching) {
              throw codeError('target_changed','Select and confirm the original profile before reviewing its copies.');
            }
          },
        } : selected;
        if (config.backup.location === 'remote' && !p.filesConnected) {
          throw codeError('session_required','Connect to the original file service before reviewing server backups.');
        }
        const release = async () => {
          const ctx = await backupContext(p.service,config);
          check();
          await releaseReviewedBackup(config,step.path,step.backupId!,ctx,step.state,entry.operationId,{
            started:step.releaseStarted,
            begin:async()=>{
              await p.journal.beginRelease(entry.operationId,step.backupId!);
              check();
            },
          });
        };
        if (config.backup.location === 'local') await release();
        else await p.run(config,'review backup',step.path,release);
        check();
      }
      await p.journal.review(entry.operationId);
    }
  }
}
