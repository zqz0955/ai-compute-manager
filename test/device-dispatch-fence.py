import base64
import fcntl
import json
import os
from pathlib import Path
import runpy
import sys
import unittest
from unittest.mock import patch

source = Path(__file__).resolve().parents[1] / "tools" / "linux" / "device-dispatch-fence.py"
fence = runpy.run_path(str(source), run_name="device_fence_test")


def fake_key(marker):
    prefix = b"\0\0\0\x0bssh-ed25519\0\0\0 "
    return "ssh-ed25519 " + base64.b64encode(prefix+bytes([marker])*32).decode()


def enrollment(windows, linux):
    context = {"user": "acm-test", "from": "127.0.0.1", "to": "127.0.0.1"}
    return {"version": 1, "deviceSha256": "a"*64, "windowsKey": windows, "linuxKey": linux,
            "windowsSsh": context, "linuxSsh": context}


class FenceTests(unittest.TestCase):
    def setUp(self):
        self.root = WORK / self._testMethodName
        self.root.mkdir(mode=0o755)
        self.root.chmod(0o755)
        self.windows = fake_key(13)
        self.linux = fake_key(7)
        self.authority = fence["plan"](json.dumps(enrollment(self.windows, self.linux)).encode(), "a"*64)

    def tearDown(self):
        allowed = {fence["FILE"], fence["LOCK"]}
        self.assertLessEqual({p.name for p in self.root.iterdir()}, allowed)
        for item in self.root.iterdir():
            item.unlink()
        self.root.rmdir()

    def update(self, action, **arguments):
        return fence["transaction"](self.root, self.authority, action, owner=os.getuid(), **arguments)

    def revoked(self):
        return (self.root / fence["FILE"]).read_text().splitlines()[1:]

    def test_exclusive_lifecycle_and_stale_expected_epoch(self):
        self.assertEqual(self.update("initialize"), (0, "windows"))
        self.assertEqual(self.revoked(), [self.linux])
        with self.assertRaisesRegex(ValueError, "FENCE_HOLD_REQUIRED"):
            self.update("grant", expected=0, target="linux")
        self.assertEqual(self.update("hold", expected=0), (1, "held"))
        self.assertEqual(set(self.revoked()), {self.linux, self.windows})
        with self.assertRaisesRegex(ValueError, "FENCE_SSH_SESSIONS_REMAIN"):
            self.update("grant", expected=1, target="linux",
                        before_grant=lambda: fence["check_ssh_drained"]("established"))
        self.assertEqual(self.update("status"), (1, "held"))
        with self.assertRaisesRegex(ValueError, "FENCE_STALE_EPOCH"):
            self.update("grant", expected=0, target="linux")
        self.assertEqual(self.update("grant", expected=1, target="linux"), (2, "linux"))
        self.assertEqual(self.update("status"), (2, "linux"))
        self.assertEqual(self.revoked(), [self.windows])
        self.update("hold", expected=2)
        self.assertEqual(self.update("grant", expected=3, target="windows"), (4, "windows"))
        self.assertEqual(self.revoked(), [self.linux])

    def test_file_failure_leaves_previous_holder(self):
        self.update("initialize")
        with patch("os.replace", side_effect=OSError("simulated lost write")):
            with self.assertRaises(OSError):
                self.update("hold", expected=0)
        self.assertEqual(self.update("status"), (0, "windows"))
        self.assertEqual(self.revoked(), [self.linux])
        self.assertEqual(self.update("hold", expected=0), (1, "held"))

    def test_concurrent_lock_and_linked_state_refuse_writes(self):
        self.update("initialize")
        with (self.root / fence["LOCK"]).open() as stream:
            fcntl.flock(stream, fcntl.LOCK_EX | fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.update("hold", expected=0)
        real = self.root / fence["FILE"]
        real.unlink()
        real.symlink_to(self.root / fence["LOCK"])
        with self.assertRaises(OSError):
            self.update("hold", expected=0)

    def test_lost_revocation_file_cannot_reinitialize_windows(self):
        self.update("initialize")
        self.update("hold", expected=0)
        self.update("grant", expected=1, target="linux")
        (self.root / fence["FILE"]).unlink()
        with self.assertRaisesRegex(ValueError, "FENCE_ALREADY_INITIALIZED"):
            self.update("initialize")
        with self.assertRaises(FileNotFoundError):
            self.update("status")

    def test_wrong_device_invalid_key_and_effective_policy(self):
        data = json.dumps(enrollment(self.windows, self.linux)).encode()
        with self.assertRaisesRegex(ValueError, "FENCE_PLAN_DEVICE"):
            fence["plan"](data, "b"*64)
        with self.assertRaisesRegex(ValueError, "FENCE_KEYS_IDENTICAL"):
            fence["plan"](json.dumps(enrollment(self.windows, self.windows)).encode(), "a"*64)
        with self.assertRaisesRegex(ValueError, "FENCE_SSH_POLICY_MISMATCH"):
            fence["effective_policy"](self.authority, Path("/approved/keys"), lambda _: "revokedkeys none\n")
        fence["effective_policy"](self.authority, Path("/approved/keys"), lambda _: "revokedkeys /approved/keys\n")

    def test_revocation_snippet_targets_only_the_two_dispatch_accounts(self):
        value = enrollment(self.windows, self.linux)
        value["linuxSsh"] = {**value["linuxSsh"], "user": "acm-linux"}
        authority = fence["plan"](json.dumps(value).encode(), "a"*64)
        self.assertEqual(fence["scoped_policy"](authority),
                         "Match User acm-linux,acm-test\n"
                         "    RevokedKeys /etc/ssh/acm-dispatch-fence/revoked.keys\n")


if __name__ == "__main__":
    WORK = Path(sys.argv.pop(1)).resolve(strict=True)
    unittest.main(verbosity=2)
