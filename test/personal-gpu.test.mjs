import assert from 'node:assert/strict';
import {execFileSync, spawnSync} from 'node:child_process';
import {mkdir, readFile, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {createWorkspaceFixture} from '../tools/fixtures/workspace-fixture.mjs';

const fixture=String.raw`import json
import stat
import sys
from pathlib import Path
from unittest.mock import Mock, patch

namespace = {"__name__": "gpu_fixture"}
source = Path(sys.argv[1]).read_text(encoding="utf-8")
exec(compile(source, "personal-gpu.py", "exec"), namespace)
namespace["sha"] = lambda _path: "m" * 64
receipt = {
    "version": 2, "machineSha256": "m" * 64, "model": namespace["MODEL"],
    "devices": ["/dev/nvmap", "/dev/nvgpu/igpu0/ctrl", "/dev/nvgpu/igpu0/as",
                "/dev/nvgpu/igpu0/channel", "/dev/nvgpu/igpu0/tsg"],
    "assetSha256": namespace["MANIFEST_SHA"], "engineSha256": namespace["ENGINE_SHA"],
    "cudaSha256": namespace["CUDA_SHA"],
}
proof = Mock()
proof.read_bytes.return_value = json.dumps(receipt).encode()
info = proof.lstat.return_value
info.st_uid, info.st_nlink, info.st_mode, info.st_size = 0, 1, stat.S_IFREG | 0o644, 500
namespace["RESIDENT_PROOF"] = proof
check = namespace["qualified_resident"]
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
      assert.equal(result.stderr.trim(),expected?'GPU_TRIAL_WORKER_FAILED':'');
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
      [{version:2,devices:['/dev/test-gpu-a','/dev/test-gpu-b']},0]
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
