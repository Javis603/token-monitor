"""Collect a single Antigravity status line without sending terminal input."""

import errno
import fcntl
import json
import os
import pty
import select
import shlex
import signal
import struct
import sys
import tempfile
import termios
import time
from pathlib import Path

CAPTURE = """
import json, os, sys, tempfile
from pathlib import Path

payload = json.load(sys.stdin)
quota = payload.get("quota")
if payload.get("product") == "antigravity" and isinstance(quota, dict) and any(
    isinstance(bucket, dict) and not bucket.get("disabled")
    and type(bucket.get("remaining_fraction")) in (int, float)
    for bucket in quota.values()
):
    dest = Path(sys.argv[1])
    with tempfile.NamedTemporaryFile(mode="w", dir=dest.parent, delete=False) as out:
        json.dump({key: payload.get(key) for key in ("quota", "email", "plan_tier")}, out)
    os.replace(out.name, dest)
"""


def probe(command, timeout):
    with tempfile.TemporaryDirectory(prefix="tm-agy-quota-") as directory:
        result = Path(directory) / "quota.json"
        settings = json.dumps({"statusLine": {
            "type": "command",
            "enabled": True,
            "command": shlex.join([sys.executable, "-I", "-c", CAPTURE, str(result)])
        }})
        child, terminal = pty.fork()
        if child == 0:
            try:
                fcntl.ioctl(0, termios.TIOCSWINSZ, struct.pack("HHHH", 32, 120, 0, 0))
                os.chdir(directory)
                os.execv(command, [command, "--settings", settings, "--log-file", os.devnull])
            finally:
                os._exit(127)
        try:
            deadline = time.monotonic() + timeout
            first_read = None
            reading = None
            while time.monotonic() < deadline:
                ready, _, _ = select.select([terminal, sys.stdin], [], [], 0.05)
                if sys.stdin in ready:
                    return
                if result.is_file():
                    frame = json.loads(result.read_text())
                    # Identity and plan can arrive in a later status update.
                    # Plans are optional, so keep the wait short.
                    first_read = first_read or time.monotonic()
                    if (reading is None or
                            (frame.get("email") and not reading.get("email")) or
                            (frame.get("email") == reading.get("email") and frame.get("plan_tier"))):
                        reading = frame
                    if (reading.get("email") and reading.get("plan_tier")) or time.monotonic() - first_read >= 1:
                        break
                if terminal in ready:
                    try:
                        if not os.read(terminal, 8192):
                            break
                    except OSError as error:
                        if error.errno == errno.EIO:
                            break
                        raise
            if reading is not None:
                print(json.dumps(reading))
        finally:
            try:
                os.killpg(child, signal.SIGKILL)
            except ProcessLookupError:
                # Cancellation can arrive before forkpty has set up the group.
                try:
                    os.kill(child, signal.SIGKILL)
                except ProcessLookupError:
                    pass
            os.close(terminal)
            os.waitpid(child, 0)


if __name__ == "__main__":
    probe(sys.argv[1], float(sys.argv[2]))
