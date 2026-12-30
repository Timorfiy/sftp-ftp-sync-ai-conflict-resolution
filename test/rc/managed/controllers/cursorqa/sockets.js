'use strict';
const assert=require('node:assert/strict');
const path=require('node:path');
const {readArchive,writeArchive}=require('../../../test/rc/artifacts');
const {Installed,lab}=require('../stage-run');
// A counter in the independent QA extension, armed before product activation.
// Count only connections to the disposable loopback endpoint. No payload capture.
class ObservedEditor extends Installed {
 async install(file) {
   if(file!==path.join(this.root,'probe.vsix'))return super.install(file);
   const {host,port}=lab.ssh('full','none');
   assert.equal(host,'127.0.0.1');
   assert(Number.isInteger(port)&&port>0&&port<=65535);
   const entries=await readArchive(file),script='extension/extension.js';
   const before=entries.get(script).toString();
   const marker='const product = vscode.extensions.getExtension';
   const marker2="if (request.op === 'info') return info();";
   assert(before.includes(marker)&&before.includes(marker2));
   const data=before.replace(marker,[
     'const counters={connected:0,active:0};',
     "const events=require('node:diagnostics_channel').channel('net.client.socket');",
     "const observe=({socket})=>{socket.once('connect',()=>{",
     " if(socket.remoteAddress==='127.0.0.1'&&socket.remotePort==="+port+"){",
     "   counters.connected++; counters.active++;socket.once('close',()=>counters.active--);",
     " }",
     "});};",
     "events.subscribe(observe);",
     "context.subscriptions.push({dispose(){events.unsubscribe(observe);}});",marker
   ].join('\n')).replace(marker2,[
     "if(request.op==='connectionCounters')return {...counters};",
     "if(request.op==='uiCommands')return (await vscode.commands.getCommands(true)).filter(name=>/DecreaseViewSize|focusSideBar|decreaseViewSize/.test(name));",
     marker2].join('\n'));
   entries.set(script,Buffer.from(data));
   const instrument=path.join(this.root,'observed-qa.vsix');
   await writeArchive(instrument,entries);
   return super.install(instrument);
 }
}
module.exports={ObservedEditor};
