import http.client, json, os, re, subprocess, sys
from pathlib import Path

class Unverified(Exception):
    pass

def require(condition, reason):
    if not condition:
        raise Unverified(reason)

def service_store(sockets):
    # 跨帳號時 ss 不提供 PID；核心的 socket cgroup 仍可對應當次 systemd 服務。
    uid = re.search(r"\buid:(\d+)\b", sockets)
    group = re.search(r"\bcgroup:(/[^\s]+)", sockets)
    require(uid and group and group[1] == "/system.slice/ollama.service", "SOCKET_OWNER")

    def state():
        raw = subprocess.check_output(["systemctl", "show", "ollama.service", "--no-pager",
            "--property=MainPID,ControlGroup,ActiveState,InvocationID"], text=True, timeout=2)
        return dict(line.split("=", 1) for line in raw.splitlines() if "=" in line)

    before = state()
    pid, invocation = before.get("MainPID", ""), before.get("InvocationID", "")
    require(before.get("ActiveState") == "active" and before.get("ControlGroup") == group[1] and
        re.fullmatch(r"[1-9][0-9]*", pid) and re.fullmatch(r"[0-9a-f]{32}", invocation), "SERVICE_IDENTITY")
    proc = Path("/proc") / pid
    identity = re.search(r"(?m)^Uid:\s+(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s*$", (proc / "status").read_text())
    args = (proc / "cmdline").read_bytes().split(b"\0")
    require(identity and all(value == uid[1] for value in identity.groups()) and uid[1] != "0" and
        len(args) == 3 and args[1:] == [b"serve", b""] and Path(os.fsdecode(args[0])).name == "ollama" and
        any(line == "0::" + group[1] for line in (proc / "cgroup").read_text().splitlines()) and
        Path("/sys/fs/cgroup/system.slice/ollama.service/cgroup.procs").read_text().split() == [pid], "SERVICE_IDENTITY")
    # 比較實際 mount table，防止容器、chroot 或 bind mount 的同名路徑落在另一個磁區。
    require((proc / "mountinfo").read_bytes() == Path("/proc/self/mountinfo").read_bytes(), "MOUNT_NAMESPACE")
    # 倒序查詢讓 -n 計算符合條件的紀錄，避免後續 API 日誌擠掉啟動證據。
    try:
        raw = subprocess.check_output(["journalctl", "--no-pager", "--boot=0", "--reverse", "--output=json", "-n", "2",
            "--output-fields=MESSAGE,_PID,_UID,_EXE,_SYSTEMD_INVOCATION_ID",
            "_SYSTEMD_INVOCATION_ID=" + invocation, "_PID=" + pid,
            '--grep=msg="server config" env='], text=True, timeout=2)
    except subprocess.CalledProcessError:
        raise Unverified("RUNTIME_CONFIG")
    require(len(raw) <= 65536, "RUNTIME_CONFIG")
    rows = [json.loads(line) for line in raw.splitlines() if line.strip()]
    require(len(rows) == 1, "RUNTIME_CONFIG")
    row = rows[0]
    require(isinstance(row, dict) and row.get("_PID") == pid and row.get("_UID") == uid[1] and
        row.get("_SYSTEMD_INVOCATION_ID") == invocation and row.get("_EXE") == os.fsdecode(args[0]), "RUNTIME_CONFIG")
    message = row.get("MESSAGE", "")
    require(isinstance(message, str) and re.fullmatch(
        r'time=[^\s]+ level=INFO source=routes\.go:\d+ msg="server config" env="map\[[^\n]+\]"', message), "RUNTIME_CONFIG")
    paths = re.findall(r'(?:\[| )OLLAMA_MODELS:([^\s"\\]+)(?= [A-Z_][A-Z_0-9]*:)', message)
    require(len(paths) == 1 and paths[0].startswith("/") and
        not any(part in (".", "..") for part in paths[0].split("/")) and
        not any(ord(char) < 32 for char in paths[0]), "RUNTIME_CONFIG")
    store = Path(paths[0])
    require(store.is_dir(), "STORE_ACCESS")
    blobs = store / "blobs"
    target = blobs if os.path.lexists(blobs) else store
    require(target.is_dir(), "STORE_ACCESS")
    target = target.resolve(strict=True)
    usage, device = os.statvfs(target), target.stat().st_dev
    require(state() == before and
        Path("/sys/fs/cgroup/system.slice/ollama.service/cgroup.procs").read_text().split() == [pid] and
        (proc / "mountinfo").read_bytes() == Path("/proc/self/mountinfo").read_bytes(), "SERVICE_CHANGED")
    print(json.dumps({"availableKiB": usage.f_bavail * usage.f_frsize // 1024,
        "storePath": str(target), "storeDevice": device, "verification": "socket-service-journal"}))

def inspect():
    conn = http.client.HTTPConnection(sys.argv[1], int(sys.argv[2]), timeout=3)
    conn.connect()
    client, server = conn.sock.getsockname(), conn.sock.getpeername()
    conn.request("GET", "/api/version")
    reply = conn.getresponse()
    raw = reply.read(4097)
    if reply.status != 200 or len(raw) > 4096 or not isinstance(json.loads(raw).get("version"), str):
        return
    # 用實際這條連線的兩端找程序，避免把同埠的轉發器或另一個服務當成模型來源。
    match = f"src {server[0]} and sport = :{server[1]} and dst {client[0]} and dport = :{client[1]}"
    sockets = subprocess.check_output(["ss", "-Hntpe", "state", "established", match], text=True, timeout=2)
    require(len(sockets.strip().splitlines()) == 1, "SOCKET_OWNER")
    owner = re.search(r'\busers:\(\("ollama",pid=(\d+),fd=\d+\)\)', sockets)
    if owner:
        proc = Path("/proc") / owner[1]
        try:
            if (Path(os.readlink(proc / "exe")).name == "ollama" and
                (proc / "cmdline").read_bytes().split(b"\0")[1:2] == [b"serve"] and
                (proc / "ns/mnt").samefile("/proc/self/ns/mnt") and (proc / "root").samefile("/")):
                env = dict(row.split(b"=", 1) for row in (proc / "environ").read_bytes().split(b"\0") if b"=" in row)
                override = os.fsdecode(env.get(b"OLLAMA_MODELS", b"")).strip().strip("\"'")
                store = Path(override) if override else Path(os.fsdecode(env.get(b"HOME", b""))) / ".ollama/models"
                if store.is_absolute() and store.is_dir():
                    blobs = store / "blobs"
                    target = blobs if os.path.lexists(blobs) else store
                    if target.is_dir():
                        usage = os.statvfs(target)
                        print(usage.f_bavail * usage.f_frsize // 1024)
                        return
        except PermissionError:
            pass
    service_store(sockets)

try:
    inspect()
except Unverified as error:
    print("CAPACITY_ERROR:" + str(error))
except (OSError, ValueError, AttributeError, http.client.HTTPException, subprocess.SubprocessError):
    print("CAPACITY_ERROR:READ_FAILED")
