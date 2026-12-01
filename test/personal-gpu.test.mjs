import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {generationFrames} from '../src/personal-ollama-stream.mjs';
import {residentGpuPool} from '../src/resident-gpu-pool.mjs';
import {gpuAvailability} from '../src/personal-limits.mjs';
import {placePersonal} from '../src/personal-placement.mjs';
import {digest} from '../tools/files.mjs';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';

test('resident GPU placement requires a local read-only idle counter and room for pool growth',()=>{
  const id='pool-test-host\n',machine=digest(id);
  const attribute='/nvmap/pagepool/page_pool_available_pages',mirror='/run/acm-nvmap-idle-pages';
  const mount='31 25 0:7 '+attribute+' '+mirror+' ro,nosuid - debugfs debugfs rw';
  const files={'/etc/machine-id':id,'/proc/self/mountinfo':mount,'/sys/module/nvmap/parameters/enable_page_pools':'Y',
    '/sys/module/nvmap/parameters/pool_size':'500991',[mirror]:'291104'};
  const probe=(patch={},identity=machine)=>residentGpuPool(identity,{read:path=>({...files,...patch})[path],pageSize:()=>4096});
  assert.deepEqual(probe(),{growthKiB:839548,reason:null});
  assert.equal(probe({[mirror]:'271615'}).reason,null);
  const cold=probe({[mirror]:'271614'});
  assert.equal(cold.reason,'GPU_POOL_COLD');
  const row={name:'model',eligible:true,maxContext:8192,maxOutput:512};
  const request={device:'nx',model:row.name,processor:'auto',inputTokens:80,active:[],limit:1,history:[],
    devices:[{id:'nx',status:'ONLINE',models:[row]}]};
  for(const pool of [cold,probe({'/proc/self/mountinfo':''})]){
    row.gpu=gpuAvailability(row,{availableKiB:12*1024**2},true,pool);
    assert.equal(placePersonal(request).processor,'cpu');
    assert.throws(()=>placePersonal({...request,processor:'gpu'}),{code:pool.reason});
    for(const [status,reason] of [['OFFLINE','CAPACITY_UNKNOWN'],['ONLINE','CAPACITY_UNAVAILABLE']]){
      const cpu={id:'nano-a',status,models:[{name:row.name,eligible:false,reason}]};
      for(const devices of [[...request.devices,cpu],[cpu,...request.devices]]){
        assert.throws(()=>placePersonal({...request,device:'auto',processor:'gpu',devices}),{code:pool.reason});
        assert.throws(()=>placePersonal({...request,device:'nano-a',processor:'gpu',devices}),{code:reason});
        assert.equal(placePersonal({...request,device:'auto',devices}).processor,'cpu');
      }
    }
  }
  for(const invalid of [mount.replace(' ro,',' rw,'),mount.replace(attribute,'/other'),mount+'\n'+mount,
    mount.replace(' - debugfs ',' - tmpfs ')]){
    assert.equal(probe({'/proc/self/mountinfo':invalid}).reason,'GPU_POOL_UNKNOWN');
  }
  for(const idle of ['500992','-1','',undefined]) assert.equal(probe({[mirror]:idle}).reason,'GPU_POOL_UNKNOWN');
  assert.equal(probe({},digest('remote-host')).reason,'GPU_POOL_UNKNOWN');
  const rootFiles={...files,'/proc/self/mountinfo':'24 3 0:7 / /sys/kernel/debug rw - debugfs debugfs rw',
    ['/sys/kernel/debug'+attribute]:'291104'};
  assert.deepEqual(residentGpuPool(machine,{maintenance:true,read:key=>rootFiles[key],pageSize:()=>4096}),probe());
});

