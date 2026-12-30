import * as vscode from 'vscode';
import * as path from 'path';
import { activityStore, ActivityGroup, ActivityItem, activityCounts, groupAttentionCount,
  groupIsActive, itemNeedsAttention, relativeActivityPath } from './activity';
import { redactText } from '../security/redaction';
import type { Projects } from '../access/registry';
import type { Project } from '../access/project';
import { Entry, needsReview } from '../access/trace';
import { outcomeDetails } from '../access/presentation';
import { trusted } from '../access/guards';
import { COMMAND_ACTIVITY_OPEN, COMMAND_ACTIVITY_DETAILS, COMMAND_ACTIVITY_FILTER, COMMAND_ACTIVITY_CANCEL } from '../constants';

export const ACTIVITY_OPEN = COMMAND_ACTIVITY_OPEN;
export const ACTIVITY_DETAILS = COMMAND_ACTIVITY_DETAILS;
export const ACTIVITY_FILTER = COMMAND_ACTIVITY_FILTER;
export const ACTIVITY_CANCEL = COMMAND_ACTIVITY_CANCEL;
export type ActivityFilter = 'All' | 'Active' | 'Needs Attention';
type DateRow = {id:string;type:'date';date:string;count:number};
type SavedRow = {id:string;type:'saved';entry:Entry;project:Project;parent:DateRow};
export type QueueItem = { id: string; type: 'group'; group: ActivityGroup }
  | { id: string; type: 'connection'; group: ActivityGroup; connectionKey: string }
  | { id: string; type: 'item'; item: ActivityItem }
  | { id: string; type: 'issue'; group: ActivityGroup; index: number }
  | DateRow | SavedRow | { id:string; type:'step'; index:number; parent:SavedRow };

function attention(entry: Entry) {
  return !entry.reviewed && (!!entry.warning || (entry.status !== 'pending' && needsReview(entry)) ||
    entry.status === 'failed' || entry.status === 'partial');
}
function showAction(name: string) {
  if (name==='ssh_exec') return 'SSH command';
  if (name==='db_query') return 'MySQL query';
  if (name==='db_transaction') return 'MySQL transaction';
  const words = name.replace(/_/g,' ').replace(/([a-z])([A-Z])/g,'$1 $2');
  return words.charAt(0).toUpperCase()+words.slice(1);
}
function detail(entry: Entry) {
  return [entry.source,entry.profile || 'Base',entry.environment,entry.phase || entry.status,
    entry.ended ? (entry.ended-entry.time)+' ms' : undefined,
    entry.exitCode !== undefined ? 'Exit ' + entry.exitCode : undefined,
    outcomeDetails(entry),
    entry.cancelledItems ? entry.cancelledItems+' cancelled' : undefined,
    entry.warning,entry.error].filter(Boolean).join(' · ');
}

