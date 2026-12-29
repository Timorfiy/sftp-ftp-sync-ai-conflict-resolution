import { randomUUID } from 'crypto';
import { posix } from 'path';
import { fileRight, validRelative } from '../access/guards';
import type { Project } from '../access/project';
import { digest } from '../access/storage';
import { closeDirectoryCursor, RemoteFiles, reserveCursor } from '../remote/files';
import { decodeText, textEncoding } from '../remote/text';
import { OperationContext, OperationError, ToolData } from './operationContext';
import { TextSnapshots, exactText } from './remoteText';
import { MAX_EDIT } from './tools';
import { containsSecret } from '../security/redaction';

const MAX_FILES = 1000;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_TIME = 15000;
const MAX_PENDING_PATH_BYTES = 256 * 1024;
interface Work {file:string;directory:boolean;size?:number;cursor?:string;revision?:string;offset?:number;line?:number}
interface Search {
  key:string;
  owner:string;
  project:Project;
  pending:Work[];
  stop:()=>void;
  token?:string;
  timer?:NodeJS.Timeout;
  skipped:boolean;
}

function expired(): never {
  throw new OperationError('cursor_expired','Begin a new search with the current context.', 'blocked');
}
export function searchAllowed(p:Project,dir:string) {
  return fileRight(p.policy,dir,'read') || p.policy.files.some(rule => rule.actions.includes('read') &&
    (dir==='.' || rule.path.startsWith(dir+'/')));
}

/** Iterative, demand-driven search. Only unresolved paths and original byte snapshot references survive a page. */
export class Searches {
  private searches = new Map<string,Search>();
  constructor(private snapshots: TextSnapshots) {}
  dispose() {
    for (const search of this.searches.values()) search.stop();
    this.searches.clear();
  }
  private start(p:Project, ctx:OperationContext, key:string, dir:string) {
    const release = reserveCursor();
    const search:Search = {
      key,owner:ctx.owner,project:p,pending:[{file:dir,directory:true}],skipped:false,
      stop:()=>{
        if (search.token) this.searches.delete(search.token);
        clearTimeout(search.timer);
        release();
        ctx.ownerSignal.removeEventListener('abort',search.stop);
        for (const item of search.pending) if (item.cursor) void closeDirectoryCursor(p,ctx.owner,item.cursor);
        search.pending.length=0;
      },
    };
    ctx.ownerSignal.addEventListener('abort',search.stop,{once:true});
    return search;
  }
  async find(p:Project, ctx:OperationContext, files:RemoteFiles, input:ToolData) {
    const {path:dir,limit,cursor,query} = input;
    exactText(query);
    if (!searchAllowed(p,dir)) throw new OperationError('file_access_denied','Search requires read permission in this folder.', 'denied');
    const key = digest(JSON.stringify([p.targetId,p.generation,p.sessionId,p.saved.encoding,p.saved.encodings,dir,query,limit]));
    const search = cursor ? this.searches.get(cursor) : this.start(p,ctx,key,dir);
    if (!search || search.key !== key || search.owner !== ctx.owner || search.project !== p) return expired();
    if (cursor) {
      this.searches.delete(cursor);
      search.token = undefined;
      clearTimeout(search.timer);
    }
    const matches:Array<{path:string;line:number;snippet:string}> = [];
    let scanned = 0, folders = 0;
    const budget = {remaining:MAX_BYTES};
    const deadline = Date.now()+MAX_TIME;
    const pending = search.pending;
    let reason: string | undefined;
    try {
      while (pending.length) {
        ctx.check();
        if (Date.now() >= deadline) { reason='time_limit'; break; }
        if (matches.length >= limit) { reason='page_limit'; break; }
        if (!budget.remaining) { reason='byte_limit'; break; }
        if (scanned >= MAX_FILES || folders >= MAX_FILES) { reason='file_limit'; break; }
        const item = pending[0];
        if (item.directory) {
          ++folders;
          const page = await files.list(item.file,100,item.cursor);
          ctx.check();
          pending.shift();
          if (page.cursor) pending.unshift({...item,cursor:page.cursor});
          let queued = pending.reduce((n,item)=>n+Buffer.byteLength(item.file),0);
          const children = page.entries.flatMap<Work>(entry=>{
            const file = posix.join(item.file,entry.name);
            if (!validRelative(file) || containsSecret(file)) { search.skipped=true; return []; }
            const directory = entry.type==='directory';
            if (!(directory ? searchAllowed(p,file) : fileRight(p.policy,file,'read'))) return [];
            const length = Buffer.byteLength(file);
            if (queued + length > MAX_PENDING_PATH_BYTES) { search.skipped=true; return []; }
            queued += length;
            return [{file,directory,size:entry.size}];
          });
          // Bound queued names independently of how broad or deep the site is.
          if (pending.length+children.length > MAX_FILES) {
            search.skipped=true;
            children.length = Math.max(0,MAX_FILES-pending.length);
          }
          pending.unshift(...children);
          continue;
        }
        if (!fileRight(p.policy,item.file,'read')) return expired();
        if (item.size! > MAX_EDIT || containsSecret(item.file)) {
          ++scanned;
          search.skipped=true;
          pending.shift();
          continue;
        }
        if (!item.revision && item.size! > budget.remaining) {reason='byte_limit';break;}
        ++scanned;
        let text:string;
        try {
          const snapshot = await this.snapshots.load(p,ctx,files,item.file,item.revision,budget);
          item.revision = snapshot.revision;
          text = decodeText(snapshot.bytes,textEncoding(p,item.file)).text;
        } catch (error) {
          // The file could have grown since the directory page was received.
          if (error?.code === 'file_too_large' && budget.remaining < MAX_EDIT) { reason='byte_limit'; break; }
          if (!['encoding_unsupported','binary_unsupported','file_too_large','protected_content','not_found',
            'file_access_denied','unsafe_path'].includes(error?.code)) throw error;
          pending.shift();
          search.skipped=true;
          continue;
        }
        ctx.check();
        let offset = item.offset || 0;
        let line = item.line || 1;
        while (offset < text.length && matches.length < limit) {
          if (Date.now() >= deadline) { reason='time_limit'; break; }
          const at = text.indexOf(query,offset);
          if (at < 0) { offset=text.length;break; }
          for (let i=offset;i<at;i++) if (text.charCodeAt(i)===10) ++line;
          const end = text.indexOf('\n',at);
          const through = end<0 ? text.length : end;
          const start = Math.max(at-80,text.lastIndexOf('\n',at-1)+1);
          const snippet = text.slice(start,Math.min(through,at+160)).replace(/^\p{Cs}|\p{Cs}$/gu,'');
          exactText(snippet);
          matches.push({path:item.file,line,snippet});
          offset=through+1;
          ++line;
        }
        if (offset >= text.length) pending.shift();
        else {item.offset=offset;item.line=line;}
        if (reason) break;
      }
      ctx.check();
      if (pending.length) {
        search.token=randomUUID();
        this.searches.set(search.token,search);
        search.timer=setTimeout(search.stop,600000);
        search.timer.unref();
      } else search.stop();
      return {matches,partial:!!reason||search.skipped,scanned,bytes:MAX_BYTES-budget.remaining,...(reason || search.skipped ?
        {reason:reason || 'omitted_entries'}:{}),...(search.token ? {cursor:search.token}:{})};
    } catch (e) { search.stop();throw e; }
  }
}
