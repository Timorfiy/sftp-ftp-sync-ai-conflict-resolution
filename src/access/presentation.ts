import type { Project } from './project';

export const displayPolicy: Record<string, string> = {
  onConnect:'On Connect', manual:'Manual', disabled:'Disabled', policyRequired:'Choose access',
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

export function projectStatus(p:Project) {
  return [p.environment,projectDescription(p),compactName(p.saved.label),
    p.profile && p.profile !== p.environment ? compactName(p.profile,14) : undefined].filter(Boolean).join(' · ');
}
