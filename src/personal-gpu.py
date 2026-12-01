import hashlib
import http.client
import json
import os
import re
import shutil
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

MODEL = "qwen3.5:2b-q4_K_M"
TAG = "1e2d21a4f03ab9e4a9c1976a4b7e88f21de61d65f2c5485d8fde8942be73f1e7"
MANIFEST_SHA = "2fcba4e039b23928e05c8554adc262dbf5652d70bb20a36c947db9272c38c1dc"
RESIDENT_ASSET_END = b"ACM-GPU-ASSETS-1"
ENGINE = Path("/usr/local/bin/ollama")
ENGINE_SHA = "645f7c676bac5d81332c43e5ef9d3acd792bc4391404582301c3f29eaf06c3ee"
CUDA = Path("/usr/local/lib/ollama/cuda_jetpack6/libggml-cuda.so")
CUDA_SHA = "07e4d5a134c70b2b367146708bfc71c473498fce11e0937c2092d107ed867729"
ORIGINAL = Path("/usr/share/ollama/.ollama/models")
MANIFEST = Path("manifests/registry.ollama.ai/library/qwen3.5/2b-q4_K_M")
RESIDENT_PROOF = Path("/etc/acm-personal-gpu.json")
RESIDENT_DEVICES = ("/dev/nvmap", "/dev/nvgpu/igpu0/ctrl", "/dev/nvgpu/igpu0/as",
                    "/dev/nvgpu/igpu0/channel", "/dev/nvgpu/igpu0/tsg", "/dev/dri/renderD128")
MIN_AVAILABLE = 8 * 1024 * 1024
STOP_AVAILABLE = 6 * 1024 * 1024


def sha(path):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for chunk in iter(lambda: file.read(1048576), b""):
            digest.update(chunk)
    return digest.hexdigest()


def private_dir(path):
    info = path.lstat()
    if path.resolve() != path or not stat.S_ISDIR(info.st_mode) or (
        info.st_uid != os.getuid() or info.st_mode & 0o077
    ):
        raise ValueError("private directory")


