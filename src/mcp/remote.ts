import { posix } from 'path';
import type { RemoteDocuments } from '../remote/documents';
import { remoteFiles, fileCapabilities, replacementState, RemoteFiles, WriteOptions } from '../remote/files';
import { decodeText, encodeText, textEncoding, textPage } from '../remote/text';
import { digest } from '../access/storage';
import type { Project } from '../access/project';
import type { FileAction } from '../access/state';
import { fileRight, protectedPath, validRelative } from '../access/guards';
import { currentTrace } from '../access/trace';
import { containsSecret } from '../security/redaction';
import { MAX_EDIT } from './tools';
import { OperationContext, OperationError, ToolData } from './operationContext';
import { Searches } from './search';
import { TextSnapshots, applyEdits, endings, exactText, textOnly } from './remoteText';

const reasons:Record<string,string> = {
  unsafe_path:'Select a regular file beneath the configured root without any symbolic links.',
  not_found:'The file does not exist. Check the directory again.',
  target_exists:'The destination is occupied. No replacement was authorized.',
  stale_revision:'The current version differs from the selected version. Re-read and compare before editing.',
  dirty_remote_buffer:'The user has unpublished changes. Ask them to resolve those changes in the editor.',
  verification_failed:'The server acknowledged the write, but the final bytes differ. Review the current file.',
  file_access_denied:'Review the allowed file actions and directories in the editor.',
  safe_commit_unsupported:'Safe publication is unavailable. Review private staging and save options in the editor.',
  replacement_changed:'The available save method changed. Review it before any new request.',
  backup_unavailable:'The required backup could not be verified. No change was authorized.',
  encoding_unrepresentable:'The edit contains a character unavailable in this encoding. The source has not changed.',
  encoding_unsupported:'Choose the correct file encoding in the editor or use a manual byte transfer.',
  binary_unsupported:'Use a manual transfer for binary files.',
  cursor_expired:'Restart with the current connection and folder.',
  cursor_limit:'The cursor budget is full. Close an earlier listing or wait for it to expire.',
  invalid_offset:'Continue with the exact nextOffset from the previous page.',
  file_too_large:'This content is too large for a text edit. Use manual file transfer.',
  path_busy:'Another operation is changing this file. Check its result first.',
  outcome_unknown:'The server may have applied the change. Verify the effect without repeating the request.',
  partial_read:'The selected content could not be read consistently. Read it again.',
  parent_missing:'The destination needs new parent directories. Review createParents and folder permissions.',
  private_stage_required:'Confirm an existing nonpublic staging location with private permissions.',
  safe_commit_unknown:'The server could not confirm atomic replacement within the same filesystem.',
  attributes_unsupported:'The file attributes cannot be preserved. Review the original in the editor.',
  permission_denied:'The server refused access. Check the directory and file permissions.',
  file_handle_limit:'The file service is busy. Close unused listings and streams.',
  sftp_unavailable:'The SSH server did not permit a file channel. Review the hosting configuration.',
  storage_full:'The required storage is full. Preserve the current work before freeing space.',
  cancelled:'The remaining changes were cancelled.',
};
function failure(error: any) {
  if (error instanceof OperationError) return error;
  const code = error?.code;
  if (code === 'page_too_small' && /^Increase maxBytes to at least \d+/.test(error.message)) {
    return new OperationError(code,error.message,'blocked');
  }
  if (typeof code !== 'string' || !Object.hasOwnProperty.call(reasons,code)) {
    return new OperationError('file_operation_failed','Review the connection, file permissions and current version in the editor.');
  }
  const status = code === 'outcome_unknown' ? 'unknown' : code === 'verification_failed' ? 'failed' :
    code === 'cancelled' ? 'cancelled' : 'blocked';
  return new OperationError(code,reasons[code],status,Array.isArray(error.directoriesCreated) ?
    {directoriesCreated:error.directoriesCreated} : undefined);
}