test('a GPU result requires offload and cleanup evidence for this request',()=>{
  const receipt={engineGroupExited:true,emptyBeforeStop:true,context:4096,
    offloadedLayers:25,totalLayers:25,maxSizeVram:1626865662,samples:87};
  function result(stats,context){
    const frames=generationFrames('fixture',{onChunk(){}});
    frames.accept({model:'fixture',done:true,acm_gpu:stats});
    return frames.result(context);
  }
  assert.deepEqual(result(receipt,4096).acm_gpu,receipt);
  assert.equal(result(undefined,undefined).done,true);
  const invalid=[{engineGroupExited:true},undefined,{...receipt,engineGroupExited:'true'},
    {...receipt,emptyBeforeStop:false},{...receipt,offloadedLayers:0},{...receipt,offloadedLayers:26},
    {...receipt,totalLayers:null},{...receipt,maxSizeVram:'1000'},{...receipt,maxSizeVram:0},
    {...receipt,samples:0},{...receipt,context:2048}];
  for(const stats of invalid){
    assert.throws(()=>result(stats,4096),{code:'UPSTREAM_RESOURCE_UNKNOWN'});
  }
});

test('NX trial probes the driver without a model and separates refusal from uncertain exit',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},()=>{
    const python=process.env.ACM_TEST_PYTHON??'python3';
    const worker=fileURLToPath(new URL('../src/personal-gpu.py',import.meta.url));
    const check=String.raw`import contextlib, ctypes, io, json, subprocess, sys
from pathlib import Path
from unittest.mock import Mock, patch
ns={"__name__":"fixture"}
exec(Path(sys.argv[1]).read_text(encoding="utf-8"),ns)
for init, count_status, count, expected in [(999,0,1,48),(0,100,0,48),(0,0,0,48),(0,0,1,0),(None,0,0,48)]:
    lib=Mock()
    lib.cuInit.return_value=init
    def enumerate_devices(pointer):
        ctypes.cast(pointer,ctypes.POINTER(ctypes.c_int))[0]=count
        return count_status
    lib.cuDeviceGetCount.side_effect=enumerate_devices
    output=io.StringIO()
    with patch("ctypes.CDLL",return_value=lib,side_effect=OSError("private detail") if init is None else None),contextlib.redirect_stdout(output):
        try: exec(ns["CUDA_DRIVER_QUERY"],{"__name__":"__main__"})
        except SystemExit as end: assert end.code==expected
        else: raise AssertionError("missing probe exit")
    record=json.loads(output.getvalue().removeprefix("ACM_CUDA_DRIVER="))
    phase="load" if init is None else "init" if init else "enumerate"
    status=init if phase!="enumerate" else count_status
    assert record=={"stage":phase,"status":status,"count":count if phase=="enumerate" and status==0 else None}
    if phase!="enumerate": lib.cuDeviceGetCount.assert_not_called()
for status in (0,48,-9,1):
    with patch("subprocess.run",return_value=Mock(returncode=status)) as run:
        assert ns["probe_cuda_driver"](Path("/private"))==(status if status in (0,48) else 46)
        args,kwargs=run.call_args
        assert args[0][-1]==ns["CUDA_DRIVER_QUERY"] and kwargs["stdin"]==subprocess.DEVNULL
        assert set(kwargs["env"])=={"HOME","PATH"} and kwargs["timeout"]<=15
with patch("subprocess.run",side_effect=subprocess.TimeoutExpired("probe",12)):
    assert ns["probe_cuda_driver"](Path("/private"))==46
# 走實際 trial 入口：辨識失敗不開 socket，資源不明必須保留 HOLD。
request={"model":ns["MODEL"],"keep_alive":0,"stream":True,"options":{"num_ctx":4096,"num_predict":24}}
ns["sha"]=lambda path: ns["ENGINE_SHA"] if path==ns["ENGINE"] else ns["CUDA_SHA"]
ns["assets"]=Mock(return_value=Path("/unused"))
ns["temperature"]=lambda:45000
baseline=10*1024**2
for status,after,expected in [(48,baseline,48),(46,baseline,46),(48,baseline-2*1024**2,46),(0,baseline-2*1024**2,46)]:
    ns["probe_cuda_driver"]=Mock(return_value=status)
    ns["mem"]=Mock(side_effect=[(baseline,0),(after,0)])
    with patch.object(sys,"argv",["worker","trial","resident"]),patch.object(sys,"stdin",Mock(buffer=io.BytesIO(json.dumps(request).encode()))),patch("socket.socket") as listener:
        assert ns["main"]()==expected
        listener.assert_not_called()
`;
    execFileSync(python,['-I','-B','-c',check,worker],{encoding:'utf8',timeout:10000});
  });

