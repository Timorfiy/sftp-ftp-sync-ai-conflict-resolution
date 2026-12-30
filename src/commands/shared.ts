import * as path from 'path';
import { Uri, window } from 'vscode';
import { getAllFileService } from '../modules/serviceManager';
import { ExplorerItem } from '../modules/remoteExplorer';
import { getActiveTextEditor } from '../host';
import { LocalRoot } from '../access/choices';

export function localRoots() {
  return getAllFileService().filter(service=>!service.access?.isRemote).map(service=>new LocalRoot(service));
}

export async function selectContext(): Promise<LocalRoot | undefined> {
  const roots = localRoots();
  if (roots.length <= 1) return roots[0];
  const rows = roots.map((root, index)=>({index,...root.describe()}))
    .sort((a,b)=>a.label.localeCompare(b.label));
  const selected = await window.showQuickPick(rows,{
    placeHolder:'Select a folder...',matchOnDescription:true,matchOnDetail:true,
  });
  return selected && roots[selected.index];
}

export function applySelector<T>(...selectors: ((...args: any[]) => T | Promise<T>)[]) {
  return function combinedSelector(...args: any[]): T | Promise<T> {
    let result;
    for (const selector of selectors) {
      result = selector.apply(this, args);
      if (result) {
        break;
      }
    }

    return result;
  };
}

export function uriFromfspath(fileList: string[]): Uri[] | undefined {
  if (!Array.isArray(fileList) || typeof fileList[0] !== 'string') {
    return;
  }

  return fileList.map(file => Uri.file(file));
}

export function getActiveDocumentUri() {
  const active = getActiveTextEditor();
  if (!active || !active.document) {
    return;
  }

  const uri = active.document.uri;
  return uri.scheme === 'file' ? uri : undefined;
}

export function getActiveFolder() {
  const uri = getActiveDocumentUri();
  if (!uri) {
    return;
  }

  return Uri.file(path.dirname(uri.fsPath));
}

// selected file or activeTarget or configContext
export function uriFromExplorerContextOrEditorContext(item, items): undefined | Uri | Uri[] {
  // from explorer or editor context
  if (item instanceof Uri) {
    if (Array.isArray(items) && items[0] instanceof Uri) {
      // multi-select in explorer
      return items;
    } else {
      return item;
    }
  } else if ((item as ExplorerItem)?.resource) {
    // from remote explorer
    if (Array.isArray(items) && (items[0] as ExplorerItem).resource) {
      // multi-select in remote explorer
      return items.map(_ => _.resource.uri);
    } else {
      return item.resource.uri;
    }
  }

  return;
}

// selected folder, active editor folder, or project context
export function selectFolderFallbackToConfigContext(item, items): Promise<undefined | Uri | Uri[] | LocalRoot> {
  // from explorer or editor context
  if (item) {
    if (item instanceof Uri) {
      if (Array.isArray(items) && items[0] instanceof Uri) {
        // multi-select in explorer
        return Promise.resolve(items);
      } else {
        return Promise.resolve(item);
      }
    } else if ((item as ExplorerItem).resource) {
      // from remote explorer
      return Promise.resolve(item.resource.uri);
    }
  }

  // When invoked from the command palette, sync the active editor's folder
  // rather than the entire project root.
  const activeFolder = getActiveFolder();
  if (activeFolder) {
    return Promise.resolve(activeFolder);
  }

  // A virtual document is not a request to synchronize a neighbouring Local root.
  if (getActiveTextEditor()?.document) return Promise.resolve(undefined);
  return selectContext();
}
