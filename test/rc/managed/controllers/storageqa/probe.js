'use strict';
// This code is part of the temporary QA extension only. It never writes raw
// observations. Calls outside this one generated profile are passed through.
const fs=require('node:fs');
const path=require('node:path');
const {category,patterns,hits,allowed,incr,relative}=require('./storage-categories.cjs');
module.exports=function arm(context,root,product){
  if(!/^storageqa-[a-zA-Z0-9._-]+$/.test(path.basename(root))||
     process.env.HOME!==path.join(root,'home')||process.env.USERPROFILE!==process.env.HOME||
     !relative(root,product.extensionPath)||!relative(root,context.extensionPath)||
     !relative(root,context.globalStorageUri.fsPath))throw Error('Invalid QA scope');
  const beforeActivation=!product.isActive;
  const productPath=product.extensionPath.replaceAll('\\','/').toLowerCase();
  const report={beforeActivation,method:{},product:{},markerHits:{},unexpected:{},failures:{},
    partialWrites:0,openedHandles:0,remainingHandles:0,wrapped:[],pid:process.pid};
  let active=[];
  let fault;
  const restore=[];
  function productFrame(){
    const trace=String(new Error().stack||'').replaceAll('\\','/').toLowerCase();
    return trace.includes(productPath+'/dist/extension.js');
  }
  function inspect(file,method,own) {
    const rel=relative(root,file);
    if(!rel)return;
    const group=category(rel);
    const attributed=own===undefined?productFrame():own;
    incr(report.method,group+'.'+method);
    if(attributed)incr(report.product,group+'.'+method);
    return {group,attributed};
  }
  function data(record,value,tail) {
    if(!record||!active.length||value===undefined)return;
    let block;
    if(typeof value==='string')block=Buffer.from(value);
    else if(Buffer.isBuffer(value)||value instanceof Uint8Array)block=Buffer.from(value);
    else return;
    if(tail?.last)block=Buffer.concat([tail.last,block]);
    if(tail)tail.last=Buffer.from(block.subarray(-210));
    const key=(record.attributed?'product.':'host.')+record.group+'.';
    for(const name of hits(block,active)){
      incr(report.markerHits,key+name);
      if(!allowed(record.group,name))incr(report.unexpected,key+name);
    }
  }
  function patch(obj,method,wrap,track=true) {
    const original=obj[method];
    if(typeof original!=='function')return;
    const replacement=wrap(original);
    try {
      obj[method]=replacement;
      if(obj[method]!==replacement)return;
      if(track){
        report.wrapped.push((obj===fs?'fs.':'promises.')+method);
        restore.push(()=>{if(obj[method]===replacement)obj[method]=original;});
      }
    } catch { /* Coverage is reported separately. */ }
  }
  function attached(handle,file,record) {
    const tail={};
    let written=0;
    report.openedHandles++;report.remainingHandles++;
    handle.once('close',()=>{report.remainingHandles--;tail.last=undefined;});
    for(const method of ['writeFile','appendFile','write','writev']){
      patch(handle,method,original=>async function(...args) {
        const observed=inspect(file,'fileHandle.'+method,record.attributed);
        if(fault==='ENOSPC'&&observed?.group==='cacheTemporary'&&written>0){
          fault=undefined;
          incr(report.failures,'simulatedENOSPC');
          report.partialWrites++;
          throw Object.assign(new Error('Synthetic cache quota reached.'),{code:'ENOSPC',syscall:'write'});
        }
        try {
          const result=await Reflect.apply(original,this,args);
          written++;
          if(method==='writev')for(const bytes of args[0])data(observed,bytes,tail);
          else if(method==='write'&&Buffer.isBuffer(args[0])){
            const offset=typeof args[1]==='number'?args[1]:0;
            data(observed,args[0].subarray(offset,offset+result.bytesWritten),tail);
          } else data(observed,args[0],tail);
          return result;
        }catch(error){incr(report.failures,'fileHandle.'+String(error.code||'unknown'));throw error;}
      },false);
    }
  }
  patch(fs.promises,'open',original=>async function(file,...args){
    const record=inspect(file,'open');
    const handle=await Reflect.apply(original,this,[file,...args]);
    if(record&&['cache','cacheTemporary','backup','backupSpool','backupMetadata','bindings','discovery',
      'receiptTemporary','receipts','productState','bindingFolder','temp'].includes(record.group))attached(handle,file,record);
    return handle;
  });
  for(const method of ['readFile','writeFile','appendFile','rename','unlink','mkdir','link','copyFile','rm','opendir','readdir']){
    patch(fs.promises,method,original=>async function(file,...args){
      const record=inspect(file,method);
      if(['rename','link','copyFile'].includes(method))inspect(args[0],method+'Target',record?.attributed);
      if(method==='rename'&&record?.group==='cacheTemporary'&&fault==='EACCES'){
        fault=undefined;
        incr(report.failures,'simulatedEACCES');
        throw Object.assign(new Error('Synthetic cache permission denial.'),{code:'EACCES',syscall:'rename'});
      }
      try {
        const result=await Reflect.apply(original,this,[file,...args]);
        if(method==='writeFile'||method==='appendFile')data(record,args[0]);
        return result;
      } catch(error){
        if(record?.group==='cacheTemporary'&&method==='rename')incr(report.failures,'actualRename.'+String(error.code||'unknown'));
        if(record?.group==='cache'&&method==='unlink')incr(report.failures,'actualUnlink.'+String(error.code||'unknown'));
        throw error;
      }
    });
  }
  for(const method of ['readFileSync','writeFile','writeFileSync','appendFile','appendFileSync','rename','renameSync',
    'unlinkSync','unlink','createReadStream','createWriteStream','copyFile','copyFileSync','open','openSync']){
    patch(fs,method,original=>function(file,...args){
      const record=inspect(file,method);
      if(['writeFile','writeFileSync','appendFile','appendFileSync'].includes(method))data(record,args[0]);
      const result=Reflect.apply(original,this,[file,...args]);
      if(record&&method==='createWriteStream'){
        const tail={};
        for(const op of ['write','end'])patch(result,op,fn=>function(chunk,...rest){
          data(record,chunk,tail);
          return Reflect.apply(fn,this,[chunk,...rest]);
        },false);
      }
      return result;
    });
  }
  context.subscriptions.push({dispose(){ for(const reset of restore.reverse())reset(); active=[]; }});
  return request=>{
    if(request.op==='storageBegin'){active=patterns(request.values);return {active:active.length,beforeActivation};}
    if(request.op==='storageFailure'){
      if(!['ENOSPC','EACCES','off'].includes(request.kind))throw Error('Unexpected test fault');
      fault=request.kind==='off'?undefined:request.kind;
      return true;
    }
    if(request.op==='storageAudit')return report;
    throw Error('Unsupported storage probe operation');
  };
};