test('late reclamation uses the original memory floor and never signals an exited engine',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},()=>{
    const files=['ollama-process.py','personal-gpu.py'].map(name=>fileURLToPath(new URL('../src/'+name,import.meta.url)));
    const check=String.raw`import sys
from pathlib import Path
from unittest.mock import Mock, patch
ns={"__name__":"fixture"}
for source in sys.argv[1:]:
    exec(Path(source).read_text(encoding="utf-8"),ns)
with patch("time.sleep") as sleep, patch("os.killpg",create=True) as signal_group:
    proc=Mock(pid=1234)
    proc.poll.return_value=0
    ns["group_gone"]=Mock(side_effect=[False,False,True])
    assert ns["stop_engine"](proc) and sleep.call_count==2
    ns["group_gone"]=Mock(return_value=False)
    sleep.reset_mock()
    assert not ns["stop_engine"](proc) and 0<sleep.call_count<=30
    signal_group.assert_not_called()
    sleep.reset_mock()
    ns["mem"]=Mock(side_effect=[(90,0),(99,0),(100,0)])
    assert ns["released_memory"](100)==100 and sleep.call_count==2
    sleep.reset_mock()
    ns["mem"]=Mock(return_value=(99,0))
    assert ns["released_memory"](100)<100 and 0<sleep.call_count<=32
`;
    execFileSync(process.env.ACM_TEST_PYTHON??'python3',['-I','-B','-c',check,...files],{timeout:10000});
  });

const fixture=String.raw`import json
import os
import stat
import sys
from pathlib import Path
from unittest.mock import Mock, patch

namespace = {"__name__": "gpu_fixture"}
source = Path(sys.argv[1]).read_text(encoding="utf-8")
exec(compile(source, "personal-gpu.py", "exec"), namespace)
namespace["sha"] = lambda _path: "m" * 64
receipt = {
    "version": 3, "machineSha256": "m" * 64, "model": namespace["MODEL"],
    "devices": ["/dev/nvmap", "/dev/nvgpu/igpu0/ctrl", "/dev/nvgpu/igpu0/as",
                "/dev/nvgpu/igpu0/channel", "/dev/nvgpu/igpu0/tsg", "/dev/dri/renderD128"],
    "assetSha256": namespace["MANIFEST_SHA"], "engineSha256": namespace["ENGINE_SHA"],
    "cudaSha256": namespace["CUDA_SHA"],
}
proof = Mock()
proof.read_bytes.return_value = json.dumps(receipt).encode()
info = proof.lstat.return_value
info.st_uid, info.st_nlink, info.st_mode, info.st_size = 0, 1, stat.S_IFREG | 0o644, 500
namespace["RESIDENT_PROOF"] = proof
check = namespace["qualified_resident"]
render_check = namespace["resident_render_matches"]
render = Path("/dev/dri/renderD128")
char_device = Path("/sys/dev/char/226:128")
expected = Path("/sys/devices/platform/bus@0/13e00000.host1x/drm/drm/renderD128")
device_info = Mock(st_mode=stat.S_IFCHR | 0o660, st_uid=0, st_rdev=123)
device_major = patch.object(os,"major",return_value=226,create=True)
device_minor = patch.object(os,"minor",return_value=128,create=True)
device_major.start();device_minor.start()
with patch.object(Path,"lstat",return_value=device_info), patch.object(Path,"resolve",autospec=True,
        side_effect=lambda p,strict: render if p==render else expected if p==char_device else None):
    assert render_check()
with patch.object(Path,"lstat",return_value=device_info), patch.object(Path,"resolve",autospec=True,
        side_effect=lambda p,strict: render if p==render else Path("/sys/devices/platform/13800000.display/drm/renderD128")):
    assert not render_check()
device_major.stop();device_minor.stop()
namespace["resident_render_matches"] = lambda: False
with patch("os.access", return_value=True):
    assert not check()
namespace["resident_render_matches"] = lambda: True
with patch("os.access", return_value=True):
    assert check()
with patch("os.access", side_effect=lambda path, _mode: path != "/dev/nvgpu/igpu0/ctrl"):
    assert not check()
with patch("os.access", return_value=True):
    info.st_mode = stat.S_IFREG | 0o666
    assert not check()
    info.st_mode = stat.S_IFREG | 0o644
    for key in ("machineSha256", "assetSha256", "engineSha256", "cudaSha256"):
        proof.read_bytes.return_value = json.dumps({**receipt, key: "x" * 64}).encode()
        assert not check()
    proof.read_bytes.return_value = json.dumps({**receipt, "version": 1}).encode()
    assert not check()
    proof.read_bytes.return_value = json.dumps({**receipt, "version": 2, "devices": receipt["devices"][:-1]}).encode()
    assert not check()
    proof.read_bytes.return_value = json.dumps({**receipt, "devices": ["/dev/nvhost-ctrl-gpu"]}).encode()
    assert not check()
    proof.read_bytes.return_value = json.dumps(receipt).encode()
    info.st_mode = stat.S_IFLNK | 0o644
    assert not check()
print("NX_GPU_PROOF_BOUND")`;

