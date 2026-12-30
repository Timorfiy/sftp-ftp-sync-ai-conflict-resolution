import * as vscode from 'vscode';
import { posix } from 'path';
import type { ExplorerItem, ExplorerRoot } from '../modules/remoteExplorer/treeDataProvider';
import { UResource } from '../core';
import type { ProjectControls } from '../access/controls';
import { projectDescription, rootMenu, treeCaption } from '../access/presentation';
import { Project } from '../access/project';
import { ask, confirm, Dismissed } from '../access/choices';
import { requireTrust, validRelative } from '../access/guards';
import { codeError } from '../access/storage';
import { redactedErrorMessage } from '../security/redaction';
import { RemoteDocuments } from './documents';
import { removeRemoteFile, renameRemoteFile } from './fileActions';
import { RemoteTransfers } from './transfers';
import { closeDirectoryCursor, remoteFiles } from './files';
import { textEncoding } from './text';
import app from '../app';

export interface RemoteNode {
  project: Project;
  generation: number;
  path: string;
  kind: 'changeList' | 'connect' | 'file' | 'directory' | 'more' | 'error';
  next?: string;
  message?: string;
}
interface Page {
  project: Project;
  files: ExplorerItem[];
  cursor?: string;
  pending?: Promise<void>;
}

/** Additional nodes in the existing Remote Explorer. No indexing and no implicit logins. */
export class RemoteView {
  private pages = new Map<ExplorerItem,Page>();
  private entries = new WeakSet<ExplorerItem>();
  private transfers: RemoteTransfers;

  constructor(private ui: ProjectControls, private documents: RemoteDocuments) {
    this.transfers = new RemoteTransfers(documents);
    ui.add('openRemoteFile', async (p,item)=>{
      const file = await this.target(p,item,false);
      await documents.open(p,file);
    });
    ui.add('remoteUploadFiles',async (p,item)=>this.transfers.upload(p,await this.target(p,item,true)));
    ui.add('remoteReplace',async (p,item)=>this.transfers.replace(p,await this.target(p,item,false)));
    ui.add('remoteDownloadAs',async (p,item)=>this.transfers.download(p,await this.target(p,item,false)));
    ui.add('remoteMore',async (p,item)=>{
      const node = this.node(p,item);
      if (node?.kind !== 'more' || !node.next || !item.parent) return;
      const page = this.pages.get(item.parent);
      if (!page || page.cursor !== node.next || page.pending) return;
      await this.fetch(p,item.parent,page,node.path);
      await app.remoteExplorer.refreshLoaded(item.parent);
    });
  }

  async fileAction(action:'delete'|'rename',item?:ExplorerItem,items?:ExplorerItem[]) {
    const selected = item?.managed;
    const active = !item && this.documents.activeFile();
    if (!selected && !active) return false;
    requireTrust();
    if (items && items.length>1) throw new Error('Review one server file at a time.');
    const project = selected ? this.ui.projects.all.find(p=>p===selected.project) : active && active.project;
    if (!project || !project.active) throw codeError('session_revoked','Refresh the selected project.');
    const file = item ? await this.target(project,item,false) : active && active.file;
    if (!file) throw new Error('Select one Remote file.');
    try {
      if (action==='delete') await removeRemoteFile(project,this.documents,file);
      else await renameRemoteFile(project,this.documents,file);
    } catch (error) { if (!(error instanceof Dismissed)) throw error; }
    return true;
  }

  private node(p:Project, item: ExplorerItem): RemoteNode | undefined {
    const node = item.managed;
    if (!this.entries.has(item) || !node || p !== node.project || node.generation !== p.generation ||
        item.resource.remoteId !== p.service.id) {
      throw codeError('session_revoked','This item has changed. Refresh Remote Explorer.');
    }
    return node;
  }
  private async target(p:Project,item:any,directory:boolean) {
    if (!p.isRemote) throw new Error('Choose a Remote connection for this action.');
    if (item?.resource) {
      if (directory && item.explorerContext?.fileService === p.service && item.resource.remoteId === p.service.id) return '.';
      const node = this.node(p,item);
      if (node?.kind !== (directory ? 'directory' : 'file')) throw new Error('Select a matching Remote item.');
      return node.path;
    }
    const guard = p.guard();
    const relative = await ask(p.label,directory?'Remote directory relative to the project root':'File path relative to the Remote root',
      directory?'.':'',value=>validRelative(value,directory));
    guard();
    return relative;
  }

