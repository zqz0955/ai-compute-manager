import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

export async function checkOpenAiClient(options){
  const script=fileURLToPath(new URL('../../test/openai-client-check.py',import.meta.url));
  const child=spawn(process.env.ACM_TEST_PYTHON??'python',['-I','-B',script],{
    windowsHide:true,stdio:['pipe','pipe','pipe'],signal:AbortSignal.timeout(20000)
  });
  const out=[],err=[];
  child.stdout.on('data',part=>out.push(part));
  child.stderr.on('data',part=>err.push(part));
  const done=new Promise((resolve,reject)=>{child.once('error',reject);child.once('close',resolve);});
  child.stdin.end(JSON.stringify(options));
  assert.equal(await done,0,Buffer.concat(err).toString());
  return JSON.parse(Buffer.concat(out).toString());
}
