import * as vscode from 'vscode';
import * as path from 'path';
import { getConfigurationSchema, validateConfiguration } from '../access/configuration';
import { trusted } from '../access/guards';
import { inScope } from '../access/scope';
import type { Projects } from '../access/registry';
import type { Project } from '../access/project';
import { localPathKey } from '../helper/localPaths';
import { executeSsh, sshActions } from '../ssh/commands';
import { workspaceBucketId } from '../fileHandlers/transfer/conflictStateStore';
import { Invoke, rejected } from './ipc';
import { changes, legacyNames } from './tools';
import { budgets, Job, Operations, safeFailure } from './operations';
import { OperationError, ToolData } from './operationContext';
import { localConflict } from './localConflicts';
import { Plan, planLocal, runLocal, UploadRunner, RemoteFileRunner } from './uploadBridge';
import type { RemoteMcp } from './remote';
import type { MysqlAdapter } from '../mysql/adapter';

const fileTools = new Set(['upload_files','move_files','rename_files','delete_files']);
const continuation = new Set(['uploads_wait','files_wait','files_cancel','ssh_wait','ssh_cancel','ssh_output','db_cancel','db_wait']);
const localOnly = new Set(['conflicts_submit_local','conflicts_acknowledge_local','conflicts_resolve','conflicts_wait']);
const nextSteps: Record<string,string> = {
  blocked:'Review the destination and block in SFTP: Project Access.',
  policyRequired:'SFTP: Manage AI Permissions', revoked:'SFTP: Grant AI Access', awaitingGrant:'SFTP: Grant AI Access',
  disabled:'SFTP: Manage AI Permissions', disconnected:'SFTP: Connect Project', untrusted:'Review Workspace Trust.',
};
function blocked(code:string,message:string,nextStep?:string): never {
  throw new OperationError(code,message,'blocked',undefined,nextStep);
}
function denied(code:string,message:string,nextStep?:string): never {
  throw new OperationError(code,message,'denied',undefined,nextStep);
}
function summary(p:Project) {
  return {connectionId:p.connectionId,name:p.saved.label,fileMode:p.saved.fileMode,profile:p.profile,environment:p.environment};
}

export function capabilities(p:Project, remote?:RemoteMcp) {
  const state = p.state();
  const allowed = state === 'granted' || state === 'readyToConnect';
  const config = p.config;
  const ssh = p.sshConnected, sftp = config.protocol === 'sftp' && p.sshClient?.hasSftp;
  const watcher = config.watcher;
  return {
    ok:true,workspace:p.folder.bucket,...summary(p),connectionMode:p.policy.connectionMode,aiAccess:p.policy.aiAccess ?? null,
    legacyFiles:p.legacyFiles, state, ...(allowed ? {sessionId:p.sessionId} : {nextStep:nextSteps[state]}),
    transports:{
      ssh:ssh ? 'connected' : 'disconnected',sftp:sftp ? 'connected' : 'disconnected',
      ...(config.protocol==='ftp'?{ftp:p.filesConnected?'connected':'disconnected'}:{}),
    },
    supports:{shell:p.terminals.size?'available':'unknown',exec:'unknown',sftp:sftp?'available':'unknown',forwarding:'unknown'},
    ...(p.isRemote ? remote?.capabilities(p) || {saveBehavior:p.saved.saveBehavior, replacement:'unknown'} : {
      automation:{uploadOnSave:!!config.uploadOnSave,downloadOnOpen:config.downloadOnOpen||false,
        watcherAutoUpload:!!(watcher?.files && watcher.autoUpload),watcherAutoDelete:!!(watcher?.files && watcher.autoDelete),
        watcherAutoRename:!!watcher?.autoRename,eligible:p.canAutomate()},
    }),
    encoding:p.saved.encoding,
    files:allowed ? p.legacyFiles ? [{path:'.',actions:['metadata','read','create','write','rename','move','delete']}] : p.policy.files : [],
    sshCommands:allowed && !p.legacyFiles ? p.policy.sshCommands : 'disabled',
    databaseAccess:allowed && !p.legacyFiles ? p.policy.databases.filter(d=>d.policy!=='disabled')
      .map(({databaseId,alias,policy})=>({databaseId,alias,policy})) : [],
    limits:{...budgets,commandTimeoutSeconds:p.policy.timeoutSeconds,editBytes:2097152,ipcBytes:4194304,
      pageBytes:65536,pageItems:100,dbRows:50,defaultWaitSeconds:30,maxWaitSeconds:60},
  };
}

function databases(p:Project) {
  const available = !!p.sshOptions && (p.sshConnected ||
    (!p.manual && p.policy.autoServices && p.policy.aiAccess === 'onConnect'));
  return (p.legacyFiles ? [] : p.policy.databases).filter(db=>db.policy!=='disabled').map(db=>({
    alias:db.alias,databaseId:db.databaseId,policy:db.policy,
    state:!available?'sessionRequired':db.host.startsWith('/')?'transportUnavailable':'readyToTest',
    capabilities:{boundParameters:true,transactions:true,readOnlyVerification:db.policy==='readOnly',maxRows:50,maxBytes:65536},
  }));
}

