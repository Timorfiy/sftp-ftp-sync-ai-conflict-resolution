import * as vscode from 'vscode';
import * as path from 'path';
import { newConfig } from '../modules/config';
import { confirm, choose, ask, checkChoice, pickPort, absoluteServerPath, endpoint, Dismissed } from './choices';
import { requireTrust, validRelative, protectedPath } from './guards';
import type { Projects } from './registry';
import type { Project } from './project';
import { FileAction, FolderStore, newConnection, Policy, RemoteBinding, SavedConnection } from './state';
import { codeError } from './storage';
import { displayPolicy } from './presentation';

export async function folderChoice(registry: Projects) {
  const stores = registry.stores;
  if (!stores.length) throw codeError('workspace_required', 'Open a trusted local folder for your project.');
  if (stores.length === 1) return stores[0];
  const selection = await vscode.window.showQuickPick(stores.map(store => ({
    label: path.basename(store.workspace), description: store.workspace, store,
  })), {title: 'Select a workspace folder'});
  if (!selection) throw new Dismissed();
  return selection.store;
}

async function remoteLogin(title: string, previous?: Partial<RemoteBinding>) {
  const host = await ask(title, 'SSH server name or IP address', previous?.host, value => !!value && !/[\s\\/]/.test(value));
  const port = await pickPort(title, previous?.port || 22);
  const username = await ask(title, 'SSH username', previous?.username);
  const method = await choose(title + ' · Authentication', [
    ['password', 'Password', 'Enter at sign-in'],
    ['key', 'Private Key', 'Choose a local file'],
    ['agent', 'SSH Agent', 'Use a local agent without forwarding'],
    ['interactive', 'Keyboard Interactive', 'Answer each server prompt at sign-in'],
  ]);
  let privateKeyPath: string | undefined;
  let agent: string | undefined;
  if (method === 'key') {
    const picked = await vscode.window.showOpenDialog({title:'Choose a local private key', canSelectMany:false, canSelectFiles:true});
    if (picked?.[0]?.scheme !== 'file') throw new Dismissed();
    privateKeyPath = picked[0].fsPath;
  } else if (method === 'agent') {
    agent = await ask(title, 'Local agent socket, pipe or environment variable', previous?.agent || '$SSH_AUTH_SOCK');
  }
  return { host, port, username, privateKeyPath, agent, interactiveAuth: method === 'interactive' };
}

function currentRemote(project: Project) {
  return project.isRemote && project.profile ? project.saved.remoteProfiles?.[project.profile] : project.saved.remote;
}

