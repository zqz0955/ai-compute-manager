#!/usr/bin/env python3
"""設備端唯一派送權。OpenSSH 直接讀取這個原子更新的撤銷清單。"""

import argparse
import base64
import binascii
import fcntl
import hashlib
import ipaddress
import json
import os
import re
import secrets
import stat
import subprocess
from contextlib import contextmanager
from pathlib import Path

ROOT = Path("/etc/ssh/acm-dispatch-fence")
FILE = "revoked.keys"
LOCK = "authority.lock"
ROLES = ("windows", "held", "linux")
HEADER = re.compile(rb"# ACM-dispatch-fence 1 (0|[1-9][0-9]{0,14}) (windows|held|linux) ([a-f0-9]{64})")
SHA256 = re.compile(r"[0-9a-f]{64}")
OPEN = os.O_CLOEXEC | os.O_NOFOLLOW | os.O_NONBLOCK


def sha(data):
    return hashlib.sha256(data).hexdigest()


def public_key(line):
    if not isinstance(line, str):
        raise ValueError("FENCE_KEY_FORMAT")
    match = re.fullmatch(r"ssh-ed25519 ([A-Za-z0-9+/]{68})", line)
    if not match:
        raise ValueError("FENCE_KEY_FORMAT")
    try:
        blob = base64.b64decode(match[1], validate=True)
    except binascii.Error as exc:
        raise ValueError("FENCE_KEY_FORMAT") from exc
    if len(blob) != 51 or blob[:19] != b"\0\0\0\x0bssh-ed25519\0\0\0 ":
        raise ValueError("FENCE_KEY_FORMAT")
    return line


def plan(data, actual_device):
    if len(data) > 8192:
        raise ValueError("FENCE_PLAN_SIZE")

    def unique(items):
        result = dict(items)
        if len(items) != len(result):
            raise ValueError("FENCE_PLAN_DUPLICATE")
        return result

    value = json.loads(data, object_pairs_hook=unique)
    if (not isinstance(value, dict) or set(value) !=
            {"version", "deviceSha256", "windowsKey", "linuxKey", "windowsSsh", "linuxSsh"}
            or type(value["version"]) is not int or value["version"] != 1
            or not isinstance(actual_device, str) or not SHA256.fullmatch(actual_device)
            or value["deviceSha256"] != actual_device):
        raise ValueError("FENCE_PLAN_DEVICE")
    keys = {role: public_key(value[role + "Key"]) for role in ("windows", "linux")}
    if keys["windows"] == keys["linux"]:
        raise ValueError("FENCE_KEYS_IDENTICAL")
    contexts = {role: ssh_context(value[role + "Ssh"]) for role in keys}
    return keys, sha(json.dumps(value, sort_keys=True, separators=(",", ":")).encode()), contexts


def ssh_context(value):
    if (not isinstance(value, dict) or set(value) != {"user", "from", "to"}
            or not isinstance(value["user"], str)
            or not all(isinstance(value[field], str) for field in ("from", "to"))
            or not re.fullmatch(r"[a-z_][a-z0-9_-]{0,31}", value["user"])):
        raise ValueError("FENCE_SSH_CONTEXT")
    source, destination = (str(ipaddress.IPv4Address(value[field])) for field in ("from", "to"))
    return f'user={value["user"]},addr={source},host={source},laddr={destination},lport=22'


def effective_policy(authority, revoked_path, effective_config):
    for context in authority[2].values():
        lines = effective_config(context).splitlines()
        entries = [line for line in lines if line.lower().startswith("revokedkeys ")]
        if entries != [f"revokedkeys {revoked_path}"]:
            raise ValueError("FENCE_SSH_POLICY_MISMATCH")


def scoped_policy(authority):
    # 共享維護 Key 只在本次涉及的派送帳號撤銷，其他帳號保留既有政策。
    users = sorted({context.split(",", 1)[0].removeprefix("user=")
                    for context in authority[2].values()})
    return f"Match User {','.join(users)}\n    RevokedKeys {ROOT / FILE}\n"


