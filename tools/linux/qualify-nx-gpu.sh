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
set -- /dev/nvmap /dev/nvhost-ctrl-gpu /dev/nvhost-as-gpu /dev/nvhost-gpu /dev/nvhost-tsg-gpu
for path do
  test -c "$path" && test ! -L "$path" && test "$(stat -c '%u' -- "$path")" = 0 || fail GPU_DEVICE_CHANGED
done
if [ "$action" = restore ]; then
  test "$(stat -c '%u:%a' -- "$evidence")" = 0:700 &&
    test ! -L "$evidence" && test -f "$evidence/qualified" || fail GPU_RESTORE_RECEIPT_MISSING
  cmp -s -- "$evidence/proof.json" "$proof" && cmp -s -- "$evidence/udev.rules" "$rules" || fail GPU_POLICY_CHANGED
  # 跨重啟時裝置 inode 與其他工具管理的 ACL 可能變更，只撤銷本產品的具名權限。
  mv -T -- "$proof" "$evidence/retired-proof.json"
  mv -T -- "$rules" "$evidence/retired-udev.rules"
  udevadm control --reload-rules
  for path do setfacl -n -x "u:$worker" -- "$path"; done
  printf 'ACM_NX_PERSONAL_GPU_DISABLED\n'
  exit 0
fi
test ! -e "$evidence" && test ! -L "$evidence" && test ! -e "$proof" && test ! -L "$proof" &&
  test ! -e "$rules" && test ! -L "$rules" || fail GPU_POLICY_ALREADY_PRESENT
mkdir -m 0700 -- "$evidence"
for path do
  getfacl -cp -- "$path" | grep -q "^user:$worker:" && fail GPU_ACL_ALREADY_PRESENT
done
getfacl --absolute-names -- "$@" > "$evidence/before.acl"
stat -c '%n %d:%i:%t:%T' -- "$@" > "$evidence/devices.txt"
revert() {
  code=$?
  trap - EXIT HUP INT TERM
  if [ "$code" -ne 0 ] || [ "$action" = trial ]; then
    stat -c '%n %d:%i:%t:%T' -- "$@" | cmp -s - "$evidence/devices.txt" || fail GPU_ACL_IDENTITY_CHANGED
    setfacl --restore="$evidence/before.acl" || fail GPU_ACL_RESTORE_FAILED
    if test -f "$evidence/wrote-proof"; then mv -T -- "$proof" "$evidence/failed-proof.json"; fi
    if test -f "$evidence/wrote-rules"; then
      mv -T -- "$rules" "$evidence/failed-udev.rules"; udevadm control --reload-rules
    fi
  fi
  exit "$code"
}
trap 'revert "$@"' EXIT
trap 'exit 1' HUP INT TERM
for path do setfacl -n -m "u:$worker:rw" -- "$path"; done
script=$(cat -- "$source/src/ollama-process.py" "$source/src/personal-gpu.py")
(cd /; runuser -u "$worker" -- timeout -k 12 130 python3 -I -B -c "$script" prepare resident) ||
  fail GPU_ASSET_PREPARATION_FAILED
(cd /; runuser -u "$worker" -- timeout -k 12 130 python3 -I -B -c "$script" trial resident) > "$evidence/trial-stream.txt" <<'REQUEST' ||
  fail GPU_TRIAL_WORKER_FAILED
{"model":"qwen3.5:2b-q4_K_M","messages":[{"role":"user","content":"Reply in one short sentence about a safe model install."}],"stream":true,"think":false,"truncate":false,"shift":false,"keep_alive":0,"options":{"num_gpu":99,"num_ctx":4096,"num_predict":24,"temperature":0.2,"top_p":0.9}}
REQUEST
python3 -I -B -c '
import json,sys
status=sys.stdin.readline().strip()
header=sys.stdin.readline()
if status!="HTTP/1.1 200 OK" or header.strip():sys.exit(1)
final=None
for line in sys.stdin:
  if final is not None or len(line)>65536:sys.exit(1)
  frame=json.loads(line)
  if frame.get("done") is True:final=frame
if not final or final.get("model")!="qwen3.5:2b-q4_K_M" or not 0<final.get("eval_count",0)<=24:sys.exit(1)
gpu=final.get("acm_gpu",{})
if not (gpu.get("engineGroupExited") and gpu.get("emptyBeforeStop") and gpu.get("offloadedLayers",0)>0 and
        gpu.get("maxSizeVram",0)>0 and gpu.get("context")==4096 and gpu.get("minAvailableKiB",0)>=6291456):sys.exit(1)
print(json.dumps({"processor":"gpu","tokens":final["eval_count"],"gpu":gpu},separators=(",",":")))
' < "$evidence/trial-stream.txt" > "$evidence/trial.json" || fail GPU_TRIAL_NOT_QUALIFIED
idle || fail GPU_CLEARANCE_NOT_CONFIRMED
if [ "$action" = enable ]; then
  "$runtime" -e '
const fs=require("node:fs"),sha=p=>require("node:crypto").createHash("sha256").update(fs.readFileSync(p)).digest("hex");
const evidence={version:1,machineSha256:sha("/etc/machine-id"),model:"qwen3.5:2b-q4_K_M",
 assetSha256:sha("/usr/share/ollama/.ollama/models/manifests/registry.ollama.ai/library/qwen3.5/2b-q4_K_M"),
 engineSha256:sha("/usr/local/bin/ollama"),cudaSha256:sha("/usr/local/lib/ollama/cuda_jetpack6/libggml-cuda.so")};
process.stdout.write(JSON.stringify(evidence)+"\n");
' > "$evidence/proof.json"
  for path do
    printf 'ACTION=="add|change", KERNEL=="%s", RUN+="/usr/bin/setfacl -n -m u:%s:rw %s"\n' "${path##*/}" "$worker" "$path"
  done > "$evidence/udev.rules"
  install -m 0644 -- "$evidence/proof.json" "$proof"
  touch "$evidence/wrote-proof"
  install -m 0644 -- "$evidence/udev.rules" "$rules"
  touch "$evidence/wrote-rules"
  (cd /; runuser -u "$worker" -- timeout 12 python3 -I -B -c "$script" check resident) || fail GPU_ADMISSION_CHECK_FAILED
  udevadm control --reload-rules
  touch "$evidence/qualified"
fi
cat "$evidence/trial.json"