  rootContext(project: Project) {
    return rootMenu(project, this.ui.tunnels.list(project).length);
  }

  describe(project:Project,item:ExplorerItem):vscode.TreeItem {
    const node = item.managed;
    if (!node) {
      const count = this.documents.list(project).length;
      return { label:treeCaption(project), accessibilityInformation:{label:project.label+' · '+projectDescription(project)},
        description:projectDescription(project) + (count ? ' · ' + count + ' unpublished' : ''),
        resourceUri:item.resource.uri,iconPath:new vscode.ThemeIcon('server-environment'),
        contextValue:this.rootContext(project),collapsibleState:vscode.TreeItemCollapsibleState.Collapsed,
        tooltip:project.label + '\n' + project.config.host + ':' + project.config.port + ' · ' + project.config.remotePath +
          '\n' + projectDescription(project) };
    }
    const action = (id:string, title:string) => ({command:'sftpSyncAI.' + id,title,arguments:[item]});
    switch(node.kind) {
      case 'more': return {label:'Load More…',contextValue:'managedMore',iconPath:new vscode.ThemeIcon('ellipsis'),command:action('remoteMore','Load More')};
      case 'changeList': return {
        label:'Unpublished Changes', description:String(this.documents.list(project).length), iconPath:new vscode.ThemeIcon('diff'),
        contextValue:'managedChanges',command:{command:'sftpSyncAI.unpublishedChanges',title:'Unpublished Changes',arguments:[project.connectionId]},
      };
      case 'connect': return {label:project.blocked?'Disconnected · Review Access':'Connect Project',contextValue:'managedConnect',
        command:action(project.blocked?'projectAccess':'connectProject','Connect Project'),iconPath:new vscode.ThemeIcon('plug')};
      case 'error': return {label:'Folder unavailable',description:node.message,tooltip:node.message,contextValue:'managedFailure',
        iconPath:new vscode.ThemeIcon('warning'),command:action('projectAccess','Review Access')};
      default: return {label:posix.basename(node.path),resourceUri:item.resource.uri,
        contextValue:item.isDirectory?'managedFolder':'managedFile',
        collapsibleState:item.isDirectory?vscode.TreeItemCollapsibleState.Collapsed:undefined,
        command:item.isDirectory?undefined:action('openRemoteFile','Open Remote File')};
    }
  }

