'use strict';
const {request,verifyReader}=require('../../src/mysql/request');
const {validateTransport}=require('../../src/mysql/driver');
const {ResultPages}=require('../../src/mysql/results');
const {Types}=require('mysql2');
const database={databaseId:'fixture',policy:'fullAccess',host:'mysql.test',port:3306,tls:true};
const args={databaseId:database.databaseId};
test('T31 adapter settings cannot select an unverified second leg or another endpoint',()=>{
  expect(()=>validateTransport(database)).not.toThrow();
  for(const entry of [{host:'/tmp/local.sock'},{port:0},{tls:false},{tls:true,host:'192.0.2.1'}]){
    expect(()=>validateTransport({...database,...entry})).toThrow();
  }
  expect(()=>validateTransport({...database,host:'127.0.0.1',tls:false})).not.toThrow();
  expect(()=>request(database,{...args,sql:'SELECT 1',host:'override'})).toThrow();
});

test('T33 direct read grant and server state must both hold for every active read-only step',async()=>{
  const control={check:jest.fn()};
  const inspect=async sql=>{
    if(sql==='SHOW GRANTS')return [['GRANT SELECT ON `demo`.* TO `reader`@`%`']];
    if(sql.includes('CURRENT_ROLE()'))return [['NONE',0]];
    if(sql.includes('transaction_read_only'))return [['1']];
    throw new Error('unexpected query');
  };
  await expect(verifyReader({status:1,inspect},control)).rejects.toMatchObject({code:'read_only_unverified'});
  await expect(verifyReader({status:8193,inspect},control)).resolves.toBeUndefined();
  await expect(verifyReader({status:8193,inspect:async()=>{throw new Error('not visible');}},control))
    .rejects.toMatchObject({code:'read_only_unverified'});
  const readOnly={...database,policy:'readOnly'};
  for(const sql of ['SET ROLE ALL','CALL hidden()','START TRANSACTION READ WRITE','/*!80000 SET SESSION transaction_read_only=0 */']){
    expect(()=>request(readOnly,{...args,sql})).toThrow();
  }
});
test('T34 immutable positional values and T36 transaction labels do not split server SQL',()=>{
  const values=['string',null,false,123];
  const sql="SELECT ?, ?, ?, ?, ';'";
  const parsed=request(database,{...args,sql,values});
  values[0]='different';
  expect(parsed.values[0]).toBe('string');
  expect(parsed.sql).toBe(sql);
  expect(request(database,{...args,sql:'/* first */ COMMIT AND CHAIN'}).intent).toBe('commit');
  expect(request(database,{...args,sql:'ROLLBACK /* keep */ TO x'}).intent).toBe('other');
  expect(()=>request(database,{...args,action:'begin',sql:'SELECT 1'})).toThrow();
  expect(()=>request(database,{...args,sql:'SELECT ?',values:[{}]})).toThrow();
});
test('T54 page count and byte budgets bound retained results independently of result row cardinality',()=>{
  const result=new ResultPages();
  result.fields([{name:'value',columnType:Types.LONG,flags:0}]);
  for(let n=0;n<15000;n++)result.result([n]);
  const pages=result.finish({transactionState:'none'});
  expect(pages).toHaveLength(256);
  expect(pages.every(page=>page.rowCount===50&&page.truncated)).toBe(true);
  expect(Buffer.byteLength(JSON.stringify(pages))).toBeLessThan(2*1024*1024);
  expect(pages[0].rows[0][0]).toBe(0);
  expect(pages.at(-1).rows[49][0]).toBe(12799);
});
