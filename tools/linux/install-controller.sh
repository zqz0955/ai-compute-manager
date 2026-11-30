#!/bin/sh
set -eu
export PATH=/usr/sbin:/usr/bin:/sbin:/bin
export LC_ALL=C
umask 077

fail(){ printf '%s\n' "$1" >&2; exit 1; }
test "$#" -eq 4 || fail 'USAGE: install-controller.sh verify|stage SOURCE_TAR SOURCE_SHA256 NODE_LINUX_TAR'
mode=$1
case "$mode" in verify|stage) ;; *) fail INVALID_MODE ;; esac
case "$3" in ''|*[!0123456789abcdef]*) fail INVALID_SOURCE_SHA256 ;; esac
test "${#3}" -eq 64 || fail INVALID_SOURCE_SHA256
case "$(uname -m)" in
  aarch64) arch=arm64; node_sha=6e51a2ada00f0011cc266f65d98922b403d7ad88f809ca2aa615a5fe1ce6e86c ;;
  x86_64) arch=x64; node_sha=4f2b175a6d53a5c617a80dba2676238a0688cef28c6da4eba35c7d844e66fcfb ;;
  *) fail LINUX_ARCH_UNSUPPORTED ;;
esac
source_sha=$3
source=$(realpath -e -- "$2") || fail SOURCE_UNAVAILABLE
runtime=$(realpath -e -- "$4") || fail RUNTIME_UNAVAILABLE
check() {
  test -f "$1" || fail ARCHIVE_REQUIRED
  actual=$(sha256sum <"$1") || fail SHA256_FAILED
  test "${actual%% *}" = "$2" || fail SHA256_MISMATCH
}
check "$source" "$source_sha"
check "$runtime" "$node_sha"
if [ "$mode" = verify ]; then
  if [ "$arch" = arm64 ]; then status=ACM_NX_ARCHIVES_VERIFIED; else status=ACM_LINUX_ARCHIVES_VERIFIED; fi
  printf '{"status":"%s","systemChanges":false}\n' "$status"
  exit 0
fi

test "$(id -u)" -eq 0 || fail NX_ADMIN_REQUIRED
test "$(cat /proc/1/comm)" = systemd || fail SYSTEMD_REQUIRED
root=/opt/acm-controller
state=/var/lib/acm-controller
unit=/etc/systemd/system/acm-controller.service
name=acm-controller
test "$(systemctl show -p LoadState --value "$name.service")" = not-found || fail UNIT_ALREADY_PRESENT
test -z "$(ss -H -ltn 'sport = :8793')" || fail CONTROLLER_PORT_OCCUPIED
if getent passwd "$name" >/dev/null || getent group "$name" >/dev/null; then fail SERVICE_IDENTITY_PRESENT; fi
for path in "$root" "$state" "$unit" "$unit.d"; do
  if [ -e "$path" ] || [ -L "$path" ]; then fail INSTALL_PATH_OCCUPIED; fi
done

# 核對系統專屬副本後才解壓，避免啟動套件在來源目錄遭更換。
mkdir -m 0755 -- "$root"
mkdir -m 0700 -- "$root/archives"
mkdir -m 0755 -- "$root/current" "$root/runtime"
mkdir -m 0755 -- "$root/runtime/bin"
install -m 0600 -- "$source" "$root/archives/source.tar"
install -m 0600 -- "$runtime" "$root/archives/runtime.tar.xz"
check "$root/archives/source.tar" "$source_sha"
check "$root/archives/runtime.tar.xz" "$node_sha"
tar --no-same-owner --same-permissions -xf "$root/archives/runtime.tar.xz" -C "$root/runtime" --strip-components=1 \
  "node-v24.22.3-linux-$arch/bin/node" "node-v24.22.3-linux-$arch/LICENSE"
(umask 022; tar --no-same-owner --same-permissions -xf "$root/archives/source.tar" -C "$root/current")
node="$root/runtime/bin/node"
test "$("$node" -p 'process.platform+":"+process.arch+":"+process.versions.node')" = "linux:$arch:24.22.3" || fail NODE_MISMATCH
"$node" "$root/current/tools/release.mjs" verify "$root/archives/source.tar" "$source_sha"

useradd --system --user-group --no-create-home --home-dir "$state" --shell /usr/sbin/nologin "$name"
install -d -m 0700 -o "$name" -g "$name" -- "$state"
runuser -u "$name" -- "$node" "$root/current/tools/rc.mjs" setup "$state/install" --personal
# 啟動與開機啟用另走交接驗收，避免 Windows RC3 立即被同機服務守門擋下。
systemd-analyze verify "$root/current/tools/linux/acm-controller.service"
install -m 0644 -- "$root/current/tools/linux/acm-controller.service" "$unit"
systemctl daemon-reload
test "$(systemctl show -p UnitFileState --value "$name.service")" = disabled || fail UNIT_NOT_DISABLED
test "$(systemctl show -p ActiveState --value "$name.service")" = inactive || fail UNIT_NOT_STOPPED
if [ "$arch" = arm64 ]; then status=ACM_NX_STAGED_DISABLED; else status=ACM_LINUX_STAGED_DISABLED; fi
printf '{"status":"%s","windowsDispatch":"unchanged","state":"fresh"}\n' "$status"
