'use strict';
// Bundled on the controller host with the project's installed, locked MCP SDK.
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { StdioClientTransport } = require('@modelcontextprotocol/sdk/client/stdio.js');
const { textReply } = require('../../../fixtures/mcpText');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkStdio(exe, extension, root, env) {
  const registry=path.join(root,'offline-registry');
  fs.mkdirSync(registry,{recursive:true,mode:0o700});
  const args=[path.join(extension,'resources/mcp/launch.cjs'),'--external-directory',registry,'--workspace',root+'/workspace'];
  const transport=new StdioClientTransport({command:exe,args,env:{...env,ELECTRON_RUN_AS_NODE:'1'},cwd:root,stderr:'pipe'});
  const client=new Client({name:'linux-installed-check',version:'1.0.0'},{capabilities:{}});
  const stats={stderrBytes:0,topics:0,tools:0,pages:0,twoBlocks:0};
  transport.stderr?.on('data',data=>{stats.stderrBytes+=data.length;});
  async function call(name,input={}) {
    const {content}=await client.callTool({name,arguments:input},undefined,{timeout:12000});
    if(content.length===2)stats.twoBlocks++;
    return textReply(content);
  }
  try {
    await client.connect(transport,{timeout:12000});
    const server=client.getServerVersion();
    assert.equal(server.name,'sftp-sync-ai-conflicts');
    assert.equal(server.version,'1.0.0');
    const tools=(await client.listTools()).tools;
    assert.equal(tools.length,36);
    stats.tools=tools.length;
    const guides=JSON.parse(fs.readFileSync(path.join(extension,'resources/mcp/guides.json')));
    const index=await call('get_documentation');
    assert.deepEqual(index.topics,Object.entries(guides).map(([topic,[title]])=>({topic,title})));
    for (const {topic} of index.topics) {
      let text='',cursor;
      do {
        const page=await call('get_documentation',{topic,...(cursor?{cursor}:{})});
        assert(page.ok&&page.content&&page.topic===topic);
        assert(++stats.pages<1000);
        text+=page.content;cursor=page.cursor;
      } while(cursor);
      let file=path.join(extension,guides[topic][1]);
      if(!fs.existsSync(file))file=path.join(extension,guides[topic][1].toLowerCase());
      assert(fs.readFileSync(file).equals(Buffer.from(text)));
      stats.topics++;
    }
    stats.discovery=(await call('conflicts_workspaces')).error?.code;
    assert.equal(stats.discovery,'editor_required');
    assert(stats.twoBlocks>0&&stats.topics>=24);
    return stats;
  } finally {await client.close().catch(()=>{});}
};