async function remoteSetup(store: FolderStore, previous?: Project, newProfile?: string) {
  const title = 'Remote · ' + path.basename(store.workspace);
  const check = previous ? checkChoice(previous) : requireTrust;
  const old = previous ? currentRemote(previous) : undefined;
  const name = previous && newProfile ? previous.saved.label : await ask(title, 'Connection name', previous?.saved.label || path.basename(store.workspace));
  const first = await remoteLogin(title, old || previous?.sshOptions);
  const via = await choose(title + ' · Route', [
    ['direct', 'Direct SSH', 'Use this server for files'],
    ['hop', 'Add a Jump', 'Connect through this server to another SSH host'],
  ]);
  const hop: RemoteBinding['hop'] = [];
  if (via === 'hop') {
    do {
      hop.push(await remoteLogin(title + ' · Next host', old?.hop?.[hop.length]));
    } while (hop.length < 16 && await choose(title, [['final', 'Use as Final Server'], ['next', 'Add Another Jump']]) === 'next');
  }
  const remotePath = await ask(title, 'Absolute SFTP root', old?.remotePath || previous?.config.remotePath || '/', absoluteServerPath);
  const workingDirectory = await ask(title, 'Absolute shell directory for the same site, or leave empty if unknown',
    old?.workingDirectory || remotePath, value => !value || absoluteServerPath(value));
  const location = await choose(title + ' · Backups', [
    ['local', 'Local', 'Keep copies outside the project and cache'],
    ['remote', 'Remote', 'Use a private server directory'],
    ['off', 'Disabled', 'No recovery copies'],
  ]);
  const folder = location === 'remote'
    ? await ask(title, 'Absolute nonpublic server backup directory', old?.backup.folder || '', absoluteServerPath)
    : 'backups';
  const binding: RemoteBinding = { name, ...first, hop: hop.length ? hop : undefined, remotePath, workingDirectory: workingDirectory || undefined,
    backup: { enabled: location !== 'off', location: location === 'remote' ? 'remote' : 'local', versions: 100,
      onDelete: false, folder }, ignore:old?.ignore };
  const labels = [first, ...hop].map(node => node.username + '@' + node.host + ':' + node.port);
  await confirm(title + ' · Save ' + name + '?', 'Save Connection', [
    (newProfile ? newProfile + ' · ' : '') + 'Manual sign-in · AI access requires a separate decision.',
    labels.join(' → '), 'SFTP ' + remotePath, 'Shell ' + (workingDirectory || 'not mapped'),
    'Backups ' + location + (location === 'off' ? '' : ' · 100 versions · delete protection off'),
    'Opened files are cached privately outside the project. Editor history and other extensions can retain copies.',
    previous && !previous.isRemote ? 'Local automation for this service stops. Existing local files and the JSON entry stay in place.' : '',
  ].filter(Boolean).join('\n'));
  check();
  requireTrust();
  if (previous?.busy) throw codeError('busy', 'Finish or cancel active work before changing file mode.');
  const saved = previous?.saved || newConnection(name);
  const profile = newProfile || (previous?.isRemote ? previous.profile : null);
  if (previous && !previous.isRemote) saved.localProfile = previous.profile;
  if (previous) previous.dispose();
  if (!previous) store.state.connections.push(saved);
  saved.fileMode = 'remote';
  saved.label = name;
  if (profile) saved.remoteProfiles = {...saved.remoteProfiles, [profile]:binding};
  else saved.remote = binding;
  saved.profile = profile;
  await store.save();
  return saved;
}

async function configureBackups(registry: Projects, project: Project) {
  const check = checkChoice(project);
  if (!project.isRemote) {
    await vscode.commands.executeCommand('sftpSyncAI.config');
    return;
  }
  const remote = currentRemote(project)!;
  const location = await choose('Backups · ' + project.label, [
    ['local', 'Local', 'Private storage on this computer'], ['remote', 'Remote', 'Private directory on this server'],
    ['off', 'Disabled', 'No new copies'],
  ]);
  const versions = location === 'off' ? 0 : Number(await ask('Backups', 'Versions per file (0 disables copies)',
    String(remote.backup.versions), value => /^\d{1,6}$/.test(value)));
  const onDelete = versions > 0 && await choose('Backups', [
    ['no', 'Back Up Replacements Only'], ['yes', 'Require Backups Before Deleting Files'],
  ]) === 'yes';
  const folder = location === 'remote' ? await ask('Backups', 'Private absolute server directory outside the site',
    remote.backup.location === 'remote' ? remote.backup.folder : '', absoluteServerPath) : 'backups';
  await confirm(project.label + ' · Update backups?', 'Apply',
    'Location ' + location + ' · ' + versions + ' versions · delete protection ' + (onDelete ? 'on' : 'off') +
    (location === 'remote' ? '\nConfirm that ' + folder + ' is private and not served by a website.' : '') +
    '\nThe session will close. Existing backups stay in place.');
  check();
  if (project.busy) throw codeError('busy', 'Finish current work before changing backups.');
  remote.backup = {enabled: versions > 0, location:location === 'remote' ? 'remote' : 'local', versions, folder, onDelete};
  project.policy.privateBackupConfirmed = location === 'remote';
  project.policy.privateBackupFolder = location === 'remote' ? folder : undefined;
  await project.folder.save();
  await registry.reload(project.folder.workspace);
}

