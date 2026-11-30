import {installLibraryModel,recoverModelLibrary} from '../src/model-library.mjs';

const [command,...args]=process.argv.slice(2);
try{
  let result;
  if(command==='install'&&args.length===3) result=installLibraryModel(...args);
  else if(command==='recover'&&args.length===2) result=recoverModelLibrary(...args);
  else throw Error('USAGE');
  console.log(JSON.stringify(result));
}catch(error){
  const code=[error.code,error.message].find(value=>/^[A-Z][A-Z0-9_]{2,80}$/.test(value??''))??'MODEL_LIBRARY_UNAVAILABLE';
  console.error(JSON.stringify({status:'REFUSED',code,...(code==='USAGE'?{usage:[
    'install <library-dir> <sha256> <new-ollama-store>', 'recover <library-dir> <new-evidence-dir>'
  ]}:{})}));
  process.exitCode=1;
}
