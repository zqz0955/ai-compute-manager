import http.client
import json
import os
import signal
import subprocess
import time
from pathlib import Path


def owned_listener(pid, port):
    try:
        sockets = set()
        for fd in Path(f"/proc/{pid}/fd").iterdir():
            try:
                sockets.add(os.readlink(fd))
            except FileNotFoundError:
                continue
        candidates = [("tcp", "0100007F"), ("tcp6", "0000000000000000FFFF00000100007F")]
        for table, address in candidates:
            for row in Path(f"/proc/{pid}/net/{table}").read_text().splitlines()[1:]:
                fields = row.split()
                if fields[1] == f"{address}:{port:04X}" and fields[3] == "0A":
                    return "socket:[" + fields[9] + "]" in sockets
    except OSError:
        pass
    return False


def json_get(port, path):
    client = http.client.HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        client.request("GET", path)
        result = client.getresponse()
        if result.status != 200:
            raise ValueError("engine HTTP")
        return json.loads(result.read(262145))
    finally:
        client.close()


def group_gone(pid):
    try:
        os.killpg(pid, 0)
    except ProcessLookupError:
        return True
    return False


def stop_engine(process):
    if process.poll() is None:
        if os.getpgid(process.pid) != process.pid:
            return False
        os.killpg(process.pid, signal.SIGTERM)
        try:
            process.wait(timeout=6)
        except subprocess.TimeoutExpired:
            if os.getpgid(process.pid) != process.pid:
                return False
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=6)
    # 主程序退出後，runner 可能稍晚才被回收。此處只觀察群組，不再以舊 PID 發送訊號。
    for _ in range(30):
        if group_gone(process.pid):
            return True
        time.sleep(.1)
    return group_gone(process.pid)
