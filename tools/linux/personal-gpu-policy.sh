# 先核對本交易擁有的檔案，再使兩個公開入口失效並撤回具名 ACL。
policy_exists() { test -e "$1" || test -L "$1"; }
policy_matches() {
  test ! -L "$1" && test -f "$1" && test "$(stat -c '%u:%h' -- "$1")" = 0:1 &&
    cmp -s -- "$1" "$2"
}
publish_nx_gpu_policy() {
  source_file=$1; destination=$2
  ! policy_exists "$destination" || return 1
  staged=$(mktemp -- "$(dirname -- "$destination")/.acm-gpu.XXXXXXXX") || return 1
  install -m 0644 -- "$source_file" "$staged" && sync -f "$staged" &&
    mv -T --no-clobber -- "$staged" "$destination" && ! policy_exists "$staged" &&
    policy_matches "$destination" "$source_file"
}
check_policy_slot() {
  live=$1; saved=$2; expected=$3
  if policy_exists "$live"; then policy_matches "$live" "$expected" || return 1; fi
  if policy_exists "$saved"; then policy_matches "$saved" "$expected" || return 1; fi
}
retire_policy_slot() {
  live=$1; saved=$2; expected=$3
  check_policy_slot "$live" "$saved" "$expected" || return 1
  if policy_exists "$live"; then
    # 先在證據磁區原子完成封存，再移除現役檔。跨掛載點也不會留下半份回條。
    if ! policy_exists "$saved"; then publish_nx_gpu_policy "$expected" "$saved" || return 1; fi
    policy_matches "$live" "$expected" && rm -- "$live" || return 1
  fi
  ! policy_exists "$live" && sync -f "$(dirname -- "$live")"
}
withdraw_nx_gpu() {
  evidence=$1; proof=$2; rules=$3; worker=$4
  shift 4
  test ! -L "$evidence" && test "$(stat -c '%u:%a' -- "$evidence")" = 0:700 &&
    test -f "$evidence/prepared" && test ! -L "$evidence/prepared" || return 1
  for item in proof.json udev.rules; do
    policy_matches "$evidence/$item" "$evidence/$item" || return 1
  done
  if test -f "$evidence/restored"; then
    ! policy_exists "$proof" && ! policy_exists "$rules"
    return $?
  fi
  check_policy_slot "$proof" "$evidence/retired-proof.json" "$evidence/proof.json" &&
    check_policy_slot "$rules" "$evidence/retired-udev.rules" "$evidence/udev.rules" || return 1
  retire_policy_slot "$proof" "$evidence/retired-proof.json" "$evidence/proof.json" &&
    retire_policy_slot "$rules" "$evidence/retired-udev.rules" "$evidence/udev.rules" || return 1
  if policy_exists "$evidence/retired-udev.rules"; then
    udevadm control --reload-rules && udevadm settle --timeout=5 || return 1
  fi
  for path do
    access=$(getfacl -cp -- "$path") || return 1
    if printf '%s\n' "$access" | grep -q "^user:$worker:"; then
      setfacl -n -x "u:$worker" -- "$path" || return 1
    fi
    access=$(getfacl -cp -- "$path") || return 1
    if printf '%s\n' "$access" | grep -q "^user:$worker:"; then return 1; fi
  done
  touch "$evidence/restored" && sync -f "$evidence"
}