  private create(p:Project, parent:ExplorerItem, relative:string, kind:RemoteNode['kind'], more?:Partial<RemoteNode>):ExplorerItem {
    const resource = UResource.updateResource(parent.resource,{remotePath:posix.join(p.config.remotePath,relative)});
    const item = {resource, isDirectory:kind==='directory', parent,
      managed:{project:p,generation:p.generation,path:relative,kind,...more}};
    this.entries.add(item);
    return item;
  }
  private fetch(p:Project, item:ExplorerItem, page:Page, dir:string) {
    const guard = p.guard();
    const cursor = page.cursor;
    const run = async () => {
      const files = remoteFiles(p,{check:guard,signal:p.signal,owner:'user',encoding:file=>textEncoding(p,file)});
      const result = await files.list(dir,100,cursor);
      if (this.pages.get(item) !== page) {
        if (result.cursor) await closeDirectoryCursor(p,'user',result.cursor);
        return;
      }
      guard();
      for (const entry of result.entries) {
        const name = dir === '.' ? entry.name : posix.join(dir,entry.name);
        page.files.push(this.create(p,item,name,entry.type));
      }
      page.cursor = result.cursor;
    };
    page.pending = p.run(p.config,'list',dir,run).finally(()=>{page.pending=undefined;});
    return page.pending;
  }
  invalidate(item?:ExplorerItem) {
    for (const [folder,page] of this.pages) {
      if (item && item !== folder) continue;
      if (page.cursor) void closeDirectoryCursor(page.project,'user',page.cursor);
      this.pages.delete(folder);
    }
  }
  async children(project:Project, root:ExplorerRoot, item:ExplorerItem, filter:string) {
    if (root.explorerContext.fileService !== project.service || item.resource.remoteId !== project.service.id) return [];
    const dir = item===root ? '.' : this.node(project,item)?.path;
    if (!dir || !item.isDirectory) return [];
    const result: ExplorerItem[] = [];
    if (item===root) result.push(this.create(project,item,'.','changeList'));
    if (!project.filesConnected || project.blocked || project.missingProfile) {
      if (item===root) result.push(this.create(project,item,'.','connect'));
      return result;
    }
    try {
      let page = this.pages.get(item);
      if (!page) {
        page = {files:[],project};
        this.pages.set(item,page);
        await this.fetch(project,item,page,dir);
      } else if (page.pending) await page.pending;
      if (this.pages.get(item) !== page || item.resource.remoteId !== project.service.id) return [];
      result.push(...page.files.filter(row=>!filter || posix.basename(row.resource.fsPath).toLowerCase().includes(filter))
        .sort((a,b)=>Number(b.isDirectory)-Number(a.isDirectory)||a.resource.fsPath.localeCompare(b.resource.fsPath)));
      if (page.cursor) result.push(this.create(project,item,dir,'more',{next:page.cursor}));
    } catch (error) {
      this.pages.delete(item);
      if (project.active && (project.generation === item.managed?.generation || item===root)) {
        result.push(this.create(project,item,dir,'error',{message:redactedErrorMessage(error).slice(0,200)}));
      }
    }
    return result;
  }

  async drop(target: ExplorerItem, project: Project, sources: ExplorerItem[] | null, transfer:vscode.DataTransfer) {
    requireTrust();
    const dir = await this.target(project,target,true);
    if (!sources) {
      const uriList = transfer.get('text/uri-list');
      const uris: vscode.Uri[] = [];
      if (uriList) {
        for (const line of (await uriList.asString()).split(/\r?\n/)) {
          if (line && !line.startsWith('#')) uris.push(vscode.Uri.parse(line,true));
        }
      } else {
        transfer.forEach(item=>{ const uri = item.asFile()?.uri; if (uri) uris.push(uri); });
      }
      if (!uris.length || uris.some(uri=>uri.scheme !== 'file' || uri.authority)) throw new Error('Drop regular files from this computer onto a Remote folder.');
      await this.transfers.upload(project,dir,uris);
      return;
    }
    const files = sources.map(item=>this.node(project,item));
    if (files.some(node=>node?.kind !== 'file')) throw new Error('Only files from this live connection can be moved.');
    const guard = project.guard();
    try {
      await confirm(project.label + ' · Move ' + files.length + ' files?', 'Move', 'Destination · ' + dir);
      guard();
      await project.run(project.config,'move',dir,async()=>{
        for (const file of files) {
          const from = file!.path, to = posix.join(dir,posix.basename(from));
          const check = () => { guard(); this.documents.assertClean(project,from); this.documents.assertClean(project,to); };
          check();
          const service = remoteFiles(project,{owner:'user',signal:project.signal,check,encoding:file=>textEncoding(project,file)});
          const stat = await service.stat(from,true);
          if (!stat?.revision) throw new Error('Read the source again before moving.');
          await service.move(from,to,stat.revision);
          await this.documents.changed(project,from);
          await this.documents.changed(project,to);
        }
      });
      this.ui.projects.changed(project,'state');
    } catch (error) { if (!(error instanceof Dismissed)) throw error; }
  }
}
