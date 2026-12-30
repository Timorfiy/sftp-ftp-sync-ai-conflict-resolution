import type { Project } from '../access/project';
import { classifyBackupPath } from '../core/backup';
import type { RemoteFiles, RemoteRead } from '../remote/files';
import { decodeText, Encoding, textBom, textEncoding, textPage, textRangePage } from '../remote/text';
import { containsSecret, secretWindow } from '../security/redaction';
import { OperationContext, OperationError, ToolData } from './operationContext';
import { MAX_EDIT } from './tools';

interface Edit {oldText:string;newText:string}
const MAX_SNAPSHOTS = 32 * 1024 * 1024;
const MAX_COUNT = 128;

export function exactText(text:string) {
  if (containsSecret(text)) throw new OperationError('protected_content',
    'This content contains protected credentials. Review it in the editor.', 'denied');
}
export function textOnly(file: string) {
  if (classifyBackupPath(file) === 'binary') throw new OperationError('binary_unsupported',
    'Choose a text file. Use manual file transfer for binary content.', 'blocked');
}

export function applyEdits(original: string, edits: Edit[]) {
  // Compute every range against the unmodified text. A second overlapping match
  // (for example "aaa" inside "aaaa") is ambiguous as well.
  const ranges = edits.map(({oldText,newText})=>{
    if (!oldText) throw new OperationError('invalid_edit','Specify a nonempty source fragment.', 'blocked');
    const start = original.indexOf(oldText);
    if (start<0 || original.indexOf(oldText,start+1)>=0) {
      throw new OperationError('ambiguous_edit','Each source fragment must match exactly once.', 'blocked');
    }
    return {start,end:start+oldText.length,newText};
  }).sort((a,b)=>a.start-b.start);
  const parts: string[] = [];
  let previous = 0;
  for (const range of ranges) {
    if (range.start < previous) throw new OperationError('overlapping_edits','Supply non-overlapping edits.', 'blocked');
    parts.push(original.slice(previous,range.start),range.newText);
    previous = range.end;
  }
  parts.push(original.slice(previous));
  return parts.join('');
}
export function endings(text:string) {
  let lf = 0, crlf = 0;
  for (let i=0;i<text.length;i++) if (text.charCodeAt(i) === 10) {
    if (i && text.charCodeAt(i-1) === 13) crlf++;
    else lf++;
  }
  return {lf,crlf,finalNewline:text.endsWith('\n')};
}

interface Snapshot extends RemoteRead {
  conflictId?:string;
  owner:string;
  target:string;
  file:string;
  encoding:Encoding;
  expires:number;
  secrets:number;
  detach:()=>void;
}