function secretFields(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([key,field]) => (
    /^(?:password|passphrase|privateKey|accessToken|apiKey|secret)$/i.test(key) &&
    typeof field === 'string' && !['','prompt','secretStorage'].includes(field)) ||
    (key === 'interactiveAuth' && Array.isArray(field)) || secretFields(field));
}

export interface Handlers {
  upload?: UploadRunner;
  files?: RemoteFileRunner;
  remote?: RemoteMcp;
  database?: Pick<MysqlAdapter,'execute'>;
}

export class McpHost {
  private prompted = new WeakSet<Project>();
  readonly operations: Operations;
  constructor(readonly projects: Projects, private handlers: Handlers = {}) {
    this.operations = new Operations(handlers.remote?.verify.bind(handlers.remote));
  }
  dispose() { this.operations.dispose(); this.handlers.remote?.dispose(); }

  private suggestPolicy(p:Project) {
    if (this.prompted.has(p)) return;
    this.prompted.add(p);
    const id = p.connectionId, generation = p.generation;
    void vscode.window.showInformationMessage(p.label + ' · Choose AI access to allow project tools.', 'Manage AI Permissions')
      .then(choice=>{
        if (choice && p.active && p.generation === generation && p.state() === 'policyRequired') {
          return vscode.commands.executeCommand('sftpSyncAI.manageAiPermissions',id);
        }
      });
  }
  private authorize(p:Project,name:string,input:ToolData,exchange:Parameters<Invoke>[0]) {
    const state = p.state();
    const legacy = legacyNames.includes(name) && p.legacyFiles;
    if (input.sessionId && input.sessionId !== p.sessionId) blocked('session_revoked','This is no longer the selected session.');
    if (state === 'blocked' || state === 'untrusted' || state === 'revoked') {
      denied('session_revoked','Access to this context has stopped.',nextSteps[state]);
    }
    if (state === 'policyRequired') {
      this.suggestPolicy(p);
      blocked('ai_policy_required','Choose an AI access policy in the editor.',nextSteps[state]);
    }
    if (state === 'disabled') denied('ai_disabled','The owner disabled AI access.',nextSteps[state]);
    if (state === 'disconnected') blocked('session_required','Connect the selected project in the editor.',nextSteps[state]);
    if (state === 'awaitingGrant') blocked('grant_required','Grant access for the current session.',nextSteps[state]);
    if (!legacy && !input.sessionId) blocked('session_required','Pass the session ID from get_capabilities.');
    if (!legacy && changes.has(name) && !input.requestId) blocked('request_id_required','Use a fresh UUID for this request.');
    if (p.switching && !continuation.has(name) && !this.operations.isRepeat(p,exchange,name,input) && !(p.finishing && (
      name.startsWith('conflicts_') || (name === 'db_transaction' && input.action !== 'begin')))) {
      blocked('switch_pending','A profile switch is pending. Finish or cancel the existing task.');
    }
    if (p.isRemote && ['upload_files','uploads_wait'].includes(name)) blocked('local_files_disabled','Use Remote text tools or manual file transfer.');
    if (p.isRemote && localOnly.has(name)) blocked('local_conflict_flow_disabled','Read the current Remote file and prepare a new change.');
    if (!p.isRemote && name.startsWith('remote_')) blocked('remote_workspace_required','Select a Remote connection first.');
    if (!continuation.has(name) && !name.startsWith('ssh_') && !name.startsWith('db_') && p.manual && !p.filesConnected) {
      blocked('session_required','Sign in to the file service first.');
    }
    if (name.startsWith('ssh_') && (p.policy.sshCommands === 'disabled' || p.legacyFiles)) {
      denied('ssh_disabled','SSH Commands is disabled.','SFTP: Manage SSH Actions');
    }
    if (name === 'ssh_exec' && !p.sshConnected && (!p.policy.autoServices || p.manual)) {
      blocked('session_required','Connect SSH in the editor before running commands.');
    }
  }

