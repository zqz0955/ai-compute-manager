import contextlib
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
import time
from pathlib import Path

ENGINE = Path("/usr/local/bin/ollama")
HEX = re.compile(r"[0-9a-f]{64}\Z")
TAG = re.compile(r"[a-z0-9][a-z0-9._-]{0,63}:[a-zA-Z0-9][a-zA-Z0-9._-]{0,95}\Z")
BLOB = re.compile(r"sha256-[0-9a-f]{64}\Z")
RESERVE = 512 * 1024 ** 2
MAX_MANIFEST = 65536
MAX_CHAT = 300 * 1024


def refuse(code):
    raise SystemExit(code)


def exact_file(path):
    info = path.lstat()
    if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or
            info.st_uid != os.getuid() or path.resolve() != path or info.st_mode & 0o077):
        refuse(52)
    return [info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]


def exact_dir(path):
    info = path.lstat()
    if (not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or
            path.resolve() != path or info.st_mode & 0o077):
        refuse(52)


def hash_file(path):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def json_file(path, maximum=MAX_MANIFEST):
    if exact_file(path)[1] > maximum:
        refuse(52)
    return json.loads(path.read_bytes())


def manifest_path(slot, name):
    if not TAG.fullmatch(name) or ".." in name:
        refuse(52)
    model, tag = name.split(":")
    return slot / "models/manifests/registry.ollama.ai/library" / model / tag


def descriptors(raw, limit):
    value = json.loads(raw)
    if (value.get("schemaVersion") != 2 or "manifests" in value or
            value.get("mediaType") != "application/vnd.docker.distribution.manifest.v2+json" or
            value["config"]["mediaType"] != "application/vnd.docker.container.image.v1+json" or
            not 0 < len(value["layers"]) <= 128):
        refuse(53)
    entries = {}
    for item in [value["config"], *value["layers"]]:
        blob = item["digest"].replace(":", "-", 1)
        size = item["size"]
        if (not BLOB.fullmatch(blob) or blob in entries or type(size) is not int or not 0 < size <= limit or
                any(key in item for key in ("url", "urls", "data"))):
            refuse(53)
        entries[blob] = size
    if sum(entries.values()) > limit:
        refuse(53)
    return entries


def managed(root, digest):
    slot = root / digest
    exact_dir(slot)
    row = json_file(slot / "receipt.json")
    name, size = row["name"], row["size"]
    manifest = manifest_path(slot, name)
    info = exact_file(manifest)
    if info[1] > MAX_MANIFEST:
        refuse(45)
    raw = manifest.read_bytes()
    if hashlib.sha256(raw).hexdigest() != digest:
        refuse(45)
    entries = descriptors(raw, size)
    exact_dir(slot / "models")
    exact_dir(slot / "models/blobs")
    if (sum(entries.values()) != size or set(entries) != set(row["files"]) or
            any(exact_file(slot / "models/blobs" / blob) != row["files"][blob] for blob in entries)):
        refuse(45)
    if (type(row["context"]) is not int or row["context"] < 1 or row["digest"] != digest or
            not isinstance(row["capabilities"], list) or "completion" not in row["capabilities"]):
        refuse(52)
    return row


def used(root):
    total = 0
    entries = 0
    for path in root.iterdir():
        final = HEX.fullmatch(path.name)
        if final or re.fullmatch(r"\.(?:incoming|removing)-[a-f0-9]{64}", path.name):
            exact_dir(path)
            # 即使回條失效，仍計入住磁碟的既有模型層。
            blobs = path / "models/blobs"
            if blobs.exists():
                exact_dir(blobs)
                total += sum(exact_file(item)[1] for item in blobs.iterdir())
            entries += 1
    return total, entries


@contextlib.contextmanager
def engine(root, engine_digest, models):
    if ENGINE.resolve() != ENGINE or hash_file(ENGINE) != engine_digest:
        refuse(52)
    lock = root / "active-engine"
    with lock.open("x") as marker:
        marker.write("ACM private engine cleanup required\n")
        marker.flush()
        os.fsync(marker.fileno())
    clean = False
    try:
        with tempfile.TemporaryDirectory(prefix="run-", dir=root) as scratch, tempfile.TemporaryFile(dir=root) as log:
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            env = {"PATH": "/usr/bin:/bin", "HOME": scratch, "TMPDIR": scratch,
                   "CUDA_VISIBLE_DEVICES": "-1", "ROCR_VISIBLE_DEVICES": "-1",
                   "OLLAMA_HOST": f"127.0.0.1:{port}", "OLLAMA_MODELS": str(models),
                   "OLLAMA_NO_CLOUD": "1", "OLLAMA_NOPRUNE": "1",
                   "OLLAMA_MAX_LOADED_MODELS": "1", "OLLAMA_NUM_PARALLEL": "1"}
            process = subprocess.Popen([str(ENGINE), "serve"], env=env, start_new_session=True,
                                       stdin=subprocess.DEVNULL, stdout=log, stderr=log)
            try:
                deadline = time.monotonic() + 15
                while not owned_listener(process.pid, port):
                    if process.poll() is not None or time.monotonic() > deadline:
                        refuse(52)
                    time.sleep(.12)
                yield port
            finally:
                clean = stop_engine(process)
    finally:
        if not clean:
            refuse(46)
        lock.unlink()


