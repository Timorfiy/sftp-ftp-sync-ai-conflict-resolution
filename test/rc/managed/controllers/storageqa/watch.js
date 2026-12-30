'use strict';
const fs=require('node:fs');
const fsp=require('node:fs/promises');
const path=require('node:path');
const assert=require('node:assert/strict');
const {patterns,hits,category,allowed,incr,relative}=require('./categories');

function inventory(){return {counts:{},bytes:{},hits:{},unexpected:{},unreadable:{},links:0,skippedLarge:0};}
class Monitor {
  constructor(root,values) {
    this.root=path.resolve(root);
    assert(/^storageqa-[a-zA-Z0-9._-]+$/.test(path.basename(this.root)));
    assert.equal(fs.realpathSync.native(this.root).toLowerCase(),this.root.toLowerCase());
    this.labels=patterns(values);
    this.queue=new Set();this.busy=0;
    this.events={...inventory(),events:{},failures:0,coalesced:0,overflow:0};
  }
  async inspect(file,report,transient=false) {
    const rel=relative(this.root,file);if(!rel)return;
    const group=category(rel);
    try {
      const stat=await fsp.lstat(file);
      if(stat.isSymbolicLink()){report.links++;return;}
      if(!stat.isFile())return;
      incr(report.counts,group);incr(report.bytes,group,stat.size);
      if(!stat.size)return;
      if(group==='installed'&&transient)return;
      if(transient&&stat.size>2*1024*1024){report.skippedLarge++;return;}
      const resolved=await fsp.realpath(file);
      if(!relative(this.root,resolved)) {report.links++;return;}
      const found=new Set();
      if(stat.size<=2*1024*1024){
        for(const tag of hits(await fsp.readFile(file),this.labels))found.add(tag);
      }else{
        let tail=Buffer.alloc(0);
        for await(const part of fs.createReadStream(file,{highWaterMark:256*1024})){
          const joined=Buffer.concat([tail,part]);
          for(const tag of hits(joined,this.labels))found.add(tag);
          tail=joined.subarray(-210);
        }
      }
      for(const tag of found){
        const key=group+'.'+tag;
        incr(report.hits,key);
        if(!allowed(group,tag))incr(report.unexpected,key);
      }
    } catch (error) {
      incr(report.unreadable,group+'.'+String(error.code||'unknown'));
    }
  }
  watch(){
    this.watcher=fs.watch(this.root,{recursive:true},(kind,relativeName)=>{
      if(!relativeName)return;
      const file=path.resolve(this.root,relativeName);
      const name=relative(this.root,file);if(!name)return;
      incr(this.events.events,category(name)+'.'+kind);
      if(this.queue.has(file))this.events.coalesced++;
      if(this.queue.size>4096){this.events.overflow++;return;}
      this.queue.add(file);
      this.pump();
    });
    this.watcher.on('error',()=>this.events.failures++);
  }
  pump() {
    while(this.busy<6&&this.queue.size) {
      const file=this.queue.values().next().value;
      this.queue.delete(file);this.busy++;
      this.inspect(file,this.events,true).finally(()=>{this.busy--;this.pump();});
    }
  }
  async snapshot(){
    const report=inventory();
    const walk=async dir=>{
      let list;
      try{list=await fsp.readdir(dir,{withFileTypes:true});}
      catch(e){incr(report.unreadable,'directory.'+String(e.code||'unknown'));return;}
      const files=[];
      for(const row of list){
        const name=path.join(dir,row.name);
        if(row.isSymbolicLink())report.links++;
        else if(row.isDirectory())await walk(name);
        else if(row.isFile()){
          files.push(this.inspect(name,report));
          if(files.length===10)await Promise.all(files.splice(0));
        }
      }
      await Promise.all(files);
    };
    await walk(this.root);
    return report;
  }
  async close() {
    this.watcher?.close();
    const start=Date.now();
    while((this.busy||this.queue.size)&&Date.now()-start<10000)await new Promise(ok=>setTimeout(ok,20));
    return {...this.events,pending:this.busy+this.queue.size};
  }
}
module.exports={Monitor};