export async function setup(registry: Projects) {
  const store = await folderChoice(registry);
  if (store.failed) {
    await confirm('Recover private settings?', 'Preserve and Reset',
      'The unreadable record will be kept separately. All access stays blocked until you explicitly enable it. Restore a known good copy instead if one is available.');
    await store.resetDamaged();
    await registry.reload(store.workspace);
    return;
  }
  const existing = registry.all.filter(project => project.folder === store);
  const item = await vscode.window.showQuickPick([
    ...existing.map(project => ({ label:project.label, description: (project.isRemote ? 'Remote' : 'Local') + ' · ' + endpoint(project), project })),
    { label:'New Local Connection', description:'Create or open the project configuration', kindId:'local' },
    { label:'New Remote Connection', description:'Manual SSH · no local site copy', kindId:'remote' },
    { label:'Restore a Saved Connection', description:'Reattach a moved project without restoring live access', kindId:'restore' },
  ], {title:'Set Up Project Access · ' + path.basename(store.workspace), ignoreFocusOut:true});
  if (!item) return;
  if ('project' in item) return item.project;
  if (item.kindId === 'restore') {
    const records = (await store.savedElsewhere()).filter(old => old.fileMode === 'remote' && old.remote ||
      old.localKey && existing.some(p=>!p.isRemote && p.saved.localKey===old.localKey));
    if (!records.length) throw new Error('No matching saved connection. Open the original Local configuration or create a new Remote connection.');
    const row = await vscode.window.showQuickPick(records.map(saved=>({
      label:saved.label, description:saved.fileMode + ' · ' + (saved.profile || 'Base'),
      detail:saved.fileMode === 'remote' ? saved.remote!.host + ' · ' + saved.remote!.remotePath : 'Matching Local service', saved,
    })),{title:'Select the previous connection'});
    if (!row) return;
    const old = row.saved;
    const local = old.fileMode === 'local' ? existing.find(p=>p.saved.localKey===old.localKey) : undefined;
    await confirm('Restore ' + old.label + ' in ' + path.basename(store.workspace) + '?', 'Restore Connection',
      'Review the destination and permissions before reconnecting. No working files, live access or credentials will be moved. The previous binding stays separate.');
    requireTrust();
    if (local?.busy) throw new Error('Finish current work before restoring a configuration.');
    const restored = local?.saved || newConnection(old.label);
    if (local) local.dispose();
    else {
      restored.remote = old.remote;
      restored.remoteProfiles = old.remoteProfiles;
      store.state.connections.push(restored);
    }
    restored.profile = old.profile;
    restored.blocked = true;
    restored.encoding = old.encoding;
    restored.saveBehavior = 'local';
    await store.save();
    await registry.reload(store.workspace);
    return registry.all.find(p=>p.connectionId === restored.id);
  }
  if (item.kindId === 'local') {
    await confirm('Set up Local in ' + path.basename(store.workspace) + '?', 'Open Configuration',
      'Your saved files can be uploaded by the file events enabled in .vscode/sftp.json. Existing settings will be preserved.');
    await newConfig(store.workspace);
    return;
  }
  const saved = await remoteSetup(store);
  await registry.reload(store.workspace);
  return registry.all.find(p => p.connectionId === saved.id);
}

export async function placement(registry: Projects, project: Project) {
  const check = checkChoice(project);
  if (project.busy) throw codeError('busy', 'Finish or cancel active work before changing file mode.');
  const selection = await choose('File mode · ' + project.label, [
    ['remote', project.isRemote ? 'Edit Remote Connection' : 'Switch to Remote', 'Manual sign-in'],
    ...(project.isRemote && project.saved.localKey ? [['local', 'Return to Local', 'Keep the old project files'] as const] : []),
  ]);
  if (selection === 'remote') await remoteSetup(project.folder, project);
  else {
    await confirm('Return to Local?', 'Use Local',
      'Check existing files before enabling automatic transfers. No files will be synchronized now.');
    check();
    project.dispose();
    project.saved.fileMode = 'local';
    project.saved.profile = project.saved.localProfile || null;
    project.saved.blocked = true;
    await project.folder.save();
  }
  await registry.reload(project.folder.workspace);
}

