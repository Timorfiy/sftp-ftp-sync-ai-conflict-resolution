'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
jest.mock('vscode',()=>require('../fixtures/liveConflict').editor());
jest.mock('../../src/host',()=>({getUserSetting:jest.fn()}));
const {Client}=require('@modelcontextprotocol/sdk/client/index.js');
const {StdioClientTransport}=require('@modelcontextprotocol/sdk/client/stdio.js');
const Ajv=require('ajv');
const {render}=require('../../scripts/mcp-reference');
const {validateCall}=require('../../src/mcp/tools');
const {getConfigurationSchema,validateConfiguration}=require('../../src/access/configuration');
const {Job}=require('../../src/mcp/operations');
const {textPage}=require('../../src/remote/text');
const {textReply}=require('../fixtures/mcpText');
const manifest=require('../../package.json');
const guides=require('../../resources/mcp/guides.json');

const root=path.resolve(__dirname,'../..');
const server=process.env.SFTP_TEST_SERVER || path.join(root,'dist','mcp-server.js');
const examples=s=>[...s.matchAll(/\x60{3}json[ \t]*\r?\n([\s\S]*?)\x60{3}/g)].map(match=>JSON.parse(match[1]));
const clean=s=>s.replace(/\r\n/g,'\n');
const length=v=>Buffer.byteLength(typeof v==='string'?v:JSON.stringify(v));

