import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {test} from 'node:test';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';

test('設備派送權在排他鎖內轉移，並以相同檔案維護 OpenSSH 撤銷清單',
  {skip:process.platform!=='linux'},async t=>{
    const fixture=await createWorkspaceFixture('jcm-dispatch-fence-',[]);
    t.after(()=>fixture.clean());
    const source=fileURLToPath(new URL('./device-dispatch-fence.py',import.meta.url));
    const result=spawnSync('python3',['-I','-B',source,fixture.root],{encoding:'utf8',timeout:15_000});
    assert.equal(result.status,0,result.stderr||result.error?.message);
  }
);