function requirePath(p:Project, name:string, actions:FileAction[], allowRoot = false) {
  if (!validRelative(name,allowRoot)) throw new OperationError('invalid_path','Use a literal path relative to the selected SFTP root.', 'blocked');
  if (protectedPath(name,true) || containsSecret(name)) {
    throw new OperationError('file_access_denied',reasons.file_access_denied,'denied');
  }
  const missing = actions.filter(action=>!fileRight(p.policy,name,action));
  if (missing.length) {
    throw new OperationError('file_access_denied','Required file actions missing from this scope: '+missing.join(', ')+
      '. The same permissions apply to a preview.','denied',undefined,
      'SFTP: Manage AI Permissions. After a change refresh get_capabilities and read the file again.');
  }
}
function kind(tool:string) {
  return tool==='move_files'?'move':tool==='rename_files'?'rename':'delete';
}

interface Change {from:string; to?:string; revision:string}
function prepareBatch(p:Project,tool:string,input:ToolData) {
  const sources:string[] = input.paths || input.files.map(pair=>pair.from);
  const revisions = input.expectedRevisions;
  if (!revisions || Object.keys(revisions).length!==sources.length || sources.some(file=>!Object.hasOwnProperty.call(revisions,file))) {
    throw new OperationError('expected_revisions_required','Provide the exact source-to-revision map, including for preview.','blocked');
  }
  const paths:string[] = [];
  return sources.map<Change>((from,i)=>{
    const to:string|undefined = input.files?.[i].to;
    const action = kind(tool);
    requirePath(p,from,['read',action]);
    if (to) {
      requirePath(p,to,[action]);
      if (action==='rename' && posix.dirname(from)!==posix.dirname(to)) {
        throw new OperationError('invalid_rename','Use move_files to change folders.', 'blocked');
      }
    }
    for (const file of to?[from,to]:[from]) {
      if (paths.some(item => item===file || item.startsWith(file+'/') || file.startsWith(item+'/'))) {
        throw new OperationError('overlapping_paths','Avoid duplicate, overlapping or cyclic source and destination paths.','blocked');
      }
      paths.push(file);
    }
    return {from,to,revision:revisions[from]};
  });
}

/** All agent file mutations call the same SFTP publication code as editor saves. */
export class RemoteMcp {
  private snapshots = new TextSnapshots();
  private searches = new Searches(this.snapshots);
  constructor(private documents:RemoteDocuments) {}
  capabilities(p:Project) {
    return {replacement:replacementState(p),fileCapabilities:fileCapabilities(p),saveBehavior:p.saved.saveBehavior,
      approvalRequired:p.policy.askChanges,backups:{enabled:p.config.backup.enabled,location:p.config.backup.location,
        onDelete:p.config.backup.onDelete,versions:p.config.backup.versions}};
  }
  dispose() { this.searches.dispose();this.snapshots.dispose(); }

  async verify(p:Project,file:string,revision:string,owner:string) {
    requirePath(p,file,['read']);
    const guard = p.guard(p.generation,true);
    const files = remoteFiles(p,{owner,signal:p.aiSignal,check:guard,encoding:name=>textEncoding(p,name)});
    const stat = await files.stat(file,true);
    guard();
    if (!stat?.sha256 || stat.revision!==revision) throw new OperationError('stale_revision',reasons.stale_revision,'blocked');
    return stat.sha256;
  }

  private service(p:Project,ctx:OperationContext,check = () => ctx.check()) {
    return remoteFiles(p,{owner:ctx.owner,ownerSignal:ctx.ownerSignal,signal:ctx.signal,check,
      encoding:file=>textEncoding(p,file)});
  }
  private async refresh(p:Project, file:string, bytes?:Buffer|null) {
    try { await this.documents.changed(p,file,bytes); }
    catch {
      const trace = currentTrace();
      if (trace) trace.entry.warning = 'refresh_required';
    }
  }

