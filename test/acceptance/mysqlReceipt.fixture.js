'use strict';
const {Duplex}=require('node:stream');

// Interpose on the actual SSH channel, below MySQL's TLS socket. Drop the
// server's next encrypted response without inspecting its payload.
function intercept(f) {
  const real=f.ssh.forward.bind(f.ssh);
  const control={drop:false,dropped:0};
  const spy=jest.spyOn(f.ssh,'forward').mockImplementationOnce(async(...args)=>{
    const wire=await real(...args);
    const stream=control.stream=new Duplex({
      read(){wire.resume();},
      write(data,encoding,callback){wire.write(data,encoding,callback);},
      final(callback){wire.end(callback);},
      destroy(error,callback){wire.resume();wire.close();callback(error);},
    });
    stream.close=()=>stream.destroy();
    stream.on('error',()=>{});
    wire.on('data',data=>{
      if(!control.drop){if(!stream.push(data))wire.pause();return;}
      control.dropped++;
      stream.destroy(Object.assign(new Error('Synthetic loss'),{code:'ECONNRESET'}));
    });
    wire.once('close',()=>stream.destroy());
    wire.once('end',()=>stream.push(null));
    return stream;
  });
  control.restore=()=>spy.mockRestore();
  return control;
}

module.exports={intercept};
