"""A simulated host that stays on, to try the whole console without a real one.

Each line on stdin is {"id", "command", "stdin"}: what would arrive over SSH. See server/dev/demo.js.
"""
import contextlib
import io
import json
import os
import sys
import threading
import time
import unittest

from oci_console import cli, ops, runner
from oci_console.run import ENV
from tests.fake_host import HostCase

SLOW = 0.8  # seconds before each step, so that a person can watch


class Demo(HostCase):
    def runTest(self):
        self.api["/nodes/localhost/network"] = [{"iface": "vmbr0", "type": "bridge"}]
        self.write_api()
        os.environ["PATH"] = ENV["PATH"]
        print(json.dumps({"ready": True}), flush=True)
        busy, writing = threading.Lock(), threading.Lock()

        def answer(request):
            def send(**value):
                with writing:
                    os.write(1, json.dumps({"id": request["id"], **value}).encode() + b"\n")
            read, write = os.pipe()
            child = os.fork()
            if not child:
                os.dup2(write, 1)
                sys.stdout = os.fdopen(1, "w", buffering=1)
                sys.stdin = io.TextIOWrapper(io.BytesIO(request["stdin"].encode()))
                os.environ["SSH_ORIGINAL_COMMAND"] = request["command"]
                code = 1
                with contextlib.suppress(BaseException):
                    code = cli.main(["remote"], self.host)
                    sys.stdout.flush()
                os._exit(code)
            os.close(write)
            with os.fdopen(read, "r") as out:
                for line in out:
                    send(line=line)
                    with contextlib.suppress(ValueError):
                        self.start(json.loads(line).get("operation"), busy)
            send(exit=os.waitstatus_to_exitcode(os.waitpid(child, 0)[1]))

        for line in sys.stdin:
            threading.Thread(target=answer, args=(json.loads(line),), daemon=True).start()

    def start(self, op_id, busy):
        """What systemd would do: the operation in a process of its own."""
        unit = self.dir / f"units/oci-console-{op_id}.service"
        with busy:
            if not op_id or not unit.exists() or unit.read_text() != "active":
                return
            unit.write_text("activating")
        child = os.fork()
        if not child:
            os.dup2(os.open(os.devnull, os.O_WRONLY), 1)
            with contextlib.suppress(BaseException):
                op = ops.Operation.load(self.host.state, op_id)
                runner.perform(self.host, op, lambda step: time.sleep(SLOW))
            os._exit(0)

        def wait():
            os.waitpid(child, 0)
            unit.write_text("inactive")
        threading.Thread(target=wait, daemon=True).start()


if __name__ == "__main__":
    result = unittest.TextTestRunner(stream=sys.stderr).run(Demo())
    sys.exit(not result.wasSuccessful())
