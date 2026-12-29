import * as vscode from 'vscode';
import type { Project } from '../access/project';
import { checkChoice, choose, Dismissed } from '../access/choices';

/** A command argument may select a connection, but cannot approve a destination change. */
export async function setProfile(project: Project, prepare?: () => Promise<void>) {
  const profiles = project.service.getAvailableProfiles();
  if (!profiles.length) {
    void vscode.window.showInformationMessage(project.label + ' · No other profile is configured.');
    return;
  }
  const check = checkChoice(project);
  const picked = await vscode.window.showQuickPick([null, ...profiles].map(profile => {
    const config = project.service.getConfig(profile);
    return { profile, label: profile || 'Base connection', description: config.host + ':' + config.port + ' · ' + config.remotePath,
      detail: profile === project.profile && !project.missingProfile ? 'Current profile' : undefined };
  }), {title: project.label + ' · Set Profile', ignoreFocusOut: true});
  if (!picked || (picked.profile === project.profile && !project.missingProfile)) return;
  check();
  project.setPaused(true);
  try {
    let finish = false;
    if (project.busy || project.service.isTransferring()) {
      const result = await choose(project.label + ' → ' + picked.label + ' · ' + picked.description, [
        ['stay', 'Stay on Current Profile', 'Keep the current session'],
        ['finish', 'Finish and Switch', 'Finish accepted work before closing terminals and tunnels'],
        ['cancel', 'Cancel Remaining and Switch', 'Stop pending work and review any unconfirmed changes'],
      ]);
      if (result === 'stay') throw new Dismissed();
      finish = result === 'finish';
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
    if (changed) void vscode.window.showInformationMessage(previous + ' → ' + project.label + ' · Review completed and unfinished work in Activity.');
  } finally { project.setPaused(false); }
}
