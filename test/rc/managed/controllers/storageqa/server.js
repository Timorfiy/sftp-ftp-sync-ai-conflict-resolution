'use strict';
const {spawn}=require('node:child_process');
const net=require('node:net');
const {once}=require('node:events');
const {createInterface}=require('node:readline');
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const lab=require('../netlab/lab');

const observer = String.raw`
$c=FFI::cdef("int inotify_init1(int);int inotify_add_watch(int,const char*,unsigned int);","libc.so.6");
$fd=$c->inotify_init1(2048);
$mask=0x1000000 | 0x2000000 | 1 | 8 | 32 | 64 | 128 | 256 | 512;
$watch=[];
foreach(array_slice($argv,1) as $dir){
  if(!preg_match('#^/home/lab/bench/public/storageqa-[0-9a-f-]{36}/(base|second|local)(/hidden)?$#D',$dir))exit(2);
  $watch[$dir]=$c->inotify_add_watch($fd,$dir,$mask);
  if($watch[$dir]<0)exit(3);
}
$f=fopen('php://fd/'.$fd,'rb');if(!$f)exit(4);
stream_set_blocking($f,false);
echo "{\"ready\":true}\n";flush();
while($next=fgets(STDIN)){
  if(trim($next)==='stop')break;
  $counts=[];
  while(($bytes=@fread($f,65536))!==false&&strlen($bytes)>0){
    for($i=0;$i+16<=strlen($bytes);){
      $v=unpack('Vwd/Vmask/Vcookie/Vlen',substr($bytes,$i,16));$i+=16;
      $name=rtrim(substr($bytes,$i,$v['len']),"\0");$i+=$v['len'];
      if($v['mask']&0x4000){$counts['overflow']=true;continue;}
      $key= ($v['mask']&0x40000000)?'directory':match($name){
        'review.php'=>'opened','untouched.php'=>'unopened','service.log'=>'siteLog','sibling.php'=>'nested',
        'control.watch'=>'watcher','sync.txt'=>'sync',default=>'other'
      };
      foreach([1=>'reads',8=>'writes',32=>'open',64=>'movedFrom',128=>'movedTo',256=>'created',512=>'deleted'] as $bit=>$op){
        if($v['mask']&$bit){$x=$key.'.'.$op;$counts[$x]=($counts[$x]??0)+1;}
      }
    }
  }
  echo json_encode((object)$counts),"\n";flush();
}
`;

class Site {
  constructor() {
    this.id='storageqa-'+crypto.randomUUID();
    this.container=lab.read().id+'-ssh';
    assert(/^synclab-[a-f0-9]{12}-ssh$/.test(this.container));
    this.root=lab.paths('bench').root+'/'+this.id;
    this.private=lab.paths('bench').private+'/'+this.id;
    this.base=this.root+'/base';this.second=this.root+'/second';this.local=this.root+'/local';
    this.monitors=[];
  }
  setup(){
    assert.equal(lab.docker('inspect','--format','{{index .Config.Labels "synclab"}}',this.container),lab.read().id);
    lab.docker('exec','--user','lab',this.container,'mkdir','-m','700',
      this.root,this.base,this.base+'/hidden',this.second,this.local,this.private);
  }
  digest(dir,name){
    assert([this.base,this.local,this.second].includes(dir));
    assert(/^(?:review\.php|control\.watch|sync\.txt|service\.log|untouched\.php)$/.test(name));
    return lab.docker('exec','--user','lab',this.container,'sha256sum','--',dir+'/'+name).split(' ')[0];
  }
  names(dir){
    assert([this.base,this.local,this.second].includes(dir));
    return lab.docker('exec','--user','lab',this.container,'find',dir,'-type','f','-printf','%P\n').split('\n').filter(Boolean).sort();
  }
  async observe(...dirs) {
    assert(dirs.length&&dirs.every(d=>[this.base,this.local,this.second,this.base+'/hidden'].includes(d)));
    const task=spawn('docker',['--context','desktop-linux','exec','--interactive','--user','lab',this.container,
      'php','-d','display_errors=0','-r',observer,'--',...dirs],{stdio:['pipe','pipe','pipe'],windowsHide:true});
    task.stderr.resume();task.stdin.on('error',()=>{});
    const reader=createInterface({input:task.stdout,crlfDelay:Infinity});
    const lines=reader[Symbol.asyncIterator]();
    const get=async()=>{
      let timer;
      try{
        const row=await Promise.race([lines.next(),new Promise((_,no)=>timer=setTimeout(()=>no(Error('server-observer-timeout')),10000))]);
        if(row.done)throw Error('server-observer-exited');
        return JSON.parse(row.value);
      }finally{clearTimeout(timer);}
    };
    const close=async()=>{
      if(task.exitCode!==null)return;
      task.stdin.end('stop\n');
      let timer;
      try{await Promise.race([once(task,'exit'),new Promise(ok=>timer=setTimeout(ok,5000))]);}
      finally{clearTimeout(timer);if(task.exitCode===null)task.kill();}
    };
    this.monitors.push(close);
    assert((await get()).ready);
    return async()=>{task.stdin.write('checkpoint\n');return get();};
  }
  async stop(){await Promise.allSettled(this.monitors.map(close=>close()));}
}

class Relay {
  constructor(){this.clients=new Set();this.connections=0;this.bytes=0;}
  async start(){
    const {host,port}=lab.ssh('full');
    assert.equal(host,'127.0.0.1');
    this.server=net.createServer(local=>{
      this.connections++;
      const remote=net.connect(port,host);
      const end=()=>{local.destroy();remote.destroy();};
      for(const socket of [local,remote]) {
        this.clients.add(socket);
        socket.on('error',end);
        socket.on('close',()=>{this.clients.delete(socket);end();});
      }
      remote.on('data',data=>{this.bytes+=data.length;});
      local.pipe(remote);remote.pipe(local);
    });
    this.server.listen(0,'127.0.0.1');
    await once(this.server,'listening');
    this.port=this.server.address().port;
  }
  drop(){for(const socket of this.clients)socket.destroy();}
  async close(){this.drop();if(this.server?.listening)await new Promise(resolve=>this.server.close(resolve));}
}
module.exports={Site,Relay};