test('GPU qualification passes only JSON to its worker and stops on worker failure',
  {skip:process.platform!=='linux'},async t=>{
    const area=await createWorkspaceFixture('jcm-gpu-trial-input-',['trial-stream.txt']);
    t.after(()=>area.clean());
    const source=await readFile(new URL('../tools/linux/qualify-nx-gpu.sh',import.meta.url),'utf8');
    const lines=source.split(/\r?\n/u);
    const worker=lines.findIndex(line=>line.includes('trial resident) >'));
    const parser=lines.findIndex((line,index)=>index>worker&&line.startsWith('python3 -I -B -c'));
    assert(worker>=0&&parser>worker);
    const script=String.raw`
set -eu
evidence=$1
worker=fixture
script=worker-source
worker_exit=$2
fail() { printf '%s\n' "$1" >&2; exit 1; }
runuser() {
  python3 -I -B -c 'import json,sys; assert json.load(sys.stdin)["model"] == "qwen3.5:2b-q4_K_M"' || return 49
  return "$worker_exit"
}
`;
    for(const [workerExit,expected] of [['0',0],['49',1]]){
      const command=script + lines.slice(worker,parser).join('\n') + '\nprintf "PARSER_REACHED\\n"\n';
      const result=spawnSync('/bin/sh',['-c',command,'fixture',area.root,workerExit],{encoding:'utf8',timeout:10000});
      assert.equal(result.status,expected,result.stderr);
      assert.equal(result.stdout.trim(),expected?'':'PARSER_REACHED');
      assert.equal(result.stderr.trim(),expected?'ACM_GPU_WORKER_EXIT=49\nGPU_TRIAL_WORKER_FAILED':'');
    }
  });

test('install requires an answer, a terminal frame and measured GPU reclamation',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},async ()=>{
    const source=await readFile(new URL('../tools/linux/qualify-nx-gpu.sh',import.meta.url),'utf8');
    const parse=source.match(/python3 -I -B -c '\r?\n(import json,sys[\s\S]*?)\r?\n' < "\$evidence\/trial-stream\.txt"/u);
    assert.ok(parse);
    const model='qwen3.5:2b-q4_K_M';
    const part={model,done:false,message:{content:'Verified'}};
    const gpu={engineGroupExited:true,emptyBeforeStop:true,offloadedLayers:25,totalLayers:25,maxSizeVram:1600000000,
      samples:50,context:4096,minAvailableKiB:9000000,availableBeforeKiB:11000000,availableAfterKiB:10800000};
    const done={model,done:true,eval_count:6,acm_gpu:gpu};
    for(const [frames,expected] of [
      [[part,done],0], [[part],1], [[done],1], [[part,{...done,acm_gpu:{...gpu,maxSizeVram:0}}],1],
      [[part,{...done,acm_gpu:{...gpu,engineGroupExited:'true'}}],1],
      [[part,{...done,acm_gpu:{...gpu,availableAfterKiB:9951423}}],1],
      [[part,{...done,acm_gpu:{...gpu,offloadedLayers:26}}],1]
    ]){
      const input='HTTP/1.1 200 OK\n\n'+frames.map(frame=>JSON.stringify(frame)).join('\n')+'\n';
      const got=spawnSync(process.env.ACM_TEST_PYTHON??'python3',['-I','-B','-c',parse[1]],{input,encoding:'utf8',timeout:10000});
      assert.equal(got.status,expected,got.stderr);
    }
  });

