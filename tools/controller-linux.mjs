import {openSshBackend} from '../src/personal-ssh.mjs';

try {
  const [command,site,...extra]=process.argv.slice(2);
  if (!['check-site','validate-site'].includes(command) || !site || extra.length) {
    throw Error('EXPECTED_CHECK_SITE_AND_PATH');
  }
  const backend=openSshBackend(site);
  const offline=command==='validate-site';
  const rows=offline?[]:await backend.devices();
  const devices=rows.map(({id,status,ollama,sampledAt,models,privateModels,dispatchAuthority})=>({
    id,status,ollama,sampledAt,dispatchAuthority,installed:models.length,
    eligibleCpu:models.filter(model=>model.eligible).length,
    eligibleGpu:models.filter(model=>model.gpu?.available).length,
    privateModels:privateModels?{freeBytes:privateModels.freeBytes,allocatedBytes:privateModels.allocatedBytes,
      quotaBytes:privateModels.quotaBytes}:null
  }));
  const status=offline?'SITE_VALID_OFFLINE':devices.length&&devices.every(row=>row.status==='ONLINE'&&row.ollama==='ONLINE')
    ? 'MONITORING_READY' : 'MONITORING_DEGRADED';
  console.log(JSON.stringify({status,devices,inferenceHold:backend.hold()}));
  if(status==='MONITORING_DEGRADED') process.exitCode=2;
} catch (error) {
  const code=[error.code,error.message].find(value=>/^[A-Z][A-Z0-9_]{2,80}$/.test(value??''));
  console.error(JSON.stringify({status:'REFUSED',code:code??'LINUX_SITE_VALIDATION_FAILED'}));
  process.exitCode=1;
}
