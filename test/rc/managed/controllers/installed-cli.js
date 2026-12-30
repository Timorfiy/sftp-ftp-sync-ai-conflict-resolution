'use strict';
const {record,report,cellSetup,waitFor,sleep,write,lab,start,screenshot}=require('./stage-run');
const {execute,connect,login}=require('./installed-mcp');
const fs=require('node:fs/promises'),path=require('node:path');
const assert=require('node:assert/strict');
async function cli(cell,id,needle='Blue Studio') {
  assert.equal(cell.editor,'vscode');
  await cell.probe({op:'editorSettings',name:'editor.accessibilitySupport',value:'on'});
  await cell.probe({op:'editorSettings',name:'terminal.integrated.gpuAcceleration',value:'off'});
  const before=await cell.probe({op:'info'});
  const open=await start(cell,'openConnectInTerminal',...(id?[id]:[]));
  await cell.done(open);
  const updated=await waitFor(async()=>{
    const info=await cell.probe({op:'info'});
    return info.terminals.length===before.terminals.length+1&&info;
  },'open personal PTY');
  const name=updated.terminals.find(n=>n.includes(needle));
  assert(name);
  const send=input=>cell.probe({op:'syntheticPty',name,input});
  const read=()=>cell.cdp.evaluate("Array.from(document.querySelectorAll('.terminal-wrapper.active .xterm-rows,.terminal-wrapper.active .xterm-accessibility-tree,.terminal-instance.active .xterm-rows,.terminal-instance.active .xterm-accessibility-tree')).map(el=>el.innerText).join('\\n').replace(/\\u00a0/g,' ')");
  const until=async (expr,label)=>waitFor(async()=>expr.test(await read()),label,16000);
  await sleep(900);
  await send('mysql --no-defaults --ssl-verify-server-cert --ssl-ca=/home/lab/ca.pem -h mysql.test -u reader -p');
  await until(/Enter password:\s*$/m,'server CLI password prompt');
  const input=lab.db('reader').password;
  await send(input);
  await until(/(?:MariaDB|MySQL) \[?\(none\)\]?>|mysql>|\[\(none\)\]>/i,'signed into the CLI');
  assert(!(await read()).includes(input),'Unexpected echo');
  await send('USE synclab;');
  await until(/Database changed|\[synclab\]>/,'select schema');
  await send("SELECT 17+25 AS answer, DATABASE() AS selected, VERSION() AS server_version;");
  await until(/\|\s*42\s*\|\s*synclab\s*\|\s*8\.4\./,'actual MySQL select');
  assert(!(await read()).includes(input),'Unexpected echo');
  record.interactiveMysql={login:true,chosenSchema:true,answer:42,server:'8.4',passwordInCommand:false};
  await screenshot(cell,'terminal-mysql');
  await send('quit');
  await until(/Bye/,'CLI disconnected');
  await send('exit');
  await waitFor(async()=> (await cell.probe({op:'info'})).terminals.length===before.terminals.length,'close PTY');
  record.interactiveMysql.closed=true;
  await report('CLI selected 42, exited');
}
async function run(cell){
  cell.opts.settings={'editor.accessibilitySupport':'on','terminal.integrated.gpuAcceleration':'off'};
  await cellSetup(cell);
  await fs.mkdir(path.dirname(cell.configFile));
  await write(cell.configFile,login());
  record.installation=await cell.launch();
  await report('Installed');
  await connect(cell);
  try{await cli(cell);}
  catch(e){
    record.terminalSurface=await cell.cdp.evaluate("Array.from(document.querySelectorAll('.xterm, .xterm-accessibility-tree,.xterm-rows')).map(el=>[el.className,el.innerText?.length,el.parentElement.className])");
    console.log(record.terminalSurface);
    throw e;
  }
  await cell.command('sftpSyncAI.emergencyDisconnect');
  record.completed=new Date().toISOString();
}
if(require.main===module)void execute(run);
module.exports={cli};
