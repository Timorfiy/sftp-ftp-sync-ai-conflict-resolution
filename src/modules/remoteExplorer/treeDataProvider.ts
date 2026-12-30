import * as vscode from 'vscode';
import { showTextDocument } from '../../host';
import {
  upath,
  UResource,
  Resource,
  FileService,
  FileType,
  FileEntry,
  Ignore,
  ServiceConfig,
} from '../../core';
import {
  COMMAND_REMOTEEXPLORER_VIEW_CONTENT,
  COMMAND_REMOTEEXPLORER_EDITINLOCAL,
} from '../../constants';
import { protectedPath } from '../../access/guards';
import { projectDescription, treeCaption } from '../../access/presentation';
import type { Project } from '../../access/project';
import type { RemoteNode, RemoteView } from '../../remote/explorer';
import { getAllFileService } from '../serviceManager';
import { getExtensionSetting } from '../ext';
import { isRemotePathAtOrUnder } from '../../helper';
import { ActionableError, actionableMessage, classifyError, ErrorContext, reportActionableError } from '../../errors';
import logger from '../../logger';

type Id = number;

const previewDocumentPathPrefix = '/~ ';

const DEFAULT_FILES_EXCLUDE = ['.git', '.svn', '.hg', 'CVS', '.DS_Store'];
/**
 * covert the url path for a customed docuemnt title
 *
 *  There is no api to custom title.
 *  So we change url path for custom title.
 *  This is not break anything because we get fspth from uri.query.'
 */
function makePreivewUrl(uri: vscode.Uri) {
  // const query = querystring.parse(uri.query);
  // query.originPath = uri.path;
  // query.originQuery = uri.query;

  return uri.with({
    path: previewDocumentPathPrefix + upath.basename(uri.path),
    // query: querystring.stringify(query),
  });
}

interface ExplorerChild {
  resource: Resource;
  isDirectory: boolean;
  managed?: RemoteNode;
  parent?: ExplorerItem;
}

export interface ExplorerRoot extends ExplorerChild {
  explorerContext: {
    fileService: FileService;
    config: ServiceConfig;
    id: Id;
  };
}

export type ExplorerItem = ExplorerRoot | ExplorerChild;

function dirFirstSort(fileA: ExplorerItem, fileB: ExplorerItem) {
  if (fileA.isDirectory === fileB.isDirectory) {
    return fileA.resource.fsPath.localeCompare(fileB.resource.fsPath);
  }

  return fileA.isDirectory ? -1 : 1;
}