export class TransferQueueProvider implements vscode.TreeDataProvider<QueueItem>, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<QueueItem | undefined>();
  readonly onDidChangeTreeData = this.changed.event;
  filter: ActivityFilter = 'All';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly unsubscribe: () => void;
  private projects?: Projects;
  constructor() {
    this.unsubscribe = activityStore.onChange(() => {
      if (!this.timer) {
        this.timer = setTimeout(() => { this.timer = undefined; this.changed.fire(undefined); }, 100);
        this.timer.unref?.();
      }
    });
  }
  bind(projects: Projects) { this.projects = projects; this.changed.fire(undefined); }
  private history(date?:DateRow): QueueItem[] {
    if (!this.projects || !trusted()) return [];
    const groups = new Map<string,DateRow>();
    const records:SavedRow[] = [];
    for (const project of this.projects.all) {
      if (!project.active) continue;
      for (const entry of project.journal.entries()) {
        if (this.filter === 'Active' && entry.ended) continue;
        if (this.filter === 'Needs Attention' && !attention(entry)) continue;
        const time = new Date(entry.time);
        const day = new Date(time.getFullYear(),time.getMonth(),time.getDate()).getTime();
        const id = 'day-'+day;
        if (!date) {
          const row = groups.get(id) || {id,type:'date',date:time.toLocaleDateString(),count:0};
          ++row.count;
          groups.set(id,row);
        } else if (id===date.id) records.push({id:project.connectionId+'-'+entry.operationId,type:'saved',entry,project,parent:date});
      }
    }
    return date ? records.sort((a,b)=>b.entry.time-a.entry.time) : [...groups.values()].sort((a,b)=>b.id.localeCompare(a.id));
  }
  setFilter(filter: ActivityFilter): void { this.filter = filter; this.changed.fire(undefined); }
  // Keep the live queue for progress, cancellation and actionable errors.
  // Once recorded, a successful transfer appears only in its date group.
  private inHistory(group: ActivityGroup) {
    return !!this.projects && !!group.receipt && !groupIsActive(group) && !groupAttentionCount(group);
  }
  revealTarget(group: ActivityGroup): QueueItem | undefined {
    if (!this.inHistory(group)) return {id:group.id,type:'group',group};
    const ref = group.receipt!;
    const id = ref.connectionId + '-' + ref.operationId;
    for (const date of this.history()) {
      if (date.type !== 'date') continue;
      const row = this.history(date).find(candidate => candidate.id === id);
      if (row) return row;
    }
    return undefined;
  }
  clearCompleted(connectionId?: string): void { activityStore.clearCompleted(connectionId); }
  cancel(id: string): void {
    for (const group of activityStore.groups.values()) {
      for (const item of group.items.values()) if (item.id === id) {
        if (item.status === 'conflict') activityStore.cancel(group.id);
        else {
          item.cancel?.();
          if (item.status === 'pending') activityStore.update(item, { status: 'cancelled' });
        }
        return;
      }
    }
    activityStore.cancel(id);
  }
  getParent(node: QueueItem): QueueItem | undefined {
    if (node.type === 'date' || node.type === 'group') return undefined;
    if (node.type === 'saved' || node.type === 'step') return node.parent;
    const group = node.type === 'item' ? activityStore.groups.get(node.item.groupId) : node.group;
    if (!group) return undefined;
    if (node.type === 'item' && group.connections.size > 1) return { id: `${group.id}:${node.item.connection.key}`, type: 'connection', group, connectionKey: node.item.connection.key };
    if (node.type === 'issue' && group.connections.size > 1) {
      const connection = group.issueConnections.get(group.issues[node.index]);
      if (connection) return { id: `${group.id}:${connection.key}`, type: 'connection', group, connectionKey: connection.key };
    }
    return { id: group.id, type: 'group', group };
  }
  getChildren(node?: QueueItem): QueueItem[] {
    if (!node) return [...activityStore.groups.values()]
      .filter(group => group.entered && !this.inHistory(group) &&
        (this.filter === 'All' || (this.filter === 'Active' ? groupIsActive(group) : groupAttentionCount(group) > 0)))
      .sort((a, b) => Number(groupIsActive(b) || groupAttentionCount(b) > 0) - Number(groupIsActive(a) || groupAttentionCount(a) > 0) || b.startedAt - a.startedAt)
      .map<QueueItem>(group => ({ id: group.id, type: 'group', group })).concat(this.history());
    if (node.type === 'date') return this.history(node);
    if (node.type === 'step') return [];
    if (node.type === 'saved') return node.entry.items.map((_,index)=>({
      id:node.id+'-step-'+index,type:'step',index,parent:node,
    }));
    if (node.type === 'item' || node.type === 'issue') return [];
    const group = node.group;
    const issues: QueueItem[] = group.issues.flatMap((issue, index) => {
      const key = group.issueConnections.get(issue)?.key;
      const matches = node.type === 'connection' ? key === node.connectionKey : group.connections.size <= 1 || !key;
      return matches ? [{ type: 'issue' as const, id: `${group.id}:issue:${index}`, group, index }] : [];
    });
    if (node.type === 'group' && group.connections.size > 1) return [...issues, ...[...group.connections.keys()]
      .filter(key => this.filter !== 'Needs Attention' || group.issues.some(issue => group.issueConnections.get(issue)?.key === key)
        || [...group.items.values()].some(item => item.connection.key === key && itemNeedsAttention(item)))
      .map(connectionKey => ({ type: 'connection' as const, id: `${group.id}:${connectionKey}`, group, connectionKey }))];
    return [...issues, ...[...group.items.values()]
      .filter(item => (node.type !== 'connection' || item.connection.key === node.connectionKey) && (this.filter !== 'Needs Attention' || itemNeedsAttention(item)))
      .filter(item => item.kind !== 'mkdir' || item.status !== 'completed' || activityCounts(group).total === 0)
      .map(item => ({ id: item.id, type: 'item' as const, item }))];
  }
  getTreeItem(node: QueueItem): vscode.TreeItem {
    if (node.type === 'date') return {id:node.id,label:node.date,description:node.count+(node.count===1?' operation':' operations'),
      contextValue:'activityDate',iconPath:new vscode.ThemeIcon('history'),collapsibleState:vscode.TreeItemCollapsibleState.Expanded};
    if (node.type === 'saved' || node.type === 'step') {
      const {entry,project} = node.type === 'saved' ? node : node.parent;
      const details = detail(entry);
      const command = { command:'sftpSyncAI.activity.history',title:'Review Operation',
        arguments:[{connectionId:project.connectionId,operationId:entry.operationId}] };
      if (node.type === 'step') {
        const item = entry.items[node.index];
        const label = [item.path,item.destination].filter(Boolean).join(' → ');
        return {id:node.id,label:redactText(label),description:item.state.replace('_',' '),
          tooltip:redactText([details,label,item.sha256].filter(Boolean).join('\n')),contextValue:'activityStep',command};
      }
      const when = new Date(entry.time).toLocaleTimeString([],{hour:'2-digit',minute:'2-digit'});
      return {id:node.id,label:redactText(when+' · '+entry.source+' · '+(entry.transactionAction?.toUpperCase() || showAction(entry.action))),
        description:redactText([project.saved.label,entry.profile || 'Base',entry.environment,entry.phase || entry.status].join(' · ')),
        tooltip:redactText([project.saved.label,details,entry.requestId,entry.operationId].filter(Boolean).join('\n')),
        iconPath:new vscode.ThemeIcon(attention(entry)?'warning':!entry.ended?'sync~spin':entry.status==='completed'?'check':'circle-slash'),
        contextValue:'activitySaved',command,
        collapsibleState:entry.items.length?vscode.TreeItemCollapsibleState.Collapsed:vscode.TreeItemCollapsibleState.None};
    }
    if (node.type === 'group') {
      const group = node.group;
      const count = activityCounts(group);
      return { id: node.id, label: redactText(`${group.label} · ${[...group.connections.values()].map(connection => connection.label).join(', ')} · ${new Date(group.startedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`),
        description: `${count.total ? `${count.completed}/${count.total} files` : `${count.actions}/${group.items.size} actions`}${count.issues ? ` · ${count.issues} issues` : ''}`,
        iconPath: new vscode.ThemeIcon(count.conflicts || count.issues ? 'warning' : groupIsActive(group) ? 'sync~spin'
          : count.cancelled || (group.cancelRequested && !count.completed && !count.actions) ? 'close' : 'check'),
        contextValue: groupIsActive(group) ? 'activeOperation' : 'activityOperation',
        collapsibleState: groupIsActive(group) || count.issues ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.Collapsed };
    }
    if (node.type === 'connection') return { id: node.id, label: redactText(node.group.connections.get(node.connectionKey)?.label || ''),
      collapsibleState: vscode.TreeItemCollapsibleState.Expanded };
    if (node.type === 'issue') {
      const issue = node.group.issues[node.index];
      return { id: node.id, label: issue.title, description: issue.summary, iconPath: new vscode.ThemeIcon('warning'),
        collapsibleState: vscode.TreeItemCollapsibleState.None, command: { command: ACTIVITY_DETAILS, title: 'View Details', arguments: [node] } };
    }
    const item = node.item;
    const relative = relativeActivityPath(item);
    const icon = item.status === 'conflict' || itemNeedsAttention(item) ? 'warning'
      : item.status === 'running' ? 'sync~spin' : item.status === 'completed' ? 'check'
        : item.status === 'cancelled' || item.status === 'not-started' ? 'close' : 'clock';
    return { id: node.id, label: redactText(path.basename(item.localPath)),
      description: redactText(`${path.dirname(relative) === '.' ? '' : `${path.dirname(relative)} · `}${item.outcome || item.conflict?.status || item.status}`),
      tooltip: redactText([item.connection.description || item.connection.label, item.kind, item.localPath, item.remotePath,
        item.error?.summary, ...item.warnings, item.conflict?.staleReason].filter(Boolean).join('\n')),
      iconPath: new vscode.ThemeIcon(icon), contextValue: item.status === 'conflict' ? 'activityConflict'
        : item.status === 'running' || item.status === 'pending' ? 'activeTransfer' : 'transfer',
      collapsibleState: vscode.TreeItemCollapsibleState.None,
      command: { command: ACTIVITY_DETAILS, title: 'View Details', arguments: [node] } };
  }
  dispose(): void { this.projects=undefined; this.unsubscribe(); if (this.timer) clearTimeout(this.timer); this.changed.dispose?.(); }
}
export const transferQueueProvider = new TransferQueueProvider();