export class TextSnapshots {
  private entries = new Map<string,Snapshot>();
  private bytes = 0;
  private timer = setInterval(()=>{
    for (const snapshot of this.entries.values()) if (snapshot.expires<=Date.now()) this.forget(snapshot);
  },30000);
  constructor() {this.timer.unref();}
  dispose() {
    clearInterval(this.timer);
    for (const snapshot of this.entries.values()) this.forget(snapshot);
  }
  private forget(snapshot: Snapshot) {
    if (this.entries.get(snapshot.revision) !== snapshot) return;
    this.entries.delete(snapshot.revision);
    this.bytes -= snapshot.size;
    snapshot.detach();
  }
  private remember(p: Project, ctx: OperationContext, file: string, read: RemoteRead, encoding: Encoding) {
    ctx.check();
    const previous = this.entries.get(read.revision);
    if (previous) this.forget(previous);
    while (this.bytes + read.size > MAX_SNAPSHOTS || this.entries.size >= MAX_COUNT) {
      const oldest = this.entries.values().next().value;
      if (!oldest) throw new OperationError('snapshot_limit','The text snapshot budget is full.','blocked');
      this.forget(oldest);
    }
    const onAbort = () => this.forget(snapshot);
    const snapshot:Snapshot = {...read,encoding,file,owner:ctx.owner,target:p.targetId,
      expires:Date.now()+600000,secrets:secretWindow().revision,
      detach:()=>ctx.ownerSignal.removeEventListener('abort',onAbort)};
    ctx.ownerSignal.addEventListener('abort',onAbort,{once:true});
    this.entries.set(read.revision,snapshot);
    this.bytes += read.size;
    return snapshot;
  }
  private checked(p:Project,ctx:OperationContext,file:string,revision:string) {
    const snapshot = this.entries.get(revision);
    if (!snapshot) return;
    if (snapshot.expires <= Date.now()) { this.forget(snapshot); return; }
    if (snapshot.target !== p.targetId || snapshot.file !== file || snapshot.owner !== ctx.owner ||
      snapshot.encoding !== textEncoding(p,file)) {
      throw new OperationError('stale_revision','Read this file again with its current encoding.','blocked');
    }
    if (snapshot.secrets !== secretWindow().revision) {
      exactText(decodeText(snapshot.bytes,snapshot.encoding).text);
      snapshot.secrets = secretWindow().revision;
    }
    return snapshot;
  }
  async load(p:Project,ctx:OperationContext,files:RemoteFiles,file:string,expected?:string,budget?:{remaining:number}) {
    textOnly(file);
    const snapshot = expected && this.checked(p,ctx,file,expected);
    if (snapshot) return snapshot;
    if (expected && budget) throw new OperationError('cursor_expired','Begin a new search with the current context.','blocked');
    const encoding = textEncoding(p,file);
    const current = await files.read(file,Math.min(MAX_EDIT,budget?.remaining ?? MAX_EDIT));
    // Bytes count even if validation later rejects a binary or protected file.
    if (budget) budget.remaining -= current.bytes.length;
    ctx.check();
    if (expected && expected !== current.revision || encoding !== textEncoding(p,file)) {
      throw new OperationError('stale_revision','The file or its encoding has changed. Read it again.', 'blocked');
    }
    const {text} = decodeText(current.bytes,encoding);
    exactText(text);
    return this.remember(p,ctx,file,current,encoding);
  }
  async conflict(p:Project,ctx:OperationContext,files:RemoteFiles,file:string,id:string,offset:number) {
    // The Local-compatible conflicts_read request has no revision field.
    // Bind continuation to the first authorized Remote page in this exchange.
    const prior = [...this.entries.values()].find(item=>item.conflictId===id && item.owner===ctx.owner);
    if (offset > 0) {
      const current = prior && this.checked(p,ctx,file,prior.revision);
      if (!current) throw new OperationError('result_expired','Read the conflict from its first page again.','blocked');
      return current;
    }
    const current = await this.load(p,ctx,files,file);
    if (prior) prior.conflictId=undefined;
    current.conflictId=id;
    return current;
  }
  async page(p:Project,ctx:OperationContext,files:RemoteFiles,input:ToolData) {
    const {path:file,offset,maxBytes,expectedRevision} = input;
    textOnly(file);
    if (expectedRevision && offset) {
      const prior = this.checked(p,ctx,file,expectedRevision);
      if (!prior) throw new OperationError('result_expired','This snapshot is no longer available. Read the file from offset 0.', 'blocked');
      return {...textPage(prior.bytes,prior.encoding,offset,maxBytes),revision:prior.revision,offset};
    }
    const stat = await files.stat(file);
    ctx.check();
    if (stat?.type !== 'file') throw new OperationError('not_found','Select an existing regular file.','blocked');
    if (stat.size > MAX_EDIT) {
      if (expectedRevision) throw new OperationError('range_unverified','A single range cannot validate a whole-file revision.','blocked');
      if (offset > stat.size) throw new OperationError('invalid_offset','The range begins after the end of the file.','blocked');
      const encoding = textEncoding(p,file);
      const head = await files.readRange(file,0,11);
      const bom = textBom(head,encoding);
      ctx.check();
      // Include surrounding bytes when checking known credentials, even when
      // the requested page divides a word or multibyte character.
      const window = secretWindow();
      if (window.maxChars > 8192) throw new OperationError('protected_content','Review this file in the editor.', 'denied');
      const pad = window.maxChars*4+4;
      const start = Math.max(0,offset-pad);
      const stop = Math.min(stat.size,offset+maxBytes+4+pad);
      const span = await files.readRange(file,start,stop-start);
      ctx.check();
      if (window.revision !== secretWindow().revision || encoding !== textEncoding(p,file) || span.length !== stop-start) {
        throw new OperationError('partial_read','The file or credential context changed. Check this range again.', 'blocked');
      }
      let left = 0, right = span.length;
      if (encoding === 'utf-8') {
        if (start) while (left < 3 && (span[left]&192)===128) ++left;
        if (stop < stat.size) {
          right--;
          while (right > left && (span[right]&192)===128) --right;
        }
      }
      exactText(decodeText(span.subarray(left,right),encoding).text);
      const bytes = span.subarray(offset-start,offset-start+maxBytes+4);
      return {...textRangePage(bytes,encoding,offset,maxBytes,stat.size,bom),offset,revision:null,
        partial:true,consistency:'independent_range',editable:false};
    }
    if (offset) throw new OperationError('stale_revision','Pass the original expectedRevision for the next page.', 'blocked');
    const snapshot = await this.load(p,ctx,files,file,expectedRevision);
    return {...textPage(snapshot.bytes,snapshot.encoding,offset,maxBytes),revision:snapshot.revision,offset};
  }
}