def identity(path):
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or path.resolve() != path:
        raise ValueError("file identity")
    return [info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def assets(root, prepare, stream=None):
    private_dir(root.parent)
    if prepare and not root.exists():
        # 準備中斷不會留下同名半成品，正式路徑只在完整驗證後出現。
        with tempfile.TemporaryDirectory(prefix=".prepare-gpu-", dir=root.parent) as directory:
            staged = Path(directory) / "gpu"
            copy_assets(staged, stream)
            assets(staged, False)
            if root.exists() or root.is_symlink():
                raise ValueError("asset destination changed")
            staged.rename(root)
    models = root / "models"
    seal = root / "assets.json"
    private_dir(root)
    entries = json.loads(seal.read_text())
    if len(entries) != 8 or any(
        not re.fullmatch(r"blobs/sha256-[a-f0-9]{64}", name) and name != str(MANIFEST)
        for name in entries
    ) or str(MANIFEST) not in entries:
        raise ValueError("asset inventory")
    if sha(models / MANIFEST) != MANIFEST_SHA or any(identity(models / name) != record for name, record in entries.items()):
        raise ValueError("asset identity")
    return models


def checked_manifest(raw):
    if hashlib.sha256(raw).hexdigest() != MANIFEST_SHA:
        raise ValueError("manifest digest")
    manifest = json.loads(raw)
    blobs = [manifest["config"], *manifest["layers"]]
    if len(blobs) != 7 or sum(x["size"] for x in blobs) > 3 * 1024**3:
        raise ValueError("asset budget")
    for entry in blobs:
        if not re.fullmatch(r"sha256:[a-f0-9]{64}", entry["digest"]) or type(entry["size"]) is not int or entry["size"] < 1:
            raise ValueError("asset descriptor")
    return blobs


def copy_blob(source, destination, entry):
    digest = hashlib.sha256()
    remaining = entry["size"]
    while remaining:
        chunk = source.read(min(remaining, 1048576))
        if not chunk:
            raise ValueError("blob size")
        remaining -= len(chunk)
        digest.update(chunk)
        destination.write(chunk)
    if digest.hexdigest() != entry["digest"][7:]:
        raise ValueError("blob digest")


def export_assets(output):
    with (ORIGINAL / MANIFEST).open("rb") as file:
        raw = file.read(65537)
    blobs = checked_manifest(raw)
    output.write(f"{len(raw)}\n".encode() + raw)
    for entry in blobs:
        source = ORIGINAL / "blobs" / entry["digest"].replace(":", "-", 1)
        if identity(source)[2] != entry["size"]:
            raise ValueError("blob size")
        with source.open("rb") as stream:
            copy_blob(stream, output, entry)
    output.write(RESIDENT_ASSET_END)
    output.flush()


def copy_assets(root, stream=None):
    models = root / "models"
    seal = root / "assets.json"
    if stream is None:
        with (ORIGINAL / MANIFEST).open("rb") as file:
            raw = file.read(65537)
    else:
        length = stream.readline(12)
        if not re.fullmatch(rb"[1-9][0-9]{0,4}\n", length) or int(length) > 65536:
            raise ValueError("manifest length")
        raw = stream.read(int(length))
    blobs = checked_manifest(raw)
    if shutil.disk_usage(root.parent).free < 4 * 1024**3:
        raise ValueError("disk budget")
    root.mkdir(mode=0o700)
    (models / MANIFEST).parent.mkdir(parents=True, mode=0o700)
    (models / "blobs").mkdir(mode=0o700)
    entries = {}
    for entry in blobs:
        digest = entry["digest"][7:]
        relative = Path("blobs") / ("sha256-" + digest)
        destination = models / relative
        with destination.open("xb") as out:
            if stream is None:
                source = ORIGINAL / relative
                if identity(source)[2] != entry["size"]:
                    raise ValueError("blob size")
                with source.open("rb") as buf:
                    copy_blob(buf, out, entry)
            else:
                copy_blob(stream, out, entry)
            out.flush()
            os.fsync(out.fileno())
        if sha(destination) != digest:
            raise ValueError("copied blob digest")
        destination.chmod(0o400)
        entries[str(relative)] = identity(destination)
    if stream is not None and (stream.read(len(RESIDENT_ASSET_END)) != RESIDENT_ASSET_END or stream.read(1)):
        raise ValueError("asset transfer incomplete")
    target = models / MANIFEST
    with target.open("xb") as file:
        file.write(raw)
        file.flush()
        os.fsync(file.fileno())
    if sha(target) != MANIFEST_SHA:
        raise ValueError("copied manifest digest")
    target.chmod(0o400)
    entries[str(MANIFEST)] = identity(target)
    with seal.open("x") as file:
        json.dump(entries, file)
        file.flush()
        os.fsync(file.fileno())


# 驅動查詢使用獨立子程序，退出後才允許推論引擎取得 GPU。
CUDA_DRIVER_QUERY = """
import ctypes
import json
import sys

stage, status = "load", None
count = ctypes.c_int()
try:
    driver = ctypes.CDLL("libcuda.so.1")
    initialize, enumerate_devices = driver.cuInit, driver.cuDeviceGetCount
except (OSError, AttributeError):
    pass
else:
    stage, status = "init", initialize(0)
    if status == 0:
        stage, status = "enumerate", enumerate_devices(ctypes.byref(count))

devices = count.value if stage == "enumerate" and status == 0 else None
print("ACM_CUDA_DRIVER=" + json.dumps({"stage": stage, "status": status, "count": devices}), flush=True)
sys.exit(0 if devices is not None and devices > 0 else 48)
"""


def probe_cuda_driver(root):
    try:
        status = subprocess.run([sys.executable, "-I", "-B", "-c", CUDA_DRIVER_QUERY],
                                stdin=subprocess.DEVNULL, stdout=sys.stderr, stderr=subprocess.DEVNULL,
                                timeout=12, env={"PATH": "/usr/bin:/bin", "HOME": str(root)}).returncode
    except (OSError, subprocess.TimeoutExpired):
        status = None
    if status in (0, 48):
        return status
    print("ACM_CUDA_DRIVER_PROBE_INCOMPLETE", file=sys.stderr, flush=True)
    return 46


def resident_render_matches():
    device = Path(RESIDENT_DEVICES[-1])
    info = device.lstat()
    if not stat.S_ISCHR(info.st_mode) or info.st_uid != 0 or device.resolve(strict=True) != device:
        return False
    char_device = Path("/sys/dev/char") / f"{os.major(info.st_rdev)}:{os.minor(info.st_rdev)}"
    return char_device.resolve(strict=True) == Path("/sys/devices/platform/bus@0/13e00000.host1x/drm/drm/renderD128")


def qualified_resident():
    info = RESIDENT_PROOF.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_uid != 0 or info.st_nlink != 1 or
            info.st_mode & 0o022 or info.st_size > 2048):
        return False
    evidence = json.loads(RESIDENT_PROOF.read_bytes())
    expected = {"version": 3, "machineSha256": sha(Path("/etc/machine-id")), "model": MODEL,
                "devices": list(RESIDENT_DEVICES),
                "assetSha256": MANIFEST_SHA, "engineSha256": ENGINE_SHA, "cudaSha256": CUDA_SHA}
    return evidence == expected and resident_render_matches() and all(os.access(path, os.R_OK | os.W_OK) for path in RESIDENT_DEVICES)