def device_sshd_config(context):
    output = subprocess.run(
        ["/usr/sbin/sshd", "-T", "-C", context], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        check=False, timeout=5, text=True, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"})
    if output.returncode:
        raise ValueError("FENCE_SSH_POLICY_UNAVAILABLE")
    return output.stdout


def check_ssh_drained(report):
    if report.strip():
        raise ValueError("FENCE_SSH_SESSIONS_REMAIN")


def device_ssh_drained():
    report = subprocess.run(
        ["/usr/bin/ss", "-H", "-tn", "state", "established", "sport = :22"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, check=False, timeout=5,
        text=True, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"})
    if report.returncode:
        raise ValueError("FENCE_SSH_DRAIN_UNVERIFIED")
    check_ssh_drained(report.stdout)


def render(authority, epoch, role):
    keys, digest, _ = authority
    header = f"# ACM-dispatch-fence 1 {epoch} {role} {digest}\n"
    return (header + "".join(key + "\n" for owner, key in keys.items() if owner != role)).encode()


def owned_regular(descriptor, owner, mode):
    details = os.fstat(descriptor)
    if (not stat.S_ISREG(details.st_mode) or details.st_nlink != 1
            or stat.S_IMODE(details.st_mode) != mode or details.st_uid != owner):
        raise ValueError("FENCE_UNSAFE_FILE")
    return details


@contextmanager
def directory(path, owner, changing, new_lock=False):
    handle = os.open(path, OPEN | os.O_RDONLY | os.O_DIRECTORY)
    try:
        info = os.fstat(handle)
        if info.st_uid != owner or stat.S_IMODE(info.st_mode) != 0o755:
            raise ValueError("FENCE_UNSAFE_DIRECTORY")
        flags = os.O_RDWR if changing else os.O_RDONLY
        if new_lock:
            flags |= os.O_CREAT | os.O_EXCL
        try:
            lock = os.open(LOCK, OPEN | flags, 0o600, dir_fd=handle)
        except FileExistsError as exc:
            raise ValueError("FENCE_ALREADY_INITIALIZED") from exc
        try:
            exact = owned_regular(lock, owner, 0o600)
            fcntl.flock(lock, (fcntl.LOCK_EX if changing else fcntl.LOCK_SH) | fcntl.LOCK_NB)
            pinned = os.stat(LOCK, dir_fd=handle, follow_symlinks=False)
            if (exact.st_dev, exact.st_ino) != (pinned.st_dev, pinned.st_ino):
                raise ValueError("FENCE_LOCK_REPLACED")
            yield handle
        finally:
            os.close(lock)
    finally:
        os.close(handle)


def read_state(handle, authority, owner):
    descriptor = os.open(FILE, OPEN | os.O_RDONLY, dir_fd=handle)
    with os.fdopen(descriptor, "rb") as stream:
        owned_regular(stream.fileno(), owner, 0o644)
        contents = stream.read(1024)
    match = HEADER.fullmatch(contents.partition(b"\n")[0])
    if not match:
        raise ValueError("FENCE_STATE_FORMAT")
    epoch, role = int(match[1]), match[2].decode()
    if contents != render(authority, epoch, role):
        raise ValueError("FENCE_STATE_MISMATCH")
    return epoch, role


def write_state(handle, contents):
    name = ".revoked-new-" + secrets.token_hex(12)
    desc = os.open(name, OPEN | os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=handle)
    try:
        with os.fdopen(desc, "wb") as stream:
            stream.write(contents)
            stream.flush()
            os.fchmod(stream.fileno(), 0o644)
            os.fsync(stream.fileno())
        os.replace(name, FILE, src_dir_fd=handle, dst_dir_fd=handle)
        os.fsync(handle)
    finally:
        try:
            os.unlink(name, dir_fd=handle)
        except FileNotFoundError:
            pass


def transaction(path, authority, action, *, owner, expected=None, target=None, before_grant=None):
    if action not in ("initialize", "status", "hold", "grant"):
        raise ValueError("FENCE_INVALID_OPERATION")
    with directory(path, owner, action != "status", new_lock=action == "initialize") as handle:
        if action == "initialize":
            try:
                os.stat(FILE, dir_fd=handle, follow_symlinks=False)
            except FileNotFoundError:
                epoch, role = 0, "windows"
            else:
                raise ValueError("FENCE_ALREADY_INITIALIZED")
        else:
            epoch, role = read_state(handle, authority, owner)
            if action == "status":
                return epoch, role
            if expected != epoch:
                raise ValueError("FENCE_STALE_EPOCH")
            if epoch >= 999999999999999:
                raise ValueError("FENCE_EPOCH_LIMIT")
            if action == "hold" and role in ("windows", "linux"):
                role = "held"
            elif action == "grant" and role == "held" and target in ("windows", "linux"):
                if before_grant:
                    before_grant()
                role = target
            else:
                raise ValueError("FENCE_HOLD_REQUIRED")
            epoch += 1
        write_state(handle, render(authority, epoch, role))
        return epoch, role


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path)
    sub = parser.add_subparsers(dest="action", required=True)
    sub.add_parser("initialize")
    sub.add_parser("status")
    sub.add_parser("check-sshd")
    sub.add_parser("render-match")
    sub.add_parser("hold").add_argument("expected_epoch", type=int)
    grant = sub.add_parser("grant")
    grant.add_argument("expected_epoch", type=int)
    grant.add_argument("target", choices=("windows", "linux"))
    args = parser.parse_args()
    try:
        descriptor = os.open(args.plan, OPEN | os.O_RDONLY)
        with os.fdopen(descriptor, "rb") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode):
                raise ValueError("FENCE_PLAN_FORMAT")
            data = source.read(8193)
        authority = plan(data, sha(Path("/etc/machine-id").read_bytes()))
        if args.action == "render-match":
            print(scoped_policy(authority), end="")
            return
        if os.geteuid() != 0:
            raise ValueError("FENCE_ROOT_REQUIRED")
        for parent in reversed(ROOT.parents):
            details = parent.lstat()
            if (not stat.S_ISDIR(details.st_mode) or details.st_uid != 0 or details.st_mode & 0o022):
                raise ValueError("FENCE_UNSAFE_ANCESTOR")
        if args.action in ("check-sshd", "hold", "grant"):
            effective_policy(authority, ROOT / FILE, device_sshd_config)
        action = "status" if args.action == "check-sshd" else args.action
        epoch, role = transaction(ROOT, authority, action, owner=0,
                                  expected=getattr(args, "expected_epoch", None),
                                  target=getattr(args, "target", None),
                                  before_grant=device_ssh_drained)
        print(json.dumps({"owner": role, "epoch": epoch, "planSha256": authority[1],
                          "effectiveSshConfigChecked": args.action in ("check-sshd", "hold", "grant")}))
    except (OSError, ValueError, subprocess.TimeoutExpired) as exc:
        known = str(exc)
        code = known if re.fullmatch("FENCE_[A-Z_]+", known) else "FENCE_OPEN_OR_LOCK_CHECK_FAILED"
        parser.exit(1, code + "\n")


if __name__ == "__main__":
    main()