export async function setOptions(registry: Projects, project: Project) {
  const check = checkChoice(project);
  const policy = { ...project.policy };
  const option = await choose('Project settings · ' + project.label, [
    ['environment', 'Environment', policy.environment],
    ...(!project.isRemote ? [['mode', 'Connection Mode', policy.connectionMode] as const] : []),
    ['encoding', 'Text Encoding', project.saved.encoding],
    ...(project.isRemote ? [['save', 'Ctrl+S', project.saved.saveBehavior] as const] : []),
    ...(project.isRemote ? [['addProfile', 'Add Remote Profile'] as const, ['exclusions','Remote Exclusions'] as const] : []),
    ['directory', 'Map Shell Directory', policy.workingDirectory || project.sshOptions?.workingDirectory || 'Unknown'],
    ['backup', 'Backups', project.config.backup.enabled ? project.config.backup.location : 'Off'],
    ['private', 'Private Staging Directory', policy.privateDirectory || 'Not set'],
    ...(project.config.backup.location === 'remote' ? [['confirmBackup', 'Confirm Server Backup Privacy'] as const] : []),
    ...(project.isRemote ? [['direct', 'Direct Overwrite', policy.directOverwrite ? 'Allowed when required' : 'Off'] as const] : []),
    ['timing', 'Execution Limit', policy.timeoutSeconds + ' seconds'],
    ['placement', 'File Mode and Destination', project.isRemote ? 'Remote' : 'Local'],
  ]);
  if (option === 'placement') return placement(registry, project);
  if (option === 'addProfile') {
    const name = await ask(project.label,'Unique profile name','', value=>!!value &&
      !['__proto__','prototype','constructor'].includes(value) && !project.service.getAvailableProfiles().includes(value));
    check();
    await remoteSetup(project.folder,project,name);
    return registry.reload(project.folder.workspace);
  }
  if (option === 'exclusions') {
    const remote = currentRemote(project)!;
    const patterns = await ask('Remote Exclusions','Relative ignore patterns separated by commas',
      (remote.ignore || []).join(', '),()=>true);
    await confirm(project.label + ' · Update exclusions?', 'Apply', 'The current session will close. Cached work stays on disk.');
    check();
    if (project.busy) throw new Error('Finish current work first.');
    remote.ignore = patterns.split(',').map(s=>s.trim()).filter(Boolean);
    await project.folder.save();
    return registry.reload(project.folder.workspace);
  }
  if (option === 'backup') return configureBackups(registry, project);
  if (option === 'encoding' || option === 'save') {
    const next: Partial<SavedConnection> = option === 'encoding'
      ? {encoding: await choose<SavedConnection['encoding']>('Preferred encoding · Files are not converted', [['utf-8','UTF-8'],['windows-1251','Windows-1251']])}
      : {saveBehavior:await choose<SavedConnection['saveBehavior']>('Explicit Ctrl+S · Auto Save always stays local', [['local','Save locally'],['server','Save to server']])};
    check();
    Object.assign(project.saved, next);
    await project.folder.save();
    registry.changed(project,'state');
    return;
  }
  if (option === 'mode') policy.connectionMode = await choose('Sign-in mode', [
    ['automatic', 'Automatic', 'New file events can sign in'], ['manual', 'Manual', 'Only after Connect Project'],
  ]);
  if (option === 'environment') {
    policy.environment = await choose('Environment', [['unknown','Unknown'],['DEV','DEV'],['PROD','PROD']]);
    if (policy.environment !== 'DEV') policy.askChanges = true;
  }
  if (option === 'directory') {
    const directory = await ask('Shell mapping', 'Absolute path in the SSH shell', project.sshOptions?.workingDirectory, absoluteServerPath);
    await confirm('Confirm the same site in both services?', 'Confirm Mapping',
      'Files ' + endpoint(project) + ' · ' + project.config.remotePath + '\nShell ' + endpoint(project, true) + ' · ' + directory +
      '\nMatching files alone do not prove that the two directories identify the same site.');
    policy.directoryConfirmed = true;
    policy.workingDirectory = directory;
  }
  if (option === 'private') {
    const directory = await ask('Staging directory', 'Existing private absolute path outside the site or empty to clear',
      policy.privateDirectory || '', value => !value || absoluteServerPath(value));
    if (directory) await confirm('Use a private staging directory?', 'Confirm Private Directory',
      endpoint(project) + ' · ' + directory + '\nVerify that no web server publishes this directory. The extension will also check its permissions.');
    policy.privateDirectory = directory || undefined;
  }
  if (option === 'confirmBackup') {
    await confirm('Confirm server backup privacy?', 'Confirm Private Backups',
      endpoint(project) + ' · ' + project.config.backup.folder + '\nOnly continue if this location is private and not served over the web.');
    policy.privateBackupConfirmed = true;
    policy.privateBackupFolder = project.config.backup.folder;
  }
  if (option === 'direct') {
    policy.directOverwrite = await choose(project.label + ' · Advanced Save Options', [
      ['off', 'Require Safe Replacement'], ['on', 'Allow direct overwrite when safe replacement is unavailable'],
    ]) === 'on';
    if (policy.directOverwrite) await confirm('A broken transfer may leave an empty or partial live file.', 'Allow Direct Overwrite',
      endpoint(project) + '\nBackups ' + (project.config.backup.enabled && project.config.backup.versions ? project.config.backup.location : 'off') +
      '\nAn interruption can cause downtime. Safe replacement still takes priority.');
  }
  if (option === 'timing') policy.timeoutSeconds = Number(await ask('Command and SQL limit', 'Execution time in seconds (1–86400)',
    String(policy.timeoutSeconds), value => /^\d+$/.test(value) && Number(value) > 0 && Number(value) <= 86400));
  check();
  await project.changePolicy(policy);
}