def model_info(port, name, digest, size):
    tags = json_get(port, "/api/tags")["models"]
    if len(tags) != 1 or (tags[0]["name"], tags[0]["digest"], tags[0]["size"]) != (name, digest, size):
        refuse(45)
    with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=5)) as client:
        client.request("POST", "/api/show", json.dumps({"model": name}), {"Content-Type": "application/json"})
        response = client.getresponse()
        if response.status != 200:
            refuse(54)
        payload = response.read(262145)
    if len(payload) > 262144:
        refuse(54)
    data = json.loads(payload)
    info = data["model_info"]
    context = info.get(info["general.architecture"] + ".context_length")
    features = [flag for flag in ("completion", "thinking", "vision", "tools") if flag in data["capabilities"]]
    if data.get("remote_model") or data.get("remote_host") or "completion" not in features or type(context) is not int or context < 1:
        refuse(54)
    return context, features


def install(root, engine_digest, ceiling, digest, name, size):
    target = root / digest
    retired = root / (".removing-" + digest)
    if target.exists() or target.is_symlink() or retired.exists() or retired.is_symlink():
        refuse(53)
    for path in root.iterdir():
        if HEX.fullmatch(path.name) and json_file(path / "receipt.json")["name"] == name:
            refuse(53)
    length = sys.stdin.buffer.readline(12)
    if not re.fullmatch(rb"[1-9][0-9]{0,4}\n", length) or int(length) > MAX_MANIFEST:
        refuse(53)
    raw = sys.stdin.buffer.read(int(length))
    if len(raw) != int(length) or hashlib.sha256(raw).hexdigest() != digest:
        refuse(53)
    layers = descriptors(raw, ceiling)
    if sum(layers.values()) != size:
        refuse(53)
    stage = root / (".incoming-" + digest)
    if stage.exists():
        exact_dir(stage)
        shutil.rmtree(stage)
    current, count = used(root)
    if count >= 128 or current + size > ceiling or shutil.disk_usage(root).free < size + RESERVE:
        refuse(47)
    stage.mkdir(mode=0o700)
    try:
        (stage / "models/blobs").mkdir(parents=True)
        path = manifest_path(stage, name)
        path.parent.mkdir(parents=True)
        pins = {}
        for blob, length in layers.items():
            output = stage / "models/blobs" / blob
            hashed = hashlib.sha256()
            with output.open("xb") as file:
                remaining = length
                while remaining:
                    chunk = sys.stdin.buffer.read(min(remaining, 256 * 1024))
                    if not chunk:
                        refuse(53)
                    file.write(chunk)
                    hashed.update(chunk)
                    remaining -= len(chunk)
                file.flush()
                os.fsync(file.fileno())
            if hashed.hexdigest() != blob[7:]:
                refuse(53)
            pins[blob] = exact_file(output)
        if sys.stdin.buffer.read(4) != b"ACM1" or sys.stdin.buffer.read(1):
            refuse(53)
        with path.open("xb") as file:
            file.write(raw)
            file.flush()
            os.fsync(file.fileno())
        with engine(root, engine_digest, stage / "models") as port:
            context, features = model_info(port, name, digest, size)
        with (stage / "receipt.json").open("x") as file:
            json.dump(dict(name=name, size=size, digest=digest, modelContext=context, context=context,
                           capabilities=features, files=pins), file)
            file.flush()
            os.fsync(file.fileno())
        stage.rename(target)
        sync_directory(root)
        return {"state": "INSTALLED", "digest": digest}
    finally:
        # 清場證據未知時保留遠端工作目錄，讓維護人員能核對殘留程序。
        if stage.exists() and not (root / "active-engine").exists():
            shutil.rmtree(stage)


