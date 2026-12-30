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
const {validateConfiguration}=require('../../src/access/configuration');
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
    const ajv=new Ajv({strict:false,validateFormats:false});
    for(const [index,sample] of pairs.entries()){
      if(!sample.name)continue;
      const actual=tools.find(t=>t.name===sample.name);
      expect(actual).toBeDefined();
      expect(ajv.validate(actual.inputSchema,sample.arguments)).toBe(true);
      expect(()=>validateCall(actual.name,sample.arguments)).not.toThrow();
      expect(typeof pairs[index+1].ok).toBe('boolean');
      used.add(sample.name);
      const topic=await doc({topic:'tool:'+sample.name});
      expect(topic.ok).toBe(true);
      expect(examples(topic.content)).toEqual([sample,pairs[index+1]]);
      expect(topic.content).toContain('Required in a managed call');
      expect(topic.content).toContain('Optional or conditional');
    }
    expect([...used].sort()).toEqual(tools.map(t=>t.name).sort());
    expect((await doc({topic:'../package.json'})).error.code).toBe('topic_not_found');
    expect((await doc({topic:'tool:missing'})).error.code).toBe('topic_not_found');
    expect((await doc({topic:'local',cursor:'not-a-cursor'})).error.code).toBe('cursor_expired');
  },35000);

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
