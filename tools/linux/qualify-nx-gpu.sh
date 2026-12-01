#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 077

fail() { printf '%s\n' "$1" >&2; exit 1; }
test "$#" -eq 3 || fail GPU_USAGE
action=$1; site=$2; evidence=$3
case "$action" in trial|enable|restore) ;; *) fail GPU_USAGE ;; esac
test "$(id -u)" = 0 || fail GPU_ADMIN_REQUIRED
source=$(realpath -e -- "$(dirname -- "$0")/../..") || fail GPU_SOURCE_MISSING
runtime=/opt/acm-controller/runtime/bin/node
worker=acm-executor
root=/var/lib/acm-models
proof=/etc/acm-personal-gpu.json
rules=/etc/udev/rules.d/98-acm-nx-personal-gpu.rules
fence=/etc/ssh/acm-dispatch-fence/revoked.keys
case "$evidence" in /opt/acm-controller/*/gpu-trial) ;; *) fail GPU_EVIDENCE_PATH ;; esac
parent=$(dirname -- "$evidence")
test "$(realpath -e -- "$parent")" = "$parent" || fail GPU_EVIDENCE_PATH
test "$(stat -c '%u:%a' -- "$parent")" = 0:755 || fail GPU_EVIDENCE_PATH
test "$(stat -c '%U:%a' -- "$root")" = "$worker:700" && test ! -L "$root" || fail GPU_EXECUTOR_STORAGE
test "$(systemctl show acm-controller.service -p ActiveState --value)" = inactive ||
  fail GPU_CONTROLLER_MUST_BE_STOPPED
# 保留既有排他派送權，維護窗口仍須核對兩端身分與上次清場。
bindings=$("$runtime" -e '
const fs=require("node:fs"), sha=p=>require("node:crypto").createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const file=process.argv[1],s=fs.lstatSync(file);
if (!s.isFile()||s.nlink!==1||(s.mode&0o077)!==0||fs.realpathSync(file)!==file||!file.startsWith("/var/lib/acm-controller/")) process.exit(1);
const site=JSON.parse(fs.readFileSync(file,"utf8")),local=sha("/etc/machine-id");
const entry=site.nodes?.filter(n=>n.id==="nx"&&n.machineSha256===local&&n.user==="acm-executor"&&n.ollamaHost==="127.0.0.1"&&n.privateModels);
if(site.version!==3||entry?.length!==1||!(/^[a-f0-9]{64}$/).test(entry[0].revocationSha256)||
   typeof site.pending!=="string"||!(/^\/var\/lib\/acm-controller\/(?:[A-Za-z0-9_.-]+\/)*pending\.json$/).test(site.pending)||
   site.pending.split("/").some(part=>part==="."||part===".."))process.exit(1);
console.log(site.pending+" "+entry[0].revocationSha256);
' "$site") || fail GPU_SITE_MISMATCH
pending=$(printf '%s\n' "$bindings" | cut -d ' ' -f1)
fence_sha=$(printf '%s\n' "$bindings" | cut -d ' ' -f2)
test ! -L "$fence" && test "$(stat -c '%u:%a:%h' -- "$fence")" = 0:644:1 &&
  grep -Eq '^# ACM-dispatch-fence 1 [1-9][0-9]{0,14} linux [a-f0-9]{64}$' "$fence" &&
  printf '%s  %s\n' "$fence_sha" "$fence" | sha256sum --status -c - || fail GPU_FENCE_CHANGED
home=$(getent passwd "$worker" | cut -d ':' -f6)
test -n "$home" && test -d "$home" && test "$(realpath -e -- "$home")" = "$home" || fail GPU_EXECUTOR_HOME
exec 8<"$home"; flock -n 8 || fail GPU_EXECUTOR_BUSY
idle() {
  test ! -e "$pending" && test ! -L "$pending" &&
    test ! -e "$root/active-engine" && test ! -L "$root/active-engine" &&
    test -z "$(systemctl list-units --state=running --no-legend --no-pager 'acm*.service')" &&
    test -z "$(find /opt -maxdepth 1 \( -name 'acm-nx-h3-*-v1' -o -name 'acm-nx-legacy-cpu-v1' -o -name 'acm-nx-legacy-cpu-stage-v1' -o -name 'acm-h3-ready-v1' -o -name 'acm-h3-ready-stage-v1' \) -print -quit)" &&
    test -z "$(ss -H -tn state established sport = :11434)" &&
    test "$(ss -H -ltn 'sport = :11434' | awk '{print $4}')" = 127.0.0.1:11434 &&
    curl -qfsS --noproxy '*' --max-time 4 http://127.0.0.1:11434/api/ps |
      python3 -I -B -c 'import json,sys; sys.exit(json.load(sys.stdin).get("models") != [])'
}
idle || fail GPU_RESOURCE_HOLD
# 同號的 DRM 裝置可能屬於顯示器；權限同時綁定設備路徑與實體 host1x。
render=/dev/dri/renderD128
render_id=platform-13e00000.host1x
set -- /dev/nvmap /dev/nvgpu/igpu0/ctrl /dev/nvgpu/igpu0/as /dev/nvgpu/igpu0/channel /dev/nvgpu/igpu0/tsg "$render"
for path do
  test -c "$path" && test "$(realpath -e -- "$path")" = "$path" &&
    test "$(stat -c '%u' -- "$path")" = 0 || fail GPU_DEVICE_CHANGED
  case "$path" in /dev/nvmap) expected=misc ;; "$render") expected=drm ;; *) expected=nvidia-gpu-v2 ;; esac
  properties=$(udevadm info --query=property --name="$path") || fail GPU_DEVICE_CHANGED
  printf '%s\n' "$properties" | grep -Fxq "DEVNAME=$path" || fail GPU_DEVICE_CHANGED
  printf '%s\n' "$properties" | grep -Fxq "SUBSYSTEM=$expected" || fail GPU_DEVICE_CHANGED
  if [ "$path" = "$render" ]; then
    printf '%s\n' "$properties" | grep -Fxq "DEVTYPE=drm_minor" &&
      printf '%s\n' "$properties" | grep -Fxq "ID_PATH=$render_id" || fail GPU_RENDER_IDENTITY_CHANGED
  fi
done
. "$source/tools/linux/personal-gpu-policy.sh"
if [ "$action" = restore ]; then
  # 撤權必須使用建立該回條的裝置清單，避免舊交易殘留具名 ACL。
  policy_matches "$evidence/proof.json" "$evidence/proof.json" || fail GPU_RESTORE_LAYOUT_MISMATCH
  "$runtime" -e '
const fs=require("node:fs");
try {
  const proof=JSON.parse(fs.readFileSync(process.argv[1],"utf8"));
  if(proof.version!==3||JSON.stringify(proof.devices)!==JSON.stringify(process.argv.slice(2))) process.exit(1);
} catch { process.exit(1); }
' "$evidence/proof.json" "$@" || fail GPU_RESTORE_LAYOUT_MISMATCH
  withdraw_nx_gpu "$evidence" "$proof" "$rules" "$worker" "$@" || fail GPU_ACL_RESTORE_HOLD
  printf 'ACM_NX_PERSONAL_GPU_DISABLED\n'
  exit 0
fi
# 在建立交易或暫時授予裝置權限前，以本機實際頁數估算最壞的快取增量。
"$runtime" --input-type=module -e '
import {readFileSync} from "node:fs";
import {createHash} from "node:crypto";
import {pathToFileURL} from "node:url";
const {residentGpuPool}=await import(pathToFileURL(process.argv[1]));
const machine=createHash("sha256").update(readFileSync("/etc/machine-id")).digest("hex");
const pool=residentGpuPool(machine,{maintenance:true});
console.error("ACM_GPU_POOL="+JSON.stringify(pool));
if(pool.reason) process.exit(1);
' "$source/src/resident-gpu-pool.mjs" || fail GPU_POOL_ADMISSION_REFUSED
test ! -e "$evidence" && test ! -L "$evidence" && test ! -e "$proof" && test ! -L "$proof" &&
  test ! -e "$rules" && test ! -L "$rules" || fail GPU_POLICY_ALREADY_PRESENT
for path do
  acl=$(getfacl -cp -- "$path") || fail GPU_ACL_READ_FAILED
  if printf '%s\n' "$acl" | grep -q "^user:$worker:"; then fail GPU_ACL_ALREADY_PRESENT; fi
done
mkdir -m 0700 -- "$evidence"
getfacl --absolute-names -- "$@" > "$evidence/before.acl"
  "$runtime" -e '
const fs=require("node:fs"),sha=p=>require("node:crypto").createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const evidence={version:3,machineSha256:sha("/etc/machine-id"),model:"qwen3.5:2b-q4_K_M",devices:process.argv.slice(1),
 assetSha256:sha("/usr/share/ollama/.ollama/models/manifests/registry.ollama.ai/library/qwen3.5/2b-q4_K_M"),
 engineSha256:sha("/usr/local/bin/ollama"),cudaSha256:sha("/usr/local/lib/ollama/cuda_jetpack6/libggml-cuda.so")};
process.stdout.write(JSON.stringify(evidence)+"\n");
' "$@" > "$evidence/proof.json"
  for path do
    if [ "$path" = "$render" ]; then
      printf 'ACTION=="add|change", SUBSYSTEM=="drm", ENV{DEVTYPE}=="drm_minor", ENV{ID_PATH}=="%s", ENV{DEVNAME}=="%s", RUN+="/usr/bin/setfacl -n -m u:%s:rw %s"\n' "$render_id" "$render" "$worker" "$render"
      continue
    fi
    expected=misc
    if [ "$path" != /dev/nvmap ]; then expected=nvidia-gpu-v2; fi
    printf 'ACTION=="add|change", SUBSYSTEM=="%s", ENV{DEVNAME}=="%s", RUN+="/usr/bin/setfacl -n -m u:%s:rw %s"\n' "$expected" "$path" "$worker" "$path"
  done > "$evidence/udev.rules"
# 準備紀錄落盤後才授權。即使遭強制終止，也能從同一紀錄接續撤回。
touch "$evidence/prepared"
sync -f "$evidence"
revert() {
  code=$?
  trap - EXIT HUP INT TERM
  if [ "$code" -ne 0 ] || [ "$action" = trial ]; then
    withdraw_nx_gpu "$evidence" "$proof" "$rules" "$worker" "$@" || fail GPU_ACL_RESTORE_HOLD
  fi
  exit "$code"
}
trap 'revert "$@"' EXIT
trap 'exit 1' HUP INT TERM
script=$(cat -- "$source/src/ollama-process.py" "$source/src/personal-gpu.py")
asset_state=0
(cd /; runuser -u "$worker" -- timeout 15 python3 -I -B -c "$script" assets-ready resident) || asset_state=$?
case "$asset_state" in
  0) ;;
  56)
    # 完整的串流結尾只會在匯出端完成逐層核對後送出。
    (cd /; runuser -u ollama -- timeout -k 12 150 python3 -I -B -c "$script" export-assets resident) |
      (cd /; runuser -u "$worker" -- timeout -k 12 160 python3 -I -B -c "$script" import-assets resident) ||
      fail GPU_ASSET_TRANSFER_FAILED
    ;;
  *) fail GPU_ASSET_INTEGRITY_HOLD ;;
esac
for path do setfacl -n -m "u:$worker:rw" -- "$path"; done
(cd /; runuser -u "$worker" -- /bin/sh -c '
  for device do test -r "$device" && test -w "$device" || exit 1; done
' acm-gpu-access "$@") || fail GPU_DEVICE_ACCESS_DENIED
if (cd /; runuser -u "$worker" -- timeout -k 12 130 python3 -I -B -c "$script" trial resident) > "$evidence/trial-stream.txt" <<'REQUEST'
{"model":"qwen3.5:2b-q4_K_M","messages":[{"role":"user","content":"Reply in one short sentence about a safe model install."}],"stream":true,"think":false,"truncate":false,"shift":false,"keep_alive":0,"options":{"num_gpu":99,"num_ctx":4096,"num_predict":24,"temperature":0.2,"top_p":0.9}}
REQUEST
then
  :
else
  worker_code=$?
  printf 'ACM_GPU_WORKER_EXIT=%d\n' "$worker_code" >&2
  fail GPU_TRIAL_WORKER_FAILED
fi
python3 -I -B -c '
import json,sys
status=sys.stdin.readline().strip()
header=sys.stdin.readline()
if status!="HTTP/1.1 200 OK" or header.strip():sys.exit(1)
final=None
content=False
for line in sys.stdin:
  if final is not None or len(line)>65536:sys.exit(1)
  frame=json.loads(line)
  if "acm_sample" in frame: continue
  if frame.get("model")!="qwen3.5:2b-q4_K_M" or type(frame.get("done")) is not bool:sys.exit(1)
  if frame["done"]:final=frame
  part=frame.get("message",{}).get("content","")
  if not isinstance(part,str):sys.exit(1)
  content=content or bool(part.strip())
if not content or not final or type(final.get("eval_count")) is not int or not 0<final["eval_count"]<=24:sys.exit(1)
gpu=final.get("acm_gpu",{})
fields=("offloadedLayers","totalLayers","maxSizeVram","samples","minAvailableKiB","availableBeforeKiB","availableAfterKiB")
if not (gpu.get("engineGroupExited") is True and gpu.get("emptyBeforeStop") is True and
        all(type(gpu.get(k)) is int and gpu[k]>0 for k in fields) and gpu["offloadedLayers"]<=gpu["totalLayers"] and
        gpu.get("context")==4096 and gpu["minAvailableKiB"]>=6291456 and gpu["availableBeforeKiB"]>=8388608 and
        gpu["availableAfterKiB"]>=max(6291456,gpu["availableBeforeKiB"]-1048576)):sys.exit(1)
print(json.dumps({"processor":"gpu","tokens":final["eval_count"],"gpu":gpu},separators=(",",":")))
' < "$evidence/trial-stream.txt" > "$evidence/trial.json" || fail GPU_TRIAL_NOT_QUALIFIED
idle || fail GPU_CLEARANCE_NOT_CONFIRMED
if [ "$action" = enable ]; then
  publish_nx_gpu_policy "$evidence/udev.rules" "$rules" || fail GPU_RULE_PUBLICATION_FAILED
  udevadm control --reload-rules
  sync -f "$rules"
  publish_nx_gpu_policy "$evidence/proof.json" "$proof" || fail GPU_PROOF_PUBLICATION_FAILED
  (cd /; runuser -u "$worker" -- timeout 12 python3 -I -B -c "$script" check resident) || fail GPU_ADMISSION_CHECK_FAILED
  sync -f "$proof"
  touch "$evidence/qualified"
  sync -f "$evidence"
fi
cat "$evidence/trial.json"
