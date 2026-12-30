import * as fs from 'fs';
import * as path from 'path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { version } from '../../package.json';
import { listExternalConnections, readExternalKey } from './externalConnection';
import { Link, Launch, launchSchema, rejected } from './ipc';
import { MCP_CONFIG_ENV, MCP_SERVER_NAME } from './conflictContract';
import { tools, MAX_IPC, validateCall, legacyNames } from './tools';
import { OperationError, ToolData } from './operationContext';
import { documentation } from './documentation';

interface External {directory: string; pinned?: string}
type LaunchOptions = Launch | External;
function samePath(a:string,b:string) {
  if (!path.isAbsolute(a) || !path.isAbsolute(b)) return false;
  const key = (file:string) => process.platform === 'win32' ? path.resolve(file).toLowerCase() : path.resolve(file);
  return key(a) === key(b);
}

/** The stdio process routes opaque tool calls. It does not open workspace files or connect to a server. */
class Router {
  private links = new Map<string,Link>();
  constructor(private options: LaunchOptions) {}
  close() {
    for (const link of this.links.values()) link.close();
    this.links.clear();
  }
  private windows() {
    const options = this.options;
    const external = 'directory' in options;
    const addresses = external ? listExternalConnections(options.directory) : [options];
    const current = new Set(addresses.map(a=>a.instance));
    for (const [id,link] of this.links) {
      if (!current.has(id)) { this.links.delete(id); link.close(); }
    }
    const result: Link[] = [];
    for (const address of addresses) {
      const id = address.instance;
      let link = this.links.get(id);
      if (!link) {
        try {
          const launch = external ? readExternalKey(options.directory,address) : options;
          const created = new Link(launch,external ? 'external' : 'builtin',()=>{
            if (this.links.get(id) === created) this.links.delete(id);
          });
          this.links.set(id,created);
          link = created;
        } catch { continue; }
      }
      result.push(link);
    }
    if (!result.length) throw new OperationError('editor_required','Open a trusted project in a compatible editor and review external MCP in User settings.', 'blocked');
    return result;
  }

  async call(name: string, args: unknown) {
    const input = validateCall(name,args);
    if (name === 'get_documentation') return documentation(input);
    const windows = this.windows();
    const pinned = 'directory' in this.options ? this.options.pinned : undefined;
    const configCall = name === 'get_configuration_schema' || name === 'validate_configuration';
    if (configCall && !pinned && windows.length === 1) return windows[0].request(name,input);
    if (!pinned && windows.length === 1 && !('directory' in this.options)) return windows[0].request(name,input);
    const results = await Promise.all(windows.map(async link=>{
      try {
        const list = await link.request('conflicts_workspaces',{});
        if (!Array.isArray(list.workspaces)) return [];
        return list.workspaces.filter(w => !pinned || samePath(w.root,pinned)).map(workspace=>({link,workspace}));
      } catch { return []; }
    }));
    const projects: Array<{link:Link;workspace:ToolData}> = results.flat();
    if (name === 'conflicts_workspaces') {
      if (!projects.length) throw new OperationError('workspace_unavailable','No compatible project is available. Review the selected editor window.', 'blocked');
      return {ok:true,workspaces:projects.map(p=>p.workspace)};
    }
    const matches = projects.filter(({workspace})=>!input.workspace || input.workspace === workspace.bucket ||
      (legacyNames.includes(name) && samePath(workspace.root,input.workspace)));
    if (matches.length !== 1) throw new OperationError(matches.length?'ambiguous_workspace':'wrong_workspace',
      matches.length?'Choose one project and close duplicate windows for that root.':'The selected project is not available in this exchange.', 'blocked');
    return matches[0].link.request(name,configCall ? input : {...input,workspace:matches[0].workspace.bucket});
  }
}

export function toolResult(data: ToolData, tool = '') {
  const error = data.ok === false && data.terminal !== false;
  const text = JSON.stringify(data);
  const content = [{type:'text' as const,text}];
  if (!legacyNames.includes(tool) && Buffer.byteLength(text)>4096) {
    // Keep a short machine-readable summary. The second JSON block holds
    // the remaining fields once, including exact authorized page content.
    const {ok,status,terminal,operationId,requestId,timedOut,partial,...payload}=data;
    content[0].text = JSON.stringify({ok,status,terminal,operationId,requestId,timedOut,partial,dataBlock:1});
    content.push({type:'text',text:JSON.stringify(payload)});
  }
  return {content,structuredContent:data,...(error?{isError:true}:{})};
}

export function createConflictMcpServer(options: LaunchOptions, instructions: string) {
  const router = new Router(options);
  const server = new Server({name:MCP_SERVER_NAME,version},{capabilities:{tools:{}},instructions});
  server.onclose = () => router.close();
  server.setRequestHandler(ListToolsRequestSchema, async () => ({tools}));
  server.setRequestHandler(CallToolRequestSchema, async request=>{
    try {
      return toolResult(await router.call(request.params.name,request.params.arguments || {}),request.params.name);
    } catch (error) {
      return toolResult(rejected(error));
    }
  });
  return server;
}
function options(): LaunchOptions {
  const idx = process.argv.indexOf('--external-directory');
  const pinnedIdx = process.argv.indexOf('--workspace');
  if (idx >= 0) {
    const directory = process.argv[idx+1], pinned = pinnedIdx < 0 ? undefined : process.argv[pinnedIdx+1];
    if (!directory || !path.isAbsolute(directory) || (pinnedIdx >= 0 && (!pinned || !path.isAbsolute(pinned)))) {
      throw new Error('Invalid launcher arguments.');
    }
    return {directory,pinned};
  }
  return launchSchema.parse(JSON.parse(process.env[MCP_CONFIG_ENV] || 'null'));
}

export async function runConflictMcpServer(): Promise<void> {
  const config = options();
  const instructions = await fs.promises.readFile(path.join(__dirname,'..','resources','mcp','conflict-resolution-instructions.md'),'utf8');
  const server = createConflictMcpServer(config,instructions);
  const stop = () => { void server.close().catch(()=>undefined); };
  process.stdin.once('end',stop);
  process.stdin.once('close',stop);
  await server.connect(new StdioServerTransport(process.stdin,process.stdout,{maxBufferSize:MAX_IPC+65536}));
}
if (process.env[MCP_CONFIG_ENV] || process.argv.includes('--external-directory')) {
  void runConflictMcpServer().catch(()=>{
    process.stderr.write('SFTP Sync AI MCP launch configuration is invalid (protocol_mismatch). Restart the editor MCP connection.\n');
    process.exitCode = 1;
  });
}
