import {createRequire} from 'node:module';
import {dirname,resolve} from 'node:path';

// 只在選用瀏覽器測試時載入既有 Playwright。由啟動它的程序管理一次性設定檔。
export async function launchChrome(fixture){
  const names=['TEMP','TMP','TMPDIR'];
  const original=names.map(name=>process.env[name]);
  try{
    for(const name of names) process.env[name]=fixture.root;
    const require=createRequire(import.meta.url);
    const {chromium}=require(require.resolve('playwright',{paths:[resolve(dirname(process.execPath),'../node_modules')]}));
    return await chromium.launch({channel:'chrome',headless:true,
      args:['--disable-background-networking','--disable-component-update','--no-first-run']});
  }finally{
    for(const [index,name] of names.entries()){
      if(original[index]===undefined) delete process.env[name];
      else process.env[name]=original[index];
    }
  }
}
