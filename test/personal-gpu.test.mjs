import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';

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
    "version": 1, "machineSha256": "m" * 64, "model": namespace["MODEL"],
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
with patch("os.access", side_effect=lambda path, _mode: path != "/dev/nvhost-tsg-gpu"):
    assert not check()
with patch("os.access", return_value=True):
    info.st_mode = stat.S_IFREG | 0o666
    assert not check()
    info.st_mode = stat.S_IFREG | 0o644
    for key in ("machineSha256", "assetSha256", "engineSha256", "cudaSha256"):
        proof.read_bytes.return_value = json.dumps({**receipt, key: "x" * 64}).encode()
        assert not check()
    proof.read_bytes.return_value = json.dumps(receipt).encode()
    info.st_mode = stat.S_IFLNK | 0o644
    assert not check()
print("NX_GPU_PROOF_BOUND")`;

test('resident GPU requires qualified identity, immutable proof and current device permissions',
  {skip:process.platform==='win32'&&!process.env.ACM_TEST_PYTHON},()=>{
  const python=process.env.ACM_TEST_PYTHON??'python3';
  const worker=fileURLToPath(new URL('../src/personal-gpu.py',import.meta.url));
  const output=execFileSync(python,['-I','-B','-c',fixture,worker],{encoding:'utf8',timeout:10000});
  assert.equal(output.trim(),'NX_GPU_PROOF_BOUND');
});
