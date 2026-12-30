'use strict';
// A real terminal channel per managed PTY, a real user tunnel and a read-only
// TLS client on the same SSH transport. Installed DBeaver runs separately.
const net=require('node:net');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const mysql=require('mysql2/promise');
const {run,until}=require('./generationMatrix.fixture');
const {openTerminal}=require('../../src/ssh/terminal');
const {Tunnels}=require('../../src/ssh/tunnels');
const {uploadFile}=require('../../src/fileHandlers/transfer');
const suite=process.env.SFTP_SYNC_TEST_LAB?describe:describe.skip;
jest.setTimeout(30000);

async function terminal(p) {
  const term=await openTerminal(p.sshClient,p.label,undefined,()=>p.terminals.delete(term));
  p.terminals.set(term,undefined);
  return term;
}
async function alive(term) {
  const text=[];
  // A marker split between shell literals prevents typed echo from counting
  // as proof that the PTY processed this particular line.
  const key=randomUUID();
  const listener=term.pty.onDidWrite(chunk=>text.push(chunk));
  try {
    term.pty.handleInput("printf '%s%s\\n' 'ok-' '"+key+"'\r");
    await until(()=>text.join('').includes('ok-'+key),'live user terminal');
  } finally {listener.dispose();}
}
async function query(conn) {
  const [rows]=await conn.query('SELECT CONNECTION_ID() AS peer, 6 * 7 AS value');
  expect(rows[0].value).toBe(42);
  return rows[0].peer;
}

suite('T47 shared file access and independent personal resources',()=>{
  test('T06 an unavailable SFTP channel never switches the file service to FTP',()=>run(async f=>{
    const ftp=jest.spyOn(require('../../src/core/remote-client/ftpClient').default.prototype,'_doConnect');
    try{
      const {p,service}=await f.add('Shell','DEV',{endpoint:'noSftp'});
      const established=p.sshClient;
      await expect(p.run(p.config,'list','.',()=>service.getRemoteFileSystem(p.config))).rejects.toMatchObject({
        code:'ssh_channel_unavailable'
      });
      expect(ftp).not.toHaveBeenCalled();
      expect(p.sshClient).toBe(established);
      const term=await terminal(p);
      await alive(term);
      expect(ftp).not.toHaveBeenCalled();
    }finally{ftp.mockRestore();}
  }));

  test.each(['revoke first','close first'])('G1 %s with two clients, two shells, one tunnel and a live neighbour',sequence=>run(async f=>{
    const project=await f.add('Primary'),neighbour=await f.add('Neighbour','SECOND');
    const p=project.p,ssh=p.sshClient;
    const one=await f.client(),two=await f.client();
    const registry=new Tunnels();
    const first=await terminal(p),second=await terminal(p);
    const db=f.lab.db('reader');
    const tunnel=await registry.start(p,{id:randomUUID(),name:'Personal',host:db.host,port:db.port,
      bind:'127.0.0.1',localPort:0});
    const stream=net.createConnection({host:tunnel.bind,port:tunnel.localPort});
    stream.on('error',()=>{});
    let conn;
    try {
      await once(stream,'connect');
      conn=await mysql.createConnection({...db,connectTimeout:4000,stream});
      conn.on('error',()=>{});
      const peer=await query(conn);
      await alive(first);
      await alive(second);
      await f.change(p,'stay','PROD',()=>({tunnels:registry.list(p).length,transactions:0}));
      expect(f.ui.dialog.rows[2].detail).toContain('2 terminals, 1 tunnel and 0 transaction sessions');
      expect(registry.list(p)[0].clients).toBe(1);
      expect(p.terminals.size).toBe(2);

      if(sequence==='close first') {
        first.dispose();
        await until(()=>p.terminals.size===1,'first shell closed');
        await project.text('after-shell.txt','from first client');
        expect((await one.upload(project.initial,['after-shell.txt'])).uploaded).toBe(1);
        expect(await query(conn)).toBe(peer);
        await registry.stop(p,tunnel.id);
        await until(()=>stream.destroyed,'disconnected tunnel');
        await project.text('after-tunnel.txt','from second client');
        expect((await two.upload(project.initial,['after-tunnel.txt'])).uploaded).toBe(1);
        await alive(second);
      }
      const paths=['agent-one.txt','agent-two.txt'];
      for (const name of paths)await project.text(name,name);
      const blocks=paths.map(name=>f.hold(p,entry=>entry.action==='upload_files' &&
        entry.items.some(item=>item.path===project.site+'/'+name && item.state==='not_sent')));
      const replies=[one,two].map((client,i)=>client.upload(project.initial,[paths[i]]));
      await Promise.all(blocks.map(block=>block.waiting));
      const before=project.writes.length;
      await p.revoke();
      for (const block of blocks)block.release();
      for (const reply of await Promise.all(replies))expect(reply.error.code).toBe('session_revoked');
      await until(()=>p.pendingCount===0,'released agent uploads');
      expect(p.journal.entries().filter(row=>row.action==='upload_files' && row.status==='cancelled')).toHaveLength(2);
      for(const client of [one,two]) {
        expect((await client.upload(project.initial,[paths[0]])).error.code).toBe('session_revoked');
      }
      expect(project.writes.length).toBe(before);
      const current=await f.names();
      expect(paths.every(file=>!current.includes(file))).toBe(true);
      expect(p.filesConnected).toBe(true);
      if(sequence==='revoke first') {
        expect(registry.list(p)[0].clients).toBe(1);
        expect(await query(conn)).toBe(peer);
        await alive(first);
        await alive(second);
      }
      const manual=await project.text('manual.txt','owner');
      await uploadFile(manual);
      expect((await f.data('manual.txt')).toString()).toBe('owner');
      await p.disconnect();
      await until(()=>stream.destroyed && ssh.channels.size===0 && p.terminals.size===0,'owned resources closed');
      expect(registry.list(p)).toEqual([]);
      expect(ssh.isClosed()).toBe(true);
      expect(p.filesConnected).toBe(false);
      expect(neighbour.p.filesConnected).toBe(true);
      await neighbour.text('unrelated.txt','still authorized');
      expect((await two.upload(neighbour.initial,['unrelated.txt'])).uploaded).toBe(1);
      expect((await f.data('unrelated.txt','SECOND')).toString()).toBe('still authorized');
    } finally {conn?.destroy();stream.destroy();registry.dispose();}
  }));

  test('T41 G2 Finish and Switch closes an idle personal terminal without awaiting input',()=>run(async f=>{
    const a=await f.add('Primary');
    const conn=a.p.sshClient;
    await terminal(a.p);
    expect(a.p.terminals.size).toBe(1);
    await f.change(a.p,'finish');
    expect(f.ui.dialog.rows[2].detail).toContain('1 terminal, 0 tunnels and 0 transaction sessions');
    expect(a.p.profile).toBe('PROD');
    expect(conn.isClosed()).toBe(true);
    expect(a.p.terminals.size).toBe(0);
    expect(a.p.filesConnected).toBe(false);
  }));
});
