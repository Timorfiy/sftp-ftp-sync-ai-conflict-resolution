'use strict';
const {randomUUID}=require('node:crypto');
const {loadLab}=require('./managedSshLab');
const {databaseSecret}=require('../../src/mysql/settings');
const {OperationError}=require('../../src/mcp/operationContext');
const {MysqlAdapter}=require('../../src/mysql/adapter');
const SSHClient=require('../../src/core/remote-client/sshClient').default;

function objectName(label='data') {
  return 'ssa_mysql_'+label+'_'+randomUUID().replace(/-/g,'').slice(0,12);
}

async function setup(kind='full') {
  const lab=loadLab();
  const options=lab.ssh(kind);
  const ssh=new SSHClient(options);
  await ssh.connectTransport(options,lab.auth);
  const adapter=new MysqlAdapter(), tracked=new Set(), registered=new Set(), secrets=new Map();
  const users=new Map(), lifetime=new AbortController(), grant=new AbortController();
  const project={
    service:{}, folder:{bucket:randomUUID()},targetId:randomUUID(),generation:1,sessionId:randomUUID(),
    connectionId:randomUUID(),profile:'DEV',environment:'DEV',label:'Synthetic · DEV',
    sshOptions:options,signal:lifetime.signal,aiSignal:grant.signal,
    guard:()=>()=>{if(lifetime.signal.aborted)throw new OperationError('session_revoked','Closed.','blocked');},
    policy:{timeoutSeconds:40,databases:[]},
    secretStorage:{get:async key=>secrets.get(key)},
    get sshConnected(){return !ssh.isClosed();},get sshClient(){return ssh;},
    openSsh:async()=>ssh,register:(_service,_ai,close)=>{registered.add(close);return ()=>registered.delete(close);},
    track:task=>{tracked.add(task);task.then(()=>tracked.delete(task),()=>tracked.delete(task));return task;},
  };
  const add=(user='tester',policy='fullAccess',patch={})=>{
    const cfg=lab.db(user);
    const db={databaseId:randomUUID(),alias:user,host:cfg.host,port:cfg.port,username:cfg.user,
      schema:cfg.database,tls:true,caPath:lab.file('ssh/ca.pem'),policy,...patch};
    project.policy.databases.push(db);
    secrets.set(databaseSecret(project,db),cfg.password);
    return db;
  };
  function actor(id){
    if(!users.has(id))users.set(id,new AbortController());
    return users.get(id);
  }
  function context(owner='first',hooks={}) {
    const controller=new AbortController();
    const ownerSignal=AbortSignal.any([grant.signal,lifetime.signal,actor(owner).signal]);
    const counts={approved:0,sent:0,confirmed:0,refused:0};
    const job={
      owner,operationId:randomUUID(),controller,signal:controller.signal,ownerSignal,counts,
      check(){
        if(ownerSignal.aborted)throw new OperationError('session_revoked','Revoked.','blocked');
        if(controller.signal.aborted)throw new OperationError('cancelled','Cancelled.','cancelled');
      },
      async approve(title,details){counts.approved++;await hooks.approve?.(title,details);},
      async beforeSend(){counts.sent++;await hooks.beforeSend?.();},
      async confirmed(){counts.confirmed++;await hooks.confirmed?.();},
      async refused(){counts.refused++;await hooks.refused?.();},
      fail(code,message,status,result){throw new OperationError(code,message,status,result);},
    };
    return job;
  }
  const database=add();
  const send=(input,db=database,job=context())=>adapter.execute(project,db,
    {databaseId:db.databaseId,requestId:randomUUID(),...input},job);
  const query=async(sql,values,tx,db=database,job=context())=>(await send({
    sql,...(values?{values}:{}),...(tx?{transactionId:tx}:{}),
  },db,job))[0];
  const transaction=async(action,transactionId,db=database,job=context())=>
    (await send({action,...(transactionId?{transactionId}:{})},db,job))[0];
  const dispose=async()=>{
    adapter.dispose();lifetime.abort();grant.abort();ssh.end();
    await Promise.allSettled([...tracked]);secrets.clear();
  };
  return {lab,adapter,ssh,project,add,actor,context,registered,tracked,secrets,
    database,send,query,transaction,dispose};
}
module.exports={setup,objectName};