test('resident GPU requires qualified identity, immutable proof and current device permissions',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},()=>{
  const python=process.env.ACM_TEST_PYTHON??'python3';
  const worker=fileURLToPath(new URL('../src/personal-gpu.py',import.meta.url));
  const output=execFileSync(python,['-I','-B','-c',fixture,worker],{encoding:'utf8',timeout:10000});
  assert.equal(output.trim(),'NX_GPU_PROOF_BOUND');
});

test('GPU restore rejects older or mismatched device lists before withdrawing ACLs',
  {skip:process.platform!=='linux'},async t=>{
    const area=await createWorkspaceFixture('jcm-gpu-restore-layout-',['proof.json']);
    t.after(()=>area.clean());
    const proof=await area.createFile('proof.json');
    const source=await readFile(new URL('../tools/linux/qualify-nx-gpu.sh',import.meta.url),'utf8');
    const start=source.indexOf('if [ "$action" = restore ]; then');
    const end=source.indexOf('\nfi\n',start);
    assert(start>=0&&end>start);
    const script=String.raw`
set -eu
action=restore
evidence=$1
runtime=$2
proof=unused rules=unused worker=unused
set -- /dev/test-gpu-a /dev/test-gpu-b
fail() { echo "$1" >&2; exit 1; }
policy_matches() { test -f "$1"; }
withdraw_nx_gpu() { :; }
`+source.slice(start,end+4);
    for(const [record,status] of [
      [{version:1},1],
      [{version:2,devices:['/dev/test-gpu-a']},1],
      [{version:2,devices:['/dev/test-gpu-a','/dev/test-gpu-b']},1],
      [{version:3,devices:['/dev/test-gpu-a']},1],
      [{version:3,devices:['/dev/test-gpu-a','/dev/test-gpu-b']},0]
    ]){
      await writeFile(proof,JSON.stringify(record));
      const result=spawnSync('/bin/sh',['-c',script,'fixture',area.root,process.execPath],{encoding:'utf8',timeout:10000});
      assert.equal(result.status,status,result.stderr);
      assert.equal(result.stdout.trim(),status?'':'ACM_NX_PERSONAL_GPU_DISABLED');
      assert.equal(result.stderr.trim(),status?'GPU_RESTORE_LAYOUT_MISMATCH':'');
    }
  });