describe('T60 installed MCP guide contracts and text-only reader',()=>{
  let client,workspace,tools;
  beforeAll(async()=>{
    workspace=await fs.mkdtemp(path.join(os.tmpdir(),'guide-check-'));
    client=new Client({name:'text-guide',version:manifest.version});
    const transport=new StdioClientTransport({command:process.execPath,args:[server,'--external-directory',path.join(workspace,'none')],
      env:{HOME:workspace,USERPROFILE:workspace,TEMP:workspace,TMP:workspace,SSH_AUTH_SOCK:'',SSH_AGENT_PID:''},stderr:'pipe'});
    await client.connect(transport);
    ({tools}=await client.listTools());
  });
  afterAll(async()=>{
    await client?.close();
    if(workspace)await fs.rm(workspace,{recursive:true,force:true});
  });
  const doc=async(args={})=>{
    const result=await client.callTool({name:'get_documentation',arguments:args});
    const parsed=textReply(result.content);
    expect(parsed).toEqual(result.structuredContent);
    expect(!!result.isError).toBe(!parsed.ok&&parsed.terminal!==false);
    if(length(parsed)>4096) {
      expect(result.content).toHaveLength(2);
      expect(length(result.content[0].text)).toBeLessThan(512);
    }
    return parsed;
  };

  test('matches the 36 production schemas, every supplied argument and the client-side index without credentials',async()=>{
    expect(tools).toHaveLength(36);
    const list=await doc();
    expect(list.version).toBe(manifest.version);
    expect(list.topics.map(t=>t.topic)).toEqual(Object.keys(guides));
    const sizes={instructions:length(client.getInstructions()),descriptions:length(tools.map(t=>t.description)),
      toolsList:length(tools),index:length(list)};
    console.log(JSON.stringify({initialBytes:sizes}));
    expect(sizes.instructions).toBeLessThan(3000);
    expect(sizes.index).toBeLessThan(4096);
    const guide=clean(await fs.readFile(path.join(root,'docs/mcp-tools.md'),'utf8'));
    expect(guide).toEqual(render(tools));
    const pairs=examples(guide);
    const used=new Set();
    const receipts=new Map();
    const ajv=new Ajv({strict:false,validateFormats:false});
    for(const [index,sample] of pairs.entries()){
      if(!sample.name)continue;
      const args=sample.arguments,reply=pairs[index+1];
      const actual=tools.find(t=>t.name===sample.name);
      expect(actual).toBeDefined();
      expect(ajv.validate(actual.inputSchema,args)).toBe(true);
      expect(()=>validateCall(actual.name,args)).not.toThrow();
      expect(typeof reply.ok).toBe('boolean');
      expect(used.has(sample.name)).toBe(false);
      used.add(sample.name);
      const topic=await doc({topic:'tool:'+sample.name});
      expect(topic.ok).toBe(true);
      expect(examples(topic.content)).toEqual([sample,reply]);
      expect(topic.content).toContain('Required in a managed call');
      expect(topic.content).toContain('Optional or conditional');
      const preview=Object.hasOwn(actual.inputSchema.properties,'dryRun');
      expect(topic.content.includes('including dryRun')).toBe(preview);
      const previewArgs={...args,dryRun:true};
      expect(ajv.validate(actual.inputSchema,previewArgs)).toBe(preview);
      if(preview)expect(validateCall(sample.name,previewArgs).dryRun).toBe(true);
      else expect(()=>validateCall(sample.name,previewArgs)).toThrow();
      if(args.requestId){
        expect(reply.requestId).toBe(args.requestId);
        expect(reply.operationId).toEqual(expect.any(String));
        expect(receipts.has(reply.operationId)).toBe(false);
        receipts.set(reply.operationId,args.requestId);
      }
      if(args.operationId)expect(reply.operationId).toBe(args.operationId);
    }
    for(const [index,sample] of pairs.entries()){
      const id=sample.arguments?.operationId;
      if(!id)continue;
      expect(receipts.has(id)).toBe(true);
      const reply=pairs[index+1];
      if(sample.name==='ssh_output')expect(reply).not.toHaveProperty('requestId');
      else expect(reply.requestId).toBe(receipts.get(id));
    }
    expect([...used].sort()).toEqual(tools.map(t=>t.name).sort());
    expect((await doc({topic:'../package.json'})).error.code).toBe('topic_not_found');
    expect((await doc({topic:'tool:missing'})).error.code).toBe('topic_not_found');
    expect((await doc({topic:'local',cursor:'not-a-cursor'})).error.code).toBe('cursor_expired');
  },35000);

  test('sample replies match the documentation, configuration and byte-page handlers',async()=>{
    const pairs=examples(await fs.readFile(path.join(root,'docs/mcp-tools.md'),'utf8'));
    const samples=Object.fromEntries(pairs.flatMap((pair,i)=>pair.name?[[pair.name,{args:pair.arguments,reply:pairs[i+1]}]]:[]));
    const help=samples.get_documentation;
    expect(await doc(help.args)).toMatchObject(help.reply);
    const schema=samples.get_configuration_schema;
    expect({ok:true,...getConfigurationSchema(schema.args.section,schema.args.protocol)}).toMatchObject(schema.reply);
    const config=samples.validate_configuration;
    expect({ok:true,...validateConfiguration(config.args.configuration,config.args.profile)}).toMatchObject(config.reply);
    const {args,reply}=samples.remote_read;
    const source=Buffer.from(samples.remote_write.args.content);
    expect(reply.result).toEqual({...textPage(source,'utf-8',args.offset,args.maxBytes),offset:args.offset,
      revision:samples.remote_write.reply.result.revision});
    expect(samples.conflicts_wait.args.expectedRevision).toBe(samples.conflicts_resolve.reply.revision);
    expect(samples.db_query.args.transactionId).toBe(samples.db_transaction.reply.result.transactionId);
    expect(samples.db_query.reply.result).toMatchObject(samples.db_wait.reply.result);

    // Exercise the real page encoder with synthetic output. No SSH login or command.
    const signal=new AbortController().signal;
    const project={aiSignal:signal,guard:()=>()=>{},traceTarget:()=>({}),sessionId:samples.ssh_exec.args.sessionId};
    const job=new Job(project,'ssh_exec',{owner:'guide',signal,check(){}},{release(){}},samples.ssh_exec.args);
    try {
      job.output('No syntax errors detected in index.php\n','',false);
      const page=samples.ssh_output;
      expect(job.outputPage(page.args)).toEqual({...page.reply,operationId:job.operationId});
    } finally { job.expire(); }
  });

  test('topic pages reconstruct every supplied guide verbatim and use byte-safe offsets',async()=>{
    for(const [topic,[,file,...related]] of Object.entries(guides)){
      let cursor,body='',pages=0;
      do {
        const part=await doc({topic,cursor});
        expect(part.ok).toBe(true);
        expect(part.topic).toBe(topic);
        expect(length(part.content)).toBeLessThanOrEqual(12*1024);
        expect(part.content).not.toContain('\ufffd');
        expect(part.related).toEqual(related);
        expect(related.every(id=>Object.hasOwn(guides,id))).toBe(true);
        body+=part.content;
        cursor=part.cursor;
        expect(++pages).toBeLessThan(100);
      }while(cursor);
      const base=path.resolve(path.dirname(server),'..');
      const original=await fs.readFile(path.join(base,file),'utf8').catch(()=>fs.readFile(path.join(base,file.toLowerCase()),'utf8'));
      expect(body).toBe(original);
    }
  },35000);

  test('every editor command has a named location and every full connection recipe validates as shipped',async()=>{
    const docs=await fs.readFile(path.join(root,'docs/commands.md'),'utf8');
    for(const command of manifest.contributes.commands){
      const suffix=command.command.slice('sftpSyncAI.'.length);
      const row=docs.split('\n').find(line=>line.includes(String.fromCharCode(96)+suffix+String.fromCharCode(96)+' |'));
      expect(row).toBeDefined();
      expect(row).toContain('**'+command.title+'**');
      expect(row).not.toContain('undefined');
    }
    const reader=new Ajv({strict:false});
    for(const name of ['definitions','simple-config.schema','sftp.schema','ftp.schema','config.schema']){
      const filename='schema/'+name+'.json';
      reader.addSchema({$id:'https://demo.invalid/'+filename,...JSON.parse(await fs.readFile(path.join(root,filename),'utf8'))});
    }
    const schema=reader.getSchema('https://demo.invalid/schema/config.schema.json');
    let count=0;
    for(const file of ['README.md','docs/connection-settings.md','docs/configuration.md','docs/recipes.md']){
      for(const config of examples(await fs.readFile(path.join(root,file),'utf8'))){
        const result=validateConfiguration(config);
        expect({file,errors:result.errors}).toEqual({file,errors:[]});
        expect(schema(config)).toBe(true);
        expect(JSON.stringify(config)).not.toMatch(/"(?:password|secret|token)"\s*:/i);
        ++count;
      }
    }
    expect(count).toBeGreaterThanOrEqual(10);
  });
});