  async invoke(p:Project,tool:string,input:ToolData,ctx:OperationContext) {
    ctx.check();
    try {
      const files = this.service(p,ctx);
      const file:string = input.path;
      if (tool === 'remote_list') {
        requirePath(p,file,['metadata'],true);
        const page = await files.list(file,input.limit,input.cursor);
        ctx.check();
        const entries=page.entries.filter(item=>{
          const candidate = posix.join(file,item.name);
          return validRelative(candidate) && !containsSecret(item.name) && fileRight(p.policy,candidate,'metadata');
        });
        return {entries,...(page.cursor?{cursor:page.cursor}:{})};
      }
      if (tool === 'remote_stat') {
        requirePath(p,file,input.hash ? ['read'] : ['metadata']);
        const stat = await files.stat(file,input.hash);
        if (!stat) return {status:'notFound'};
        return stat;
      }
      if (tool === 'remote_search') {
        requirePath(p,file,['metadata'],true);
        return await this.searches.find(p,ctx,files,input);
      }
      if (tool === 'remote_read') {
        requirePath(p,file,['read']);
        return await this.snapshots.page(p,ctx,files,input);
      }
      if (tool === 'remote_write' || tool === 'remote_patch') return await this.edit(p,tool,input,ctx);
      if (['delete_files','move_files','rename_files'].includes(tool)) return await this.batch(p,tool,input,ctx);
      if (tool.startsWith('conflicts_')) return await this.conflicts(p,tool,input,ctx,files);
      throw new OperationError('unknown_tool','Choose a supported Remote tool.', 'blocked');
    } catch (e) { throw failure(e); }
  }

  private async edit(p:Project,tool:string,input:ToolData,ctx:OperationContext) {
    const file:string = input.path;
    const create = input.mode === 'create';
    const patch = tool === 'remote_patch';
    const actions:FileAction[] = create ? ['create'] : ['read','write'];
    if (input.createParents) actions.push('createParents');
    requirePath(p,file,actions);
    textOnly(file);
    const encoding = textEncoding(p,file);
    const check = () => {
      ctx.check();
      requirePath(p,file,actions);
      if (encoding !== textEncoding(p,file)) throw new OperationError('stale_revision',reasons.stale_revision,'blocked');
      this.documents.assertClean(p,file);
    };
    check();
    const files = this.service(p,ctx,check);
    const initial = create ? undefined : await this.snapshots.load(p,ctx,files,file,input.expectedRevision);
    const decoded = initial ? decodeText(initial.bytes,encoding) : {text:'',bom:false};
    if (Buffer.byteLength(decoded.text)>MAX_EDIT) throw new OperationError('edit_too_large',reasons.file_too_large,'blocked');
    const text = patch ? applyEdits(decoded.text,input.edits) : input.content;
    exactText(text);
    if (Buffer.byteLength(text)>MAX_EDIT) throw new OperationError('edit_too_large',reasons.file_too_large,'blocked');
    const bytes=encodeText(text,encoding,decoded.bom);
    if (bytes.length>MAX_EDIT) throw new OperationError('edit_too_large',reasons.file_too_large,'blocked');
    const write:WriteOptions = {mode:create?'create':'replace',expectedRevision:input.expectedRevision,createParents:input.createParents};
    const wouldChange = !initial || !initial.bytes.equals(bytes);
    if (!wouldChange && initial) {
      const current = await files.stat(file,true);
      if (current?.revision !== input.expectedRevision) throw new OperationError('stale_revision',reasons.stale_revision,'blocked');
      return {status:input.dryRun?'ready':'unchanged',revision:current!.revision,wouldChange:false,size:bytes.length,
        backupRequired:false,backupCreated:false,approvalRequired:false,encoding,bom:decoded.bom,directoriesNeeded:[]};
    }
    const plan = await files.plan(file,write);
    const summary = {...plan,encoding,bom:decoded.bom,wouldChange,size:bytes.length,approvalRequired:p.policy.askChanges,
      lineEndings:{before:endings(decoded.text),after:endings(text)}};
    if (input.dryRun) return {status:'ready',...summary};
    await currentTrace()?.plan([{path:posix.join(p.config.remotePath,file)}]);
    if (summary.approvalRequired) {
      await ctx.approve(p.label + ' · Publish a Remote change?', [
        tool + ' · ' + JSON.stringify(file), 'Version · ' + (input.expectedRevision || 'create only'),
        'Method · ' + plan.replacement + ' · ' + encoding + ' · ' + bytes.length + ' bytes',
        plan.backupRequired ? 'A verified backup is required.' : 'No backup will be created.',
        'Line endings · ' + JSON.stringify(summary.lineEndings),
        patch ? JSON.stringify(input.edits,null,2) : JSON.stringify(text),
      ].join('\n'));
    }
    check();
    const result=await files.write(file,bytes,{...write,expectedReplacement:plan.replacement});
    if (result.status !== 'unchanged') await this.refresh(p,file,bytes);
    return {...result,status:patch && result.status==='updated' ? 'patched' : result.status,encoding,bom:decoded.bom};
  }