export async function permissions(project: Project) {
  const check = checkChoice(project);
  const next: Policy = { ...project.policy };
  next.aiAccess = await choose<NonNullable<Policy['aiAccess']>>('AI Access · ' + project.label, [
    ['manual', 'Manual', 'Grant after connecting, for this session only'],
    ['disabled', 'Disabled', 'No protected AI operations'],
    ['onConnect', 'On Connect', 'All connected agents share these permissions'],
  ]);
  if (next.aiAccess !== 'disabled') {
    const level = await choose('File access · ' + project.label, [
      ['none', 'No Files'], ['metadata', 'Metadata Only'], ['read', 'Read and Search'],
      ['edit', 'Read and Edit'], ['all', 'Read, Edit, Rename, Move and Delete'], ['custom', 'Choose Actions'],
    ]);
    const actions: FileAction[] = level === 'none' ? [] : ['metadata'];
    if (['read', 'edit', 'all'].includes(level)) actions.push('read');
    if (['edit', 'all'].includes(level)) actions.push('write', 'create', 'createParents');
    if (level === 'all') actions.push('rename', 'move', 'delete');
    if (level === 'custom') {
      const picked = await vscode.window.showQuickPick(['read','write','create','createParents','rename','move','delete'],
        {canPickMany:true, title:'Allowed file actions · existing-file changes also require read'});
      if (!picked) return;
      actions.push(...picked as FileAction[]);
    }
    const paths = actions.length ? (await ask('File access · ' + project.label,
      'Allowed folders separated by commas. Use . for the root.', next.files.map(rule => rule.path).join(', ') || '.',
      value => value.split(',').every(item => validRelative(item.trim(), true) && !protectedPath(item.trim(), true))))
      .split(',').map(p => p.trim()) : [];
    next.files = [...new Set(paths)].map(p => ({path:p,actions}));
    if (actions.some(a => !['metadata','read'].includes(a))) {
      if (project.isRemote) next.askChanges = await choose('Remote changes · ' + project.environment, [
        ['ask','Review Each Change'], ['allow','Allow Changes in Selected Folders'],
      ]) === 'ask';
      await confirm('Agents can change files in ' + project.label + '.', 'Allow File Changes',
        'Writing executable files may grant control of the site. Authorized content will be sent to the AI client.\n' +
        endpoint(project) + '\n' + paths.join(', ') + ' · ' + actions.join(', '));
    }
  }
  await confirm(project.label + ' · Apply AI access?', 'Apply Access',
    endpoint(project) + '\n' + displayPolicy[next.aiAccess] + ' · ' + (next.aiAccess === 'disabled' ? 'All AI access blocked' :
      (next.files.map(r => r.path + ' · ' + r.actions.join(', ')).join('\n') || 'No AI file access') + '\nSSH ' + displayPolicy[next.sshCommands] +
      ' · ' + next.databases.length + ' database profiles') +
      '\nApplies to all agents on this connection and profile. Automatic file events are independent.');
  check();
  await project.changePolicy(next);
}