test('GPU entitlement revocation resumes after rules retire and one ACL removal fails',
  {skip:process.platform!=='linux'},async t=>{
    const fixture=await createWorkspaceFixture('jcm-gpu-policy-',
      ['proof.json','udev.rules','prepared',join('live','proof'),join('live','rules'),'retired-proof.json','retired-udev.rules','restored',
        'acl-a','acl-b','stop-reload','stop-second']);
    t.after(()=>fixture.clean());
    const live=join(fixture.root,'live');
    await mkdir(live,{mode:0o700});
    await fixture.recordDirectory(live);
    const helper=fileURLToPath(new URL('../tools/linux/personal-gpu-policy.sh',import.meta.url));
    const script=String.raw`
set -eu
. "$1"
area=$2
stat() {
  case "$2" in '%u:%a') echo 0:700;; '%u:%h') echo 0:1;; *) return 2;; esac
}
udevadm() { test ! -e "$area/stop-reload"; }
mv() {
  last=''
  for arg do previous=$last; last=$arg; done
  test "$(dirname -- "$previous")" = "$(dirname -- "$last")" || return 1
  command mv "$@"
}
getfacl() {
  cat "$area/acl-$3" 2>/dev/null || :
  echo 'user:unrelated:r--'
}
setfacl() {
  test "$3" = 'u:acm-executor'
  if [ "$5" = b ] && [ -e "$area/stop-second" ]; then return 1; fi
  rm -- "$area/acl-$5"
}
printf 'proof\n' > "$area/proof.json"
printf 'rules\n' > "$area/udev.rules"
printf 'user:acm-executor:rw-\n' > "$area/acl-a"
printf 'user:acm-executor:rw-\n' > "$area/acl-b"
touch "$area/prepared" "$area/stop-reload" "$area/stop-second"
publish_nx_gpu_policy "$area/proof.json" "$area/live/proof"
publish_nx_gpu_policy "$area/udev.rules" "$area/live/rules"
withdraw() { withdraw_nx_gpu "$area" "$area/live/proof" "$area/live/rules" acm-executor a b; }
if withdraw; then exit 1; fi
test ! -e "$area/live/proof" && test ! -e "$area/live/rules"
test ! -e "$area/restored" && test -e "$area/acl-a" && test -e "$area/acl-b"
rm -- "$area/stop-reload"
if withdraw; then exit 1; fi
test ! -e "$area/restored" && test ! -e "$area/acl-a" && test -e "$area/acl-b"
rm -- "$area/stop-second"
withdraw
test -e "$area/restored" && test ! -e "$area/acl-b"
withdraw
cp -- "$area/proof.json" "$area/live/proof"
if withdraw; then exit 1; fi
test -e "$area/live/proof"
`;
    execFileSync('/bin/sh',['-c',script,'gpu-fixture',helper,fixture.root],{encoding:'utf8',timeout:10000});
  });

test('resident GPU import rejects incomplete or altered model transfers before publication',
  {skip:process.platform!=='linux'},async t=>{
    const fixture=await createWorkspaceFixture('jcm-gpu-assets-',[]);
    t.after(()=>fixture.clean());
    const worker=fileURLToPath(new URL('../src/personal-gpu.py',import.meta.url));
    const python=String.raw`
import hashlib, io, json, os, sys, tempfile
from pathlib import Path
os.umask(0o077)
ns={"__name__":"fixture"}
exec(Path(sys.argv[1]).read_text(),ns)
parts=[bytes([i])*(i+1) for i in range(7)]
entries=[{"size":len(part),"digest":"sha256:"+hashlib.sha256(part).hexdigest()} for part in parts]
raw=json.dumps({"config":entries[0],"layers":entries[1:]}).encode()
ns["MANIFEST_SHA"]=hashlib.sha256(raw).hexdigest()
with tempfile.TemporaryDirectory(dir=sys.argv[2]) as directory:
    root=Path(directory)/"source"
    ns["ORIGINAL"]=root
    manifest=root/ns["MANIFEST"]
    manifest.parent.mkdir(parents=True)
    manifest.write_bytes(raw)
    blobs=root/"blobs"
    blobs.mkdir()
    for part,entry in zip(parts,entries):
        (blobs/entry["digest"].replace(":","-",1)).write_bytes(part)
    payload=io.BytesIO()
    ns["export_assets"](payload)
    clean=payload.getvalue()
    prefix=len(str(len(raw)))+1+len(raw)
    for invalid in [clean[:-1],clean+b"x",clean[:prefix]+b"x"+clean[prefix+1:]]:
        target=Path(directory)/"gpu"
        try:
            ns["assets"](target,True,io.BytesIO(invalid))
        except ValueError:
            pass
        else:
            raise AssertionError("invalid transfer accepted")
        assert not target.exists()
    ns["assets"](target,True,io.BytesIO(clean))
    assert ns["assets"](target,False).is_dir()
`;
    execFileSync(process.env.ACM_TEST_PYTHON??'python3',['-I','-B','-c',python,worker,fixture.root],{timeout:10000});
  });