  private async inspect(p:Project, files:RemoteFiles, item:Change) {
    const stat = await files.stat(item.from,true);
    if (!stat) {
      if (item.to) {
        if (await files.alreadyMoved(item.from,item.to,item.revision)) {
          const current = await files.stat(item.to,true);
          if (current?.revision) return {status:'alreadyMoved',revision:current.revision};
        }
        if (await files.stat(item.to)) throw new OperationError('target_exists',reasons.target_exists,'blocked');
        throw new OperationError('not_found',reasons.not_found,'blocked');
      }
      return {status:'notFound'};
    }
    if (stat.type !== 'file') throw new OperationError('unsafe_path',reasons.unsafe_path,'blocked');
    if (stat.revision !== item.revision) throw new OperationError('stale_revision',reasons.stale_revision,'blocked');
    const directoriesNeeded:string[] = [];
    if (item.to) {
      if (await files.stat(item.to)) throw new OperationError('target_exists',reasons.target_exists,'blocked');
      let parent = posix.dirname(item.to);
      while (parent!=='.') {
        const node = await files.stat(parent);
        if (node?.type==='directory') break;
        if (node) throw new OperationError('unsafe_path',reasons.unsafe_path,'blocked');
        requirePath(p,parent,['createParents']);
        directoriesNeeded.unshift(parent);
        parent = posix.dirname(parent);
      }
    }
    const backup = p.config.backup;
    return {status:'ready',directoriesNeeded,
      backupRequired:!item.to && backup.enabled && backup.versions>0 && backup.onDelete};
  }