export default class RemoteTreeData
  implements vscode.TreeDataProvider<ExplorerItem>, vscode.TextDocumentContentProvider {
  constructor(readonly remote?: RemoteView) {}
  private _roots: ExplorerRoot[] | null;
  private _rootsMap: Map<Id, ExplorerRoot> | null;
  private _map: Map<vscode.Uri['query'], ExplorerItem>;
  private _filterQuery: string = '';
  private readonly _listingFailures = new Map<string, ActionableError>();

  private _onDidChangeFolder: vscode.EventEmitter<ExplorerItem | undefined> = new vscode.EventEmitter<
    ExplorerItem | undefined
  >();
  private _onDidChangeFile: vscode.EventEmitter<vscode.Uri> = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChangeTreeData: vscode.Event<ExplorerItem | undefined> = this._onDidChangeFolder.event;
  readonly onDidChange: vscode.Event<vscode.Uri> = this._onDidChangeFile.event;

  async refresh(item?: ExplorerItem): Promise<void> {
    this.remote?.invalidate(item);
    // refresh root
    if (!item) {
      // clear cache
      this._roots = null;
      this._rootsMap = null;
      this._listingFailures.clear();

      this._onDidChangeFolder.fire(undefined);
      return;
    }

    // Transfer completion can refresh a hidden, never-opened tree. A config
    // save can also retire a selected item's service while a refresh is queued.
    if (!this.findRoot(item.resource.uri)) {
      await this.refresh();
      return;
    }
    this._listingFailures.delete(item.resource.uri.query);
    if (item.isDirectory) {
      this._onDidChangeFolder.fire(item);

      // The tree owns listing requests. Refresh known preview documents without
      // issuing a second, detached listing alongside the editor's getChildren.
      [...this._map.values()]
        .filter(i => !i.isDirectory &&
          i.resource.remoteId === item.resource.remoteId &&
          upath.dirname(i.resource.fsPath) === item.resource.fsPath)
        .forEach(i => this._onDidChangeFile.fire(makePreivewUrl(i.resource.uri)));
    } else {
      const parent = await this.getParent(item);
      if (parent) {
        this._listingFailures.delete(parent.resource.uri.query);
        this._onDidChangeFolder.fire(parent);
      }
      this._onDidChangeFile.fire(makePreivewUrl(item.resource.uri));
    }
  }

  /**
   * Drop the cached items for a remote path and everything below it.
   *
   * Items are cached by remote path, so after a rename or a move the old
   * entries would otherwise keep resolving to paths that no longer exist and
   * break getParent/reveal for the whole subtree.
   */
  purge(remoteUri: vscode.Uri): void {
    if (!this._map) {
      return;
    }

    const target = UResource.makeResource(remoteUri);

    for (const [key, item] of Array.from(this._map.entries())) {
      // Roots are owned by _getRoots and must outlive any single path.
      if ((item as ExplorerRoot).explorerContext !== undefined) {
        continue;
      }

      const { remoteId, fsPath } = item.resource;
      if (remoteId !== target.remoteId) {
        continue;
      }

      if (isRemotePathAtOrUnder(target.fsPath, fsPath)) {
        this._map.delete(key);
        this._listingFailures.delete(key);
      }
    }
  }

  setFilter(query: string): void {
    this._filterQuery = query.toLowerCase().trim();
    this._onDidChangeFolder.fire(undefined);
  }

  getFilter(): string {
    return this._filterQuery;
  }

  private _matchesFilter(item: ExplorerItem): boolean {
    if (!this._filterQuery) {
      return true;
    }

    const name = upath.basename(item.resource.fsPath).toLowerCase();
    return name.includes(this._filterQuery);
  }

  private _isDescendant(folder: ExplorerItem, item: ExplorerItem): boolean {
    if (item === folder) {
      return false;
    }

    const folderRoot = this.findRoot(folder.resource.uri);
    const itemRoot = this.findRoot(item.resource.uri);
    if (!folderRoot || !itemRoot || folderRoot !== itemRoot) {
      return false;
    }

    const relative = upath.relative(folder.resource.fsPath, item.resource.fsPath);
    return Boolean(relative && !relative.startsWith('..') && !upath.isAbsolute(relative));
  }

  private _hasMatchingDescendant(folder: ExplorerItem): boolean {
    if (!folder.isDirectory) {
      return false;
    }

    for (const item of this._map.values()) {
      if (this._isDescendant(folder, item) && this._matchesFilter(item)) {
        return true;
      }
    }

    return false;
  }

  getTreeItem(item: ExplorerItem): vscode.TreeItem {
    const managed = item.managed?.project || (item as ExplorerRoot).explorerContext?.fileService.access as Project | undefined;
    if (managed?.isRemote && this.remote) return this.remote.describe(managed,item);
    const failure = this._listingFailures.get(item.resource.uri.query);
    const isRoot = (item as ExplorerRoot).explorerContext !== undefined;
    let customLabel;
    if (isRoot) {
      const service = (item as ExplorerRoot).explorerContext.fileService;
      customLabel = service.name;
      if (service.access) customLabel = treeCaption(service.access as Project);
    }
    if (!customLabel) {
      customLabel = upath.basename(item.resource.fsPath);
    }
    const project = isRoot ? (item as ExplorerRoot).explorerContext.fileService.access as Project | undefined : undefined;
    const folderOwner = item.isDirectory && !isRoot
      ? this.findRoot(item.resource.uri)?.explorerContext.fileService.access as Project | undefined : undefined;
    return {
      label: customLabel,
      ...(project ? {
        description: projectDescription(project),
        accessibilityInformation:{label:project.label+' · '+projectDescription(project)},
        tooltip: project.label + ' · ' + project.config.host + ':' + project.config.port + ' · ' + project.config.remotePath,
      } : {}),
      resourceUri: item.resource.uri,
      ...(failure ? {
        description: `Read failed: ${failure.title}`,
        iconPath: new vscode.ThemeIcon('error'),
        tooltip: `${actionableMessage(failure)} Refresh this folder to try reading it again.`,
      } : {}),
      collapsibleState: item.isDirectory ? vscode.TreeItemCollapsibleState.Collapsed : undefined,
      contextValue: isRoot ? (project && this.remote ? this.remote.rootContext(project) : 'root')
        : !item.isDirectory ? 'file' : folderOwner && !folderOwner.sshOptions ? 'ftpFolder' : 'folder',
      command: item.isDirectory
        ? undefined
        : {
            command: getExtensionSetting().downloadWhenOpenInRemoteExplorer
              ? COMMAND_REMOTEEXPLORER_EDITINLOCAL
              : COMMAND_REMOTEEXPLORER_VIEW_CONTENT,
            arguments: [item],
            title: 'View Remote Resource',
          },
    };
  }

  async getChildren(item?: ExplorerItem): Promise<ExplorerItem[]> {
    let items: ExplorerItem[];

    if (!item) {
      items = this._getRoots();
    } else {
      const root = this.findRoot(item.resource.uri);
      if (!root) {
        return [];
      }
      // A failed folder remains explicitly marked until the user refreshes.
      // The metadata-change event below must not cause another implicit read.
      if (this._listingFailures.has(item.resource.uri.query)) return [];
      const config = root.explorerContext.config;
      const access = root.explorerContext.fileService.access as Project | undefined;
      if (access?.isRemote && this.remote) return this.remote.children(access,root,item,this._filterQuery);
      if (access && (access.isRemote || access.blocked || access.missingProfile || !access.policy.targetConfirmed ||
          (access.manual && !access.filesConnected))) return [];
      let fileEntries: FileEntry[];
      try {
        const remotefs = await root.explorerContext.fileService.getRemoteFileSystem(config);
        fileEntries = await remotefs.list(item.resource.fsPath);
        config.assertCurrent?.();
      } catch (error) {
        if (this.findRoot(item.resource.uri) !== root) return [];
        const context: ErrorContext = {
          operation: 'read Remote Explorer folder',
          pathKind: 'remote',
          protocol: config.protocol === 'ftp' || config.protocol === 'sftp' ? config.protocol : undefined,
          retrySafety: 'safe',
          retry: () => this.refresh(item),
          openConfig: true,
        };
        this._listingFailures.set(item.resource.uri.query, classifyError(error, context));
        // Listing completion must not wait for the user to dismiss a toast.
        // Observe action failures too; nothing escapes as a raw editor toast.
        void reportActionableError(error, context).catch(actionError =>
          logger.error(actionError, 'Remote Explorer recovery action')
        );
        this._onDidChangeFolder.fire(item);
        return [];
      }
      if (this.findRoot(item.resource.uri) !== root) return [];

      const filesExcludeList: string[] =
        config.remoteExplorer && config.remoteExplorer.filesExclude
          ? config.remoteExplorer.filesExclude.concat(DEFAULT_FILES_EXCLUDE)
          : DEFAULT_FILES_EXCLUDE.slice();

      if (config.backup && config.backup.enabled && config.backup.versions > 0 && config.backup.folder) {
        const backupPattern = config.backup.folder.endsWith('/')
          ? `${config.backup.folder}**`
          : `${config.backup.folder}/**`;
        if (filesExcludeList.indexOf(backupPattern) === -1) {
          filesExcludeList.push(backupPattern);
        }
      }

      const ignore = new Ignore(filesExcludeList);
      function filterFile(file: FileEntry) {
        const relativePath = upath.relative(config.remotePath, file.fspath);
        return !protectedPath(relativePath) && !ignore.ignores(relativePath);
      }

      items = fileEntries
        .filter(filterFile)
        .map(file => {
          const isDirectory = file.type === FileType.Directory;
          const newResource = UResource.updateResource(item.resource, {
            remotePath: file.fspath,
          });
          const mapItem = this._map.get(newResource.uri.query);
          if (mapItem) {
            return mapItem;
          } else {
            const newItem = {
              resource: UResource.updateResource(item.resource, {
                remotePath: file.fspath,
              }),
              isDirectory,
            };
            this._map.set(newItem.resource.uri.query, newItem);
            return newItem;
          }
        })
        .sort(dirFirstSort);
    }

    if (!this._filterQuery || !item) {
      return items;
    }

    return items.filter(
      i => this._matchesFilter(i) || (i.isDirectory && this._hasMatchingDescendant(i))
    );
  }

  async getParent(item: ExplorerChild): Promise<ExplorerItem | undefined> {
    if (item.parent) return item.parent;
    const resourceUri = item.resource.uri;
    const root = this.findRoot(resourceUri);
    if (!root) {
      return undefined;
    }

    if (item.resource.fsPath === root.resource.fsPath) {
      return undefined;
    }

    const fspath = upath.dirname(item.resource.fsPath);
    const newResource = UResource.updateResource(item.resource, {
      remotePath: fspath,
    });
    const mapItem = this._map.get(newResource.uri.query);
    if (mapItem) {
      return mapItem;
    } else {
      const newMapItem = {
        resource: newResource,
        isDirectory: true,
      };
      this._map.set(newResource.uri.query, newMapItem);
      return newMapItem;
    }
  }

  findRoot(uri: vscode.Uri): ExplorerRoot | null | undefined {
    this._getRoots();

    const rootId = UResource.makeResource(uri).remoteId;
    const root = this._rootsMap!.get(rootId);
    if (root && root.explorerContext.fileService.id !== rootId) return;
    return root;
  }

  refreshLoaded(item: ExplorerItem) {
    this._onDidChangeFolder.fire(item);
  }

  refreshStatus() {
    for (const root of this._roots || []) this._onDidChangeFolder.fire(root);
  }

  async provideTextDocumentContent(
    uri: vscode.Uri,
    _token: vscode.CancellationToken
  ): Promise<string> {
    const root = this.findRoot(uri);
    if (!root) {
      throw new Error(`Can't find remote for resource ${uri}.`);
    }

    const config = root.explorerContext.config;
    const remotefs = await root.explorerContext.fileService.getRemoteFileSystem(config);
    const file = UResource.makeResource(uri).fsPath;
    const relative = upath.relative(config.remotePath, file);
    if (!isRemotePathAtOrUnder(config.remotePath, file) || protectedPath(relative) || config.ignore?.(file)) {
      throw new Error('This file cannot be previewed.');
    }
    const buffer = await remotefs.readFile(file);
    config.assertCurrent?.();
    return buffer.toString();
  }

  showItem(item: ExplorerItem): void {
    if (item.isDirectory) {
      return;
    }

    showTextDocument(makePreivewUrl(item.resource.uri));
  }

  private _getRoots(): ExplorerRoot[] {
    if (this._roots) {
      return this._roots;
    }

    this._roots = [];
    this._rootsMap = new Map();
    this._map = new Map();
    getAllFileService().forEach(fileService => {
      const config = fileService.getConfig();
      const id = fileService.id;
      const item = {
        resource: UResource.makeResource({
          remote: {
            host: config.host,
            port: config.port,
          },
          fsPath: config.remotePath,
          remoteId: id,
        }),
        isDirectory: true,
        explorerContext: {
          fileService,
          config,
          id,
        },
      };
      this._roots!.push(item);
      this._rootsMap!.set(id, item);
      this._map.set(item.resource.uri.query, item);
    });
    this._roots.sort((a,b) => a.explorerContext.config.remoteExplorer.order - b.explorerContext.config.remoteExplorer.order || a.explorerContext.fileService.name.localeCompare(b.explorerContext.fileService.name));
    return this._roots;
  }
}