def sync_directory(path):
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def generate(root, engine_digest, digest, name, context):
    row = managed(root, digest)
    if row["name"] != name or context > row["context"]:
        refuse(45)
    payload = sys.stdin.buffer.read(MAX_CHAT + 1)
    if not payload or len(payload) > MAX_CHAT:
        refuse(53)
    request = json.loads(payload)
    options = request["options"]
    if (request["model"] != name or request["stream"] is not True or request["keep_alive"] != 0 or
            options["num_ctx"] != context or options["num_gpu"] != 0):
        refuse(53)
    terminal = None
    with engine(root, engine_digest, root / digest / "models") as port:
        with contextlib.closing(http.client.HTTPConnection("127.0.0.1", port, timeout=220)) as client:
            client.request("POST", "/api/chat", payload, {"Content-Type": "application/json"})
            reply = client.getresponse()
            if reply.status != 200:
                refuse(54)
            print("HTTP/1.1 200 OK\n", flush=True)
            while line := reply.readline(65537):
                if len(line) > 65536 or terminal is not None:
                    refuse(46)
                frame = json.loads(line)
                if frame.get("model") != name or not isinstance(frame.get("done"), bool):
                    refuse(46)
                if frame["done"]:
                    terminal = frame
                else:
                    print(line.decode("utf-8").rstrip(), flush=True)
        for _ in range(8):
            if not json_get(port, "/api/ps")["models"]:
                break
            time.sleep(.35)
        else:
            refuse(46)
        if terminal is None:
            refuse(46)
    managed(root, digest)
    print(json.dumps(terminal, ensure_ascii=False, separators=(",", ":")), flush=True)


def main():
    action, directory, engine_digest, budget, *args = sys.argv[1:]
    root = Path(directory)
    exact_dir(root)
    if (root / "active-engine").exists():
        refuse(46)
    ceiling = int(budget)
    if not HEX.fullmatch(engine_digest) or not RESERVE <= ceiling <= 512 * 1024 ** 3:
        refuse(52)
    if action == "list" and not args:
        total, count = used(root)
        models = []
        unavailable = []
        for path in root.iterdir():
            retired = re.fullmatch(r"\.removing-([a-f0-9]{64})", path.name)
            if retired:
                exact_dir(path)
                unavailable.append(dict(digest=retired[1], state="REMOVAL_PENDING"))
                continue
            partial = re.fullmatch(r"\.incoming-([a-f0-9]{64})", path.name)
            if partial:
                exact_dir(path)
                unavailable.append(dict(digest=partial[1], state="TRANSFER_INTERRUPTED"))
                continue
            if not HEX.fullmatch(path.name):
                continue
            try:
                row = managed(root, path.name)
                models.append({key: row[key] for key in ("name", "digest", "size", "modelContext", "capabilities")})
            except (OSError, KeyError, ValueError, TypeError, SystemExit):
                unavailable.append(dict(digest=path.name, state="VERIFICATION_FAILED"))
        disk = shutil.disk_usage(root).free
        return dict(models=models, unavailable=unavailable, freeBytes=disk, allocatedBytes=total, quotaBytes=ceiling, installedCount=count,
                    reserveBytes=RESERVE)
    digest, *details = args
    if not HEX.fullmatch(digest):
        refuse(52)
    if action == "delete" and not details:
        target, retired = root / digest, root / (".removing-" + digest)
        if not target.exists() and not retired.exists():
            target = root / (".incoming-" + digest)
        if target.exists():
            exact_dir(target)
            if retired.exists():
                refuse(52)
            target.rename(retired)
        exact_dir(retired)
        shutil.rmtree(retired)
        sync_directory(root)
        return {"state": "REMOVED", "digest": digest}
    if action == "install" and len(details) == 2:
        name, size = details
        if not TAG.fullmatch(name) or ".." in name or not 0 < int(size) <= ceiling:
            refuse(53)
        return install(root, engine_digest, ceiling, digest, name, int(size))
    if action == "generate" and len(details) == 2:
        generate(root, engine_digest, digest, details[0], int(details[1]))
        return None
    refuse(52)


def interrupted(_number, _frame):
    raise KeyboardInterrupt()


if __name__ == "__main__":
    os.umask(0o077)
    for name in ("SIGTERM", "SIGINT", "SIGHUP"):
        signal.signal(getattr(signal, name), interrupted)
    try:
        result = main()
        if result is not None:
            print(json.dumps(result, separators=(",", ":")))
    except (KeyboardInterrupt, OSError, KeyError, TypeError, ValueError, http.client.HTTPException):
        refuse(52)