def mem():
    fields = {}
    for row in Path("/proc/meminfo").read_text().splitlines():
        key, _, value = row.partition(":")
        if key in ("MemAvailable", "SwapFree"):
            fields[key] = int(value.split()[0])
    return fields["MemAvailable"], fields["SwapFree"]


def temperature():
    values = []
    for path in Path("/sys/class/thermal").glob("thermal_zone*/temp"):
        try:
            value = int(path.read_text())
            if -40000 <= value <= 200000:
                values.append(value)
        except (OSError, ValueError):
            continue
    return max(values) if values else None


def released_memory(floor):
    # Jetson 的共享記憶體可能稍晚才歸還；仍須量到原門檻，逾時保持封鎖。
    for attempt in range(33):
        available = mem()[0]
        if available >= floor or attempt == 32:
            return available
        time.sleep(.25)


def emit(frame):
    print(json.dumps(frame, ensure_ascii=True, separators=(",", ":")), flush=True)


def terminated(_number, _frame):
    raise KeyboardInterrupt()


def main():
    action = sys.argv[1]
    resident = sys.argv[2:] == ["resident"]
    root = Path("/var/lib/acm-models/gpu") if resident else Path.home().resolve() / ".local/share/acm-personal-gpu-v1"
    if action == "export-assets" and resident:
        # 沿用既有 Ollama 帳號的讀取權，無須修改共用模型庫或派送帳號群組。
        import pwd

        if os.getuid() != pwd.getpwnam("ollama").pw_uid or os.getuid() == 0:
            return 49
        export_assets(sys.stdout.buffer)
        return 0
    if action == "assets-ready" and resident:
        if not root.exists() and not root.is_symlink():
            return 56
        assets(root, False)
        return 0
    if action == "check" and resident:
        if not qualified_resident():
            return 49
        assets(root, False)
        return 0
    if sha(ENGINE) != ENGINE_SHA or sha(CUDA) != CUDA_SHA:
        return 49
    available, swap = mem()
    thermal = temperature()
    if available < MIN_AVAILABLE or thermal is None or thermal >= 85000:
        return 47
    if action == "prepare" and not resident:
        assets(root, True)
        return 0
    if action == "import-assets" and resident:
        assets(root, True, sys.stdin.buffer)
        return 0
    if action not in ("trial", "generate"):
        return 49
    if resident and action == "generate" and not qualified_resident():
        return 49
    models = assets(root, False)
    raw = sys.stdin.buffer.read(65537)
    if not raw or len(raw) > 65536:
        return 49
    request = json.loads(raw)
    options = request.get("options", {})
    if request.get("model") != MODEL or request.get("keep_alive") != 0 or request.get("stream") is not True or (
        options.get("num_ctx") not in (2048, 4096) or not 1 <= options.get("num_predict", 0) <= 512
    ):
        return 49
    if resident and action == "trial":
        status = probe_cuda_driver(root)
        after_probe = mem()[0]
        # 驅動查詢必須正常結束並回收記憶體，才可放行或結束此次試跑。
        if status == 46 or after_probe < max(STOP_AVAILABLE, available - 1024 * 1024):
            return 46
        if status:
            return status
        if after_probe < MIN_AVAILABLE:
            return 47
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    scratch = Path(tempfile.mkdtemp(prefix="run-", dir=root))
    info = scratch.stat()
    env = {"PATH": "/usr/bin:/bin", "HOME": str(root), "TMPDIR": str(scratch),
           "OLLAMA_HOST": f"127.0.0.1:{port}", "OLLAMA_MODELS": str(models),
           "OLLAMA_LLM_LIBRARY": "cuda_jetpack6", "OLLAMA_NO_CLOUD": "1", "OLLAMA_NOPRUNE": "1",
           "OLLAMA_NOHISTORY": "1", "OLLAMA_MAX_LOADED_MODELS": "1", "OLLAMA_NUM_PARALLEL": "1"}
    process = None
    observer = None
    ended = threading.Event()
    sampled = {"minAvailableKiB": available, "maxSizeVram": 0, "samples": 0, "maxC": thermal / 1000}
    danger = []
    terminal = None
    engine_exited = False
    scratch_removed = False
    observations = None
    phase = "START"
    fault = None
    try:
        with tempfile.TemporaryFile(dir=root) as log:
            process = subprocess.Popen([str(ENGINE), "serve"], env=env, start_new_session=True,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log)
            try:
                deadline = time.monotonic() + 15
                while not owned_listener(process.pid, port):
                    if process.poll() is not None or time.monotonic() > deadline:
                        raise ValueError("private engine listener")
                    time.sleep(.15)
                phase = "TAGS"
                tags = json_get(port, "/api/tags")["models"]
                sampled["tagCount"] = len(tags)
                presented = tags[0].get("digest", "") if len(tags) == 1 else ""
                sampled["presentedDigest"] = presented if re.fullmatch(r"[a-f0-9]{64}", presented) else None
                # 此模型的 OCI 包裝 manifest 另指向正式清單所報的已驗證 blob 摘要。
                sampled["matchedTag"] = len(tags) == 1 and tags[0].get("name")==MODEL and presented in (TAG, MANIFEST_SHA)
                if not sampled["matchedTag"]:
                    raise ValueError("private model identity")
                phase = "CHAT"

                def measure():
                    while not ended.is_set():
                        try:
                            free, free_swap = mem()
                            temp = temperature()
                            sampled["samples"] += 1
                            sampled["minAvailableKiB"] = min(sampled["minAvailableKiB"], free)
                            if temp is not None:
                                sampled["maxC"] = max(sampled["maxC"], temp / 1000)
                            if free < STOP_AVAILABLE or free_swap + 65536 < swap or temp is None or temp >= 85000:
                                danger.append(True)
                                if process.poll() is None and os.getpgid(process.pid) == process.pid:
                                    os.killpg(process.pid, signal.SIGTERM)
                                return
                            rows = json_get(port, "/api/ps")["models"]
                            if len(rows) == 1 and rows[0].get("digest") in (TAG, MANIFEST_SHA):
                                sampled["maxSizeVram"] = max(sampled["maxSizeVram"], int(rows[0].get("size_vram", 0)))
                                sampled["context"] = rows[0].get("context_length")
                        except (OSError, ValueError, http.client.HTTPException):
                            pass
                        ended.wait(.2)

                observer = threading.Thread(target=measure, daemon=True)
                observer.start()
                # 留短暫可觀測窗口，再等待引擎自動卸載及退出。
                request["keep_alive"] = "3s"
                connection = http.client.HTTPConnection("127.0.0.1", port, timeout=110)
                try:
                    connection.request("POST", "/api/chat", json.dumps(request), {"Content-Type": "application/json"})
                    response = connection.getresponse()
                    sampled["http"] = response.status
                    if response.status != 200:
                        raise ValueError("GPU chat refused")
                    phase = "STREAM"
                    print("HTTP/1.1 200 OK\n", flush=True)
                    last_sample = 0
                    while True:
                        line = response.readline(65537)
                        if not line:
                            break
                        if terminal is not None or len(line) > 65536:
                            raise ValueError("unexpected GPU frame")
                        frame = json.loads(line)
                        if frame.get("done") is True:
                            terminal = frame
                        elif frame.get("model") == MODEL and frame.get("done") is False:
                            now = time.monotonic()
                            if now - last_sample >= 1:
                                emit({"acm_sample": {"availableKiB": mem()[0],
                                      "sizeVram": sampled["maxSizeVram"],
                                      "temperatureC": sampled["maxC"]}})
                                last_sample = now
                            emit(frame)
                        else:
                            raise ValueError("GPU reply invalid")
                finally:
                    connection.close()
                if terminal is None or terminal.get("model") != MODEL:
                    raise ValueError("GPU terminal frame missing")
                if resident and action == "trial":
                    print("ACM_GPU_ENGINE_END=" + json.dumps({"done": True, "evalCount": terminal.get("eval_count"),
                          "samples": sampled["samples"], "maxSizeVram": sampled["maxSizeVram"]}),
                          file=sys.stderr, flush=True)
                phase = "UNLOAD"
                for _ in range(20):
                    if json_get(port, "/api/ps")["models"] == []:
                        observations = "EMPTY"
                        break
                    time.sleep(.3)
            finally:
                ended.set()
                if observer:
                    observer.join(timeout=3)
                engine_exited = stop_engine(process)
                if engine_exited:
                    log.seek(0)
                    report = log.read(2 * 1024 * 1024).decode("utf-8", "replace")
                    layers = re.findall(r"offloaded\s+(\d+)/(\d+)\s+layers to GPU", report, re.I)
                    if layers:
                        sampled["offloadedLayers"], sampled["totalLayers"] = map(int, layers[-1])
                    sampled["cudaLog"] = bool(re.search(r"CUDA0|ggml_cuda_init|compute=8\.7", report))
                    sampled["fatalLog"] = bool(re.search(r"error while loading shared libraries|bind:|panic:", report, re.I))
    except (OSError, ValueError, KeyboardInterrupt, http.client.HTTPException, subprocess.TimeoutExpired) as error:
        fault = type(error).__name__
        terminal = None
    finally:
        try:
            current = scratch.lstat()
            if current.st_ino == info.st_ino and current.st_dev == info.st_dev and stat.S_ISDIR(current.st_mode):
                scratch.rmdir()
                scratch_removed = True
        except OSError:
            pass
    # 無論推論成敗，都先核對共享記憶體已回復，才能釋放工作標記。
    floor = max(STOP_AVAILABLE, available - 1024 * 1024)
    try:
        available_after = released_memory(floor) if engine_exited and scratch_removed else mem()[0]
    except (OSError, ValueError, KeyError):
        available_after = None
    if not engine_exited or not scratch_removed or available_after is None or available_after < floor:
        print("ACM_GPU_CLEANUP=" + json.dumps({"phase": phase, "engineGroupExited": engine_exited,
              "scratchRemoved": scratch_removed, "availableBeforeKiB": available, "availableAfterKiB": available_after,
              "emptyBeforeStop": observations == "EMPTY", "terminal": terminal is not None,
              "offloadedLayers": sampled.get("offloadedLayers"), "maxSizeVram": sampled["maxSizeVram"], "fault": fault}),
              file=sys.stderr, flush=True)
        return 46
    if terminal is None or danger or observations != "EMPTY" or sampled["maxSizeVram"] <= 0 or (
        not 0 < sampled.get("offloadedLayers", 0) <= sampled.get("totalLayers", 0) or
        sampled.get("context") != options["num_ctx"]
    ):
        print("ACM_GPU_DIAG=" + json.dumps({**sampled, "phase": phase, "danger": bool(danger),
              "empty": observations == "EMPTY", "terminal": terminal is not None, "fault": fault}), file=sys.stderr, flush=True)
        return 48
    try:
        assets(root, False)
    except (OSError, ValueError, KeyError, TypeError):
        if resident and action == "trial":
            print("ACM_GPU_POSTFLIGHT_ASSET_CHECK_FAILED", file=sys.stderr, flush=True)
        raise
    sampled.update({"availableBeforeKiB": available, "availableAfterKiB": available_after,
                    "emptyBeforeStop": True, "engineGroupExited": True})
    terminal["acm_gpu"] = sampled
    emit(terminal)
    return 0


if __name__ == "__main__":
    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        signal.signal(getattr(signal, name), terminated)
    try:
        resident_run = sys.argv[2:] == ["resident"] and sys.argv[1] in ("trial", "generate")
        marker = Path("/var/lib/acm-models/active-engine")
        if resident_run:
            private_dir(marker.parent)
            with marker.open("x") as stream:
                stream.write("ACM GPU cleanup required\n")
                stream.flush()
                os.fsync(stream.fileno())
        code = main()
        if resident_run and code in (0, 47, 48):
            marker.unlink()
        sys.exit(code)
    except (OSError, ValueError, KeyError, TypeError, KeyboardInterrupt):
        sys.exit(49)
