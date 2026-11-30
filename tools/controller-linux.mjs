import {openSshBackend} from '../src/personal-ssh.mjs';

try {
  const [command,site,...extra]=process.argv.slice(2);
  if (process.platform !== 'linux' || command !== 'check-site' || !site || extra.length) {
    throw Error('LINUX_SITE_USAGE');
  }
  const backend=openSshBackend(site);
  const rows=await backend.devices();
  const devices=rows.map(({id,status,ollama,sampledAt,models,privateModels})=>({
    id,status,ollama,sampledAt,installed:models.length,
    eligibleCpu:models.filter(model=>model.eligible).length,
    eligibleGpu:models.filter(model=>model.gpu?.available).length,
    privateModels:privateModels?{freeBytes:privateModels.freeBytes,allocatedBytes:privateModels.allocatedBytes,
      quotaBytes:privateModels.quotaBytes}:null
  }));
  const status=devices.every(row=>row.status==='ONLINE'&&row.ollama==='ONLINE')
    ? 'MONITORING_READY' : 'MONITORING_DEGRADED';
  console.log(JSON.stringify({status,devices,inferenceHold:backend.hold()}));
  if(status==='MONITORING_DEGRADED') process.exitCode=2;
} catch (error) {
  const code=[error.code,error.message].find(value=>/^[A-Z][A-Z0-9_]{2,80}$/.test(value??''));
  console.error(JSON.stringify({status:'REFUSED',code:code??'LINUX_SITE_VALIDATION_FAILED'}));
  process.exitCode=1;
}