  private async batch(p:Project,tool:string,input:ToolData,ctx:OperationContext) {
    const items = prepareBatch(p,tool,input);
    const root = p.config.remotePath;
    if (!input.dryRun) await currentTrace()?.plan(items.map(item=>({path:posix.join(root,item.from),
      destination:item.to ? posix.join(root,item.to) : undefined})));
    const outcomes:ToolData[] = [];
    const checks=items.map(({from,to})=>()=>{
      ctx.check();
      this.documents.assertClean(p,from);
      if (to) this.documents.assertClean(p,to);
    });
    let unknown = 0, failed = 0, cancelled = 0, confirmed = 0;
    for (let i=0;i<items.length;i++) {
      const {from,to,revision} = items[i];
      const check = checks[i];
      const result:ToolData = to ? {from,to} : {path:from};
      outcomes.push(result);
      if (ctx.signal.aborted) {result.status='cancelled';cancelled++;continue;}
      try {
        check();
        const files = this.service(p,ctx,check);
        const plan = await this.inspect(p,files,items[i]);
        if (plan.status !== 'ready' || input.dryRun) {
          Object.assign(result,plan);
          ++confirmed;
          continue;
        }
        if (p.policy.askChanges) {
          await ctx.approve(p.label + ' · ' + (to ? 'Move' : 'Delete') + ' Remote file?',[
            'Source · ' + JSON.stringify(from),to ? 'Destination · ' + JSON.stringify(to) : '',
            'Revision · ' + revision,JSON.stringify(plan),
          ].filter(Boolean).join('\n'));
        }
        check();
        if (to) {
          const moved = await files.move(from,to,revision);
          Object.assign(result,moved,{status:tool==='rename_files' && moved.status==='moved' ? 'renamed' : moved.status});
          await this.refresh(p,to);
        } else Object.assign(result,await files.remove(from,revision));
        ++confirmed;
        await this.refresh(p,from,null);
      } catch (e) {
        const error=failure(e);
        const status = error.status === 'unknown' ? 'unknown' : error.status === 'cancelled' ? 'cancelled'
          : error.code === 'target_exists' ? 'targetExists' : error.code === 'stale_revision' ? 'conflict' : 'failed';
        if (status==='unknown') ++unknown;
        else if (status==='cancelled') ++cancelled;
        else ++failed;
        Object.assign(result,{status,error:{code:error.code,message:error.message}},error.result);
      }
    }
    const result = {files:outcomes,dryRun:input.dryRun,total:items.length,partial:!!confirmed && !!(unknown || failed || cancelled)};
    if (unknown || failed || cancelled) ctx.fail('batch_incomplete','Review every outcome before another change.',
      unknown?'unknown':failed?'failed':'cancelled',result);
    return result;
  }

  private async conflicts(p:Project,tool:string,input:ToolData,ctx:OperationContext,files:RemoteFiles) {
    const list = this.documents.list(p).filter(item=>item.targetId === p.targetId && item.status === 'conflict' &&
      item.profile === p.profile && fileRight(p.policy,item.path,'metadata') && !containsSecret(item.path));
    const matches = list.map(item=>({path:item.path,status:item.status,workspace:p.folder.bucket,
      conflictId:digest(JSON.stringify([p.targetId,p.sessionId,ctx.owner,item.path,item.stamp]))}));
    if (tool === 'conflicts_list') return {ok:true,conflicts:matches.slice(0,input.limit)};
    const row = matches.find(item=>item.conflictId===input.conflictId);
    if (!row) throw new OperationError('not_found','No accessible conflict exists for this session.', 'blocked');
    if (tool === 'conflicts_get') return {ok:true,...row};
    requirePath(p,row.path,['read']);
    const encoding = textEncoding(p,row.path);
    const local = await this.documents.savedConflict(p,row.path);
    ctx.check();
    if (!local || local.length>MAX_EDIT) throw new OperationError('snapshot_unavailable','Compare the working file in the editor.', 'blocked');
    exactText(decodeText(local,encoding).text);
    if (tool === 'conflicts_read' && input.side === 'local') {
      const page = textPage(local,encoding,input.offset,input.maxBytes);
      return {ok:true,...row,...page,side:'local',offset:input.offset,truncated:!page.eof,sha256:digest(local)};
    }
    const current = tool==='conflicts_read'
      ? await this.snapshots.conflict(p,ctx,files,row.path,row.conflictId,input.offset)
      : await this.snapshots.load(p,ctx,files,row.path);
    ctx.check();
    if (tool === 'conflicts_read') {
      const page = textPage(current.bytes,encoding,input.offset,input.maxBytes);
      return {ok:true,...row,...page,side:'remote',revision:current.revision,offset:input.offset,truncated:!page.eof};
    }
    const max = 256*1024;
    const a = textPage(current.bytes,encoding,0,max);
    const b = textPage(local,encoding,0,max);
    return {ok:true,...row,revision:current.revision,truncated:!a.eof||!b.eof,
      diff:'--- remote\n+++ saved working copy\n-' + a.content.replace(/\n/g,'\n-') + '\n+' + b.content.replace(/\n/g,'\n+')};
  }
}
