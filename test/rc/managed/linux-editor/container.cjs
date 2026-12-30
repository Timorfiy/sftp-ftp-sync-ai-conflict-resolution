'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');

function docker(args, options={}) {
  const res = spawnSync('docker',['--context','desktop-linux',...args],{
    windowsHide:true,encoding:'utf8',timeout:120000,...options
  });
  if (res.status!==0) throw Error('docker '+args[0]+': '+(res.error?.message||res.stderr||res.status).toString().slice(-460));
  return res.stdout.trim();
}

// Each isolated job starts from an unchanged local image. Only the files explicitly listed enter the container.
function job(kind, inputs, proofDir) {
  assert(['resolve','keyboard','editor'].includes(kind));
  const image = docker(['image','inspect','node:22-bookworm-slim','--format','{{.Id}}']);
  const run = 'sftp-linux-editor-'+kind+'-'+randomUUID().slice(0,8);
  const labelKey='local.sftp-sync.linux-editor',label=labelKey+'='+run;
  const output=path.join(proofDir,run);
  fs.mkdirSync(output,{recursive:true});
  const args=['create','--pull=never','--name',run,'--label',label,'--init','--hostname','isolated-desktop',
    '--user','1000:1000','--cap-drop=ALL','--security-opt=no-new-privileges:true','--network','none',
    '--workdir','/home/node','--cpus=2.5','--pids-limit=280','--memory=3000m','--memory-swap=3000m',
    '--shm-size=384m','-e','HOME=/home/node','-e','USER=node','-e','LANG=C.UTF-8','-e','TZ=UTC',
    image,'node','/tmp/'+kind+'.cjs'];
  const id=docker(args);
  assert(/^[a-f0-9]{64}$/.test(id));
  function inspect() {
    const data=JSON.parse(docker(['inspect','--type=container',id]))[0];
    assert(data.Id===id&&data.Config.Labels[labelKey]===run&&data.Name==='/'+run);
    return data;
  }
  const proof={run,image,started:new Date().toISOString()};
  try {
    const data=inspect();
    assert(data.Config.User==='1000:1000'&&data.HostConfig.NetworkMode==='none');
    assert(!data.Mounts.length&&!Object.keys(data.HostConfig.PortBindings||{}).length);
    assert(!data.HostConfig.Privileged&&data.HostConfig.CapDrop.includes('ALL'));
    Object.assign(proof,{user:data.Config.User,network:data.HostConfig.NetworkMode,
      mounts:0,portBindings:0,security:data.HostConfig.SecurityOpt,drop:data.HostConfig.CapDrop});
    for (const [file,dest] of inputs) {
      if (dest==='/usr/bin/xkbcomp') {
        // Xvfb calls this absolute path. Install only that Debian executable in the
        // stopped container's writable layer, with ordinary non-setuid permissions.
        assert.equal(kind,'editor');
        docker(['cp','-',id+':/usr/bin'],{input:fs.readFileSync(file)});
      } else {
        assert(dest.startsWith('/tmp/'));
        docker(['cp',file,id+':'+dest]);
      }
    }
    docker(['cp',path.join(__dirname,kind+'.cjs'),id+':/tmp/'+kind+'.cjs']);
    console.log('Starting isolated '+kind+' job '+run);
    docker(['start',id]);
    const status=Number(docker(['wait',id],{timeout:360000}));
    proof.exit=status;
    proof.oom=inspect().State.OOMKilled;
    if(status!==0) {
      // The job emits only sanitized diagnostics. Never forward a raw editor log.
      proof.failure=docker(['logs','--tail','6',id]).slice(0,520);
    }
    docker(['cp',id+':/home/node/proof/.',output]);
    if(status!==0&&!(kind==='editor'&&status===2))throw Error(kind+' failed: '+proof.failure);
    return output;
  } finally {
    inspect();
    docker(['rm','--force',id]);
    proof.closed=docker(['ps','-a','--quiet','--filter','label='+label])==='';
    proof.ended=new Date().toISOString();
    fs.writeFileSync(path.join(output,'container.json'),JSON.stringify(proof,null,2)+'\n');
    console.log('Evidence '+output+', container removed: '+proof.closed);
    assert(proof.closed);
  }
}
module.exports={job};