  readonly invoke: Invoke = async (exchange,name,input) => {
    exchange.check();
    if (name === 'get_configuration_schema') {
      try { return {data:{ok:true,...getConfigurationSchema(input.section,input.protocol)}}; }
      catch { blocked('unknown_section','Choose an existing configuration section.'); }
    }
    if (name === 'validate_configuration') {
      if (secretFields(input.configuration)) blocked('secret_input','Supply only non-secret options. Set credentials in Secret Storage.');
      return {data:{ok:true,...validateConfiguration(input.configuration,input.profile)}};
    }
    if (!trusted()) denied('workspace_untrusted','Review Workspace Trust in the editor.');
    const stores = this.projects.stores;
    const all = this.projects.all;
    if (name === 'conflicts_workspaces') {
      return {data:{ok:true,workspaces:stores.map(s=>({
        bucket:s.bucket,root:s.workspace,name:path.basename(s.workspace),
        connections:all.filter(p=>p.folder===s).map(summary),
      }))}};
    }
    const selected = stores.filter(s=>!input.workspace || s.bucket === input.workspace ||
      (legacyNames.includes(name) && (input.workspace === workspaceBucketId(s.workspace) ||
        (path.isAbsolute(input.workspace) && localPathKey(input.workspace) === localPathKey(s.workspace)))));
    if (!selected.length) blocked('wrong_workspace','Open the selected root and discover projects again.');
    if (selected.length > 1) blocked('ambiguous_workspace','Pass a unique bucket from conflicts_workspaces.');
    const store = selected[0];
    const candidates = all.filter(p=>p.folder === store && (!input.connectionId || p.connectionId === input.connectionId));
    let p: Project | undefined = candidates.length === 1 ? candidates[0] : undefined;
    let plan: Plan | undefined;
    if (!input.connectionId && !input.sessionId && legacyNames.includes(name)) {
      const locals = candidates.filter(c=>!c.isRemote);
      if (locals.length === 1) p = locals[0];
      else if (fileTools.has(name) && locals.length > 1) {
        plan = planLocal(locals,name,input);
        p = plan.project;
      } else if (input.operationId) {
        p = this.operations.ownerProject(exchange,input.operationId,locals);
      }
    }
    if (!p) {
      if (input.connectionId) blocked('wrong_connection','The selected connection is unavailable.');
      if (!candidates.length && fileTools.has(name)) {
        const data = rejected(new OperationError('connection_required','Set up a Local file connection first.', 'blocked'));
        return {data:{...data,files:(input.paths || input.files).map(()=>({status:'blocked'}))}};
      }
      if (!candidates.length) {
        throw new OperationError('connection_required','This folder has no configured connection.','blocked',
          {connections:[]},'Use SFTP: Set Up Project Access, choose New Local Connection or New Remote Connection, then refresh conflicts_workspaces.');
      }
      throw new OperationError('connection_required','Choose the connection ID from conflicts_workspaces.', 'blocked',
        {connections:candidates.map(summary)});
    }
    if (name === 'get_capabilities') return {data:capabilities(p,this.handlers.remote)};
    this.authorize(p,name,input,exchange);
    const guard = p.guard(p.generation,true);
    const check = () => {
      exchange.check();
      try { guard(); } catch { blocked('session_revoked','Access has changed. Read the current capabilities.'); }
    };
    check();
    if (name === 'ssh_actions') return {data:{ok:true,...sshActions(p,input.category)},check};
    if (name === 'db_list') {
      const selected = p, current = p.policy;
      return {data:{ok:true,databases:databases(p)},check:()=>{
        check();
        if (current !== selected.policy) blocked('session_revoked','Review the updated database policy.');
      }};
    }
    const databaseCall = name === 'db_query' || name === 'db_transaction';
    const db = databaseCall && !p.legacyFiles ? p.policy.databases.find(row=>row.databaseId===input.databaseId) : undefined;
    if (databaseCall) {
      if (!db || db.policy === 'disabled') denied('db_disabled','Database access is disabled.','SFTP: Manage Database Connections');
      if (!p.sshOptions || db.host.startsWith('/') || !this.handlers.database) {
        blocked('db_transport_unavailable','This database requires an SSH TCP channel.','Review the database address or use a separately authorized server CLI.');
      }
      if (!p.sshConnected && (p.manual || !p.policy.autoServices || p.policy.aiAccess !== 'onConnect')) {
        blocked('session_required','Connect SSH in the editor before using the database adapter.');
      }
    }
    if (!p.isRemote && fileTools.has(name)) plan ??= planLocal(candidates,name,input);
    const selectedProject = p;
    const action = async (job: Job) => {
      if (name === 'ssh_exec') return executeSsh(selectedProject,input,job);
      if (databaseCall && db) {
        const pages = await this.handlers.database!.execute(selectedProject,db,input,job);
        return job.databaseResult(pages);
      }
      if (selectedProject.isRemote && this.handlers.remote) return this.handlers.remote.invoke(selectedProject,name,input,job);
      if (plan) return runLocal(plan,job,this.handlers.upload,this.handlers.files);
      if (name.startsWith('conflicts_')) return localConflict(selectedProject,name,input,job);
      return blocked('unknown_tool','Review tools/list.');
    };
    if (continuation.has(name) || changes.has(name)) {
      return this.operations.dispatch(p,exchange,name,input,action,plan ? 'localPlan' : 'immediate');
    }
    const query = new Job(p,name,exchange,this.operations,input,true);
    try {
      const data = await inScope({service:p.service,ai:true,owner:exchange.owner,signal:query.signal,check:query.check,
        approveLocal:p.approveLocal.bind(p)},()=>action(query));
      const body = name.startsWith('remote_') ? {ok:true,status:'completed',terminal:true,result:data} : data;
      return {data:body,check:query.checkAccess};
    } catch (error) {
      check();
      return {data:rejected(safeFailure(error)),check};
    } finally { query.expire(); }
  };
}
