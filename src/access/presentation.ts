import type { Project } from './project';
import type { Entry } from './trace';

export const displayPolicy: Record<string, string> = {
  onConnect:'On Connect', manual:'Manual', disabled:'Disabled', policyRequired:'not configured',
  awaitingGrant:'Awaiting grant', granted:'Active', revoked:'Revoked', disconnected:'Disconnected',
  readyToConnect:'Ready to connect', blocked:'Blocked', untrusted:'Untrusted', automatic:'Automatic',
  askEveryTime:'Ask Every Time', fullAccess:'Full Access', approvedActions:'Approved Actions', readOnly:'Read Only',
};
export function projectDescription(project: Project) {
  const state = project.state();
  const access = project.policy.aiAccess;
  const mode = project.isRemote ? 'Remote' : 'Local';
  const ai = project.legacyFiles ? 'Legacy files · ' + displayPolicy[state] : !access || state === 'disabled' ? displayPolicy[state] : displayPolicy[access] + ' · ' + displayPolicy[state];
  return mode + ' · ' + (project.blocked ? 'Blocked' : project.filesConnected ? 'Connected' : 'Offline') + ' · AI ' + ai;
}

/** Leave room for ownership and environment on compact tree and status surfaces. */
export function compactName(name:string, max=20) {
  const clean = [...name.replace(/[\p{Cc}\p{Cf}]/gu,' ').replace(/\$\(/g,'$ (')];
  if (clean.length <= max) return clean.join('');
  return clean.slice(0,max-6).join('') + '…' + clean.slice(-5).join('');
}
export function treeCaption(project: Project) {
  return [project.environment,compactName(project.saved.label,18),
    project.profile && project.profile!==project.environment ? compactName(project.profile,14) : undefined].filter(Boolean).join(' · ');
}
export function automationSummary(project: Project) {
  const {watcher,uploadOnSave,downloadOnOpen} = project.config;
  const upload = !!(watcher?.files && watcher.autoUpload);
  const remove = !!(watcher?.files && watcher.autoDelete);
  const on = (value:unknown) => value ? 'on' : 'off';
  return {
    files: ['Upload on save ' + on(uploadOnSave),'Watcher ' + on(upload || remove),
      'Legacy MCP ' + (project.legacyFiles ? 'active (includes delete and move)' : 'off'),project.saved.encoding].join(' · '),
    events: ['Download on open ' + (downloadOnOpen === 'confirm' ? 'confirm' : on(downloadOnOpen)),
      'Watcher upload ' + on(upload),'delete ' + on(remove),'Auto rename ' + on(watcher?.autoRename)].join(' · '),
    status: !project.canAutomate() ? 'Paused' : upload || remove || uploadOnSave || downloadOnOpen || watcher?.autoRename ? 'Enabled' : 'Off',
  };
}

export function outcomeDetails(entry: Entry) {
  const label = (value: string) => value.replace(/([a-z])([A-Z])/g,'$1 $2').toLowerCase();
  return [
    entry.transactionAction?.toUpperCase(),
    entry.transactionState && (entry.transactionState==='active' && !entry.transactionOpen ?
      'Transaction was active at acknowledgement' : 'Transaction ' + label(entry.transactionState)),
    entry.transactionChange && label(entry.transactionChange),
    entry.previousTransactionState && 'Previous transaction ' + label(entry.previousTransactionState),
    entry.verified === false ? 'Not independently verified' : undefined,
    entry.verifyPreviousChanges && 'Check prior changes',
    entry.warning==='transaction_interrupted' && 'Connection closed without a confirmed transaction outcome',
    entry.interrupted && (entry.warning==='delivery_interrupted' ? 'Review delivery'
      : entry.status==='partial' ? 'Interrupted batch' : 'Interrupted operation'),
    entry.ended && !entry.reviewed && entry.items.some(item=>item.backupPending) && 'Review backup protection',
    entry.affectedRows !== undefined ? entry.affectedRows + (entry.affectedRows===1?' row affected':' rows affected') : undefined,
    entry.databaseId && 'Database ID ' + entry.databaseId,
    entry.reviewed && 'Reviewed',
  ].filter(Boolean).join(' · ');
}

/** Only display hints for this node. Actions always recheck the selected project. */
export function rootMenu(p: Project, tunnels: number): string {
  const flags = [p.isRemote ? 'managedRoot' : 'root'];
  const state = p.state();
  if (p.sshOptions) flags.push('ssh');
  if (tunnels) flags.push('stopTunnel');
  if (p.service.getAvailableProfiles().length || p.missingProfile) flags.push('profiles');
  if (!p.filesConnected || (p.sshOptions && !p.sshConnected)) flags.push('connect');
  if (p.connected) flags.push('disconnect');
  if (state === 'granted' || state === 'readyToConnect') flags.push('revoke');
  else if (p.connected && (state === 'awaitingGrant' || state === 'revoked') &&
           p.policy.aiAccess && p.policy.aiAccess !== 'disabled') flags.push('grant');
  return flags.join(':') + ':';
}

export function projectStatus(p:Project) {
  return [p.environment,projectDescription(p),compactName(p.saved.label),
    p.profile && p.profile !== p.environment ? compactName(p.profile,14) : undefined].filter(Boolean).join(' · ');
}
