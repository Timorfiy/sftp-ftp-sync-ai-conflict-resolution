import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { checkChoice } from '../access/choices';
import type { Entry } from '../access/trace';
import type { ServiceConfig } from '../core/fileService';

function destination(config: ServiceConfig) {
  const route = [config,...(Array.isArray(config.hop) ? config.hop : config.hop ? [config.hop] : [])];
  return route.map(host=>host.username+'@'+host.host+':'+(host.port ?? 22)).join(' → ')+' · '+config.remotePath;
}

function countLabel(count:number,noun:string) { return count+' '+noun+(count===1?'':'s'); }

export function progressSummary(entries: Entry[], final = false) {
  let confirmed = 0, pending = 0, check = 0, refused = 0, conflicts = 0;
  for (const entry of entries) {
    for (const item of entry.items) {
      switch (item.state) {
        case 'confirmed': ++confirmed; break;
        case 'conflict': ++conflicts; break;
        case 'not_sent': ++pending; break;
        case 'unknown': case 'sending': ++check; break;
        case 'refused': case 'skipped': ++refused; break;
      }
    }
  }
  const counts = [confirmed+' confirmed', pending+(final?' not sent':' remaining')];
  if (check) counts.push(check+' awaiting verification');
  if (conflicts) counts.push(conflicts+' in conflict');
  if (refused) counts.push(refused+' skipped or refused');
  return counts.join(' · ');
}

/** A command argument may select a connection, but cannot approve a destination change. */
export async function setProfile(project: Project, prepare?: () => Promise<void>,
  resources?: () => {tunnels:number; transactions:number}) {
  const profiles = project.service.getAvailableProfiles();
  if (!profiles.length && !project.missingProfile) {
    void vscode.window.showInformationMessage(project.label + ' · No other profile is configured.');
    return;
  }
  const check = checkChoice(project);
  const picked = await vscode.window.showQuickPick([null, ...profiles].map(profile => {
    const config = project.service.getConfig(profile);
    return { profile, label: profile || 'Base connection', description: destination(config),
      detail: profile === project.profile && !project.missingProfile ? 'Current profile' : undefined };
  }), {title: project.label + ' · Set Profile', ignoreFocusOut: true});
  if (!picked || (picked.profile === project.profile && !project.missingProfile)) return;
  check();
  project.setPaused(true);
  try {
    let finish = false;
    const active = project.journal.entries().filter(entry=>!entry.ended && entry.targetId===project.targetId);
    if (project.busy || project.service.isTransferring()) {
      const owned = resources?.();
      const approvals = active.filter(entry=>entry.phase==='awaitingApproval').length;
      const count = Math.max(active.length,project.pendingCount - (owned?.transactions || 0));
      const result = await vscode.window.showQuickPick([
        {label:'Stay on Current Profile', value:'stay', description:'Keep this session',
          detail:'From · ' + destination(project.config)},
        {label:'Finish and Switch',value:'finish',description:'Finish work and explicitly commit or roll back open transactions',
          detail:'To · ' + picked.description},
        {label:'Cancel Remaining and Switch',value:'cancel',description:'Stop pending actions. Verify any in-flight changes.',
          detail:'Switching closes '+countLabel(project.terminals.size,'terminal')+', '+countLabel(owned?.tunnels ?? 0,'tunnel')+
            ' and '+countLabel(owned?.transactions ?? 0,'transaction session')+'. No automatic commit.'},
      ],{title:project.label+' → '+picked.label,ignoreFocusOut:true,
        placeHolder:count+' active · '+approvals+' awaiting approval · '+progressSummary(active)});
      if (!result || result.value==='stay') return;
      finish = result.value==='finish';
      check();
    }
    await prepare?.();
    check();
    const previous = project.label;
    const run = () => project.switchProfile(picked.profile, finish);
    const changed = finish ? await vscode.window.withProgress({
      location: vscode.ProgressLocation.Notification, cancellable: true, title: previous + ' · Waiting for active tasks and decisions',
    }, async (_, token) => {
      const stop = token.onCancellationRequested(() => project.cancelSwitch());
      try { return await run(); } finally { stop.dispose(); }
    }) : await run();
    if (changed) {
      const result = active.length ? ' · ' + progressSummary(active,true) : '';
      void vscode.window.showInformationMessage(previous + ' → ' + project.label + result + ' · Review Activity.');
    }
  } finally { project.setPaused(false); }
}
