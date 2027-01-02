import contextlib
import io
import json
import os
import subprocess
import unittest.mock

from oci_console import cli, inside, ops
from tests.fake_host import VMID, HostCase


class InsideTest(HostCase):
    def setUp(self):
        super().setUp()
        self.fault(inside=1)

    def ask(self, command, vmid=VMID, **more):
        out = io.StringIO()
        stdin = io.TextIOWrapper(io.BytesIO(json.dumps({"command": command, **more}).encode()))
        with unittest.mock.patch.dict(os.environ, SSH_ORIGINAL_COMMAND=f"exec {vmid}"), \
                unittest.mock.patch("sys.stdin", stdin), contextlib.redirect_stdout(out):
            cli.main(["remote"], self.host)
        return json.loads(out.getvalue())

    def test_gives_both_outputs_and_the_code(self):
        self.assertEqual(self.ask("echo one; echo two >&2; exit 3"), {"vmid": VMID, "code": 3, "output": "one\ntwo\n", "cut": False})
        self.assertEqual(self.ask("printf plain"), {"vmid": VMID, "code": 0, "output": "plain", "cut": False})
        self.assertEqual(self.ask("true"), {"vmid": VMID, "code": 0, "output": "", "cut": False})

    def test_the_command_is_one_value_whatever_it_has(self):
        self.assertEqual(self.ask("""echo 'a b' "$HOME$1" | tr a-z A-Z
echo "it's"; echo '$(nothing)'""")["output"].splitlines()[-1], "$(nothing)")
        broken = self.ask("echo 'never closed")
        self.assertNotEqual(broken.get("code"), 0)
        self.assertNotIn("error", broken)

    def test_it_reads_nothing_from_the_request(self):
        self.assertEqual(self.ask("cat")["output"], "")

    def test_the_secrets_of_the_app_are_covered(self):
        answer = self.ask("echo it is hunter22; echo 9000")
        self.assertEqual(answer["output"], "it is ***\n9000\n")
        self.assertNotIn("hunter22", json.dumps(self.ask("echo hunter22; sleep 30", timeout=1)))

    def test_the_command_is_in_no_list_of_processes(self):
        answer = self.ask("marker=abc; tr '\\0' ' ' < /proc/$PPID/cmdline; tr '\\0' ' ' < /proc/$$/cmdline")
        self.assertEqual(answer["code"], 0)
        self.assertNotIn("marker", answer["output"])

    def test_a_long_output_is_cut(self):
        answer = self.ask("yes 0123456789", timeout=20)
        self.assertEqual((len(answer["output"]), answer["cut"]), (inside.MOST, True))
        answer = self.ask("yes ñandú", timeout=20)
        self.assertLessEqual(len(answer["output"].encode()), inside.MOST)
        self.assertNotIn(chr(0xFFFD), answer["output"])

    def test_a_secret_at_the_cut_is_covered(self):
        answer = self.ask(f"head -c {inside.MOST - 3} /dev/zero | tr '\\0' x; echo hunter22")
        self.assertEqual(answer["output"][-6:], "xxx***")

    def test_it_says_that_it_was_cut_also_when_what_is_left_is_short(self):
        self.edit("SECRET=hunter22", "SECRET=" + "s" * 128)
        answer = self.ask(f"yes {'s' * 128} | tr -d '\\n'", timeout=20)
        self.assertEqual((answer["cut"], set(answer["output"])), (True, {"*"}))

    def test_without_the_tools_it_needs_nothing_is_said_to_work(self):
        run = subprocess.run(["/bin/sh", "-c", inside.SCRIPT], input=b"exit 7", env={"PATH": "/nothing"}, capture_output=True)
        self.assertEqual((run.returncode, run.stdout), (127, b""))

    def test_not_while_an_operation_is_working_on_it(self):
        ops.Operation.create(self.host.state, VMID, "update", {"name": "demo"}, "abcdefghij")
        self.assertIn("did not finish", self.ask("true")["error"])

    def test_a_command_that_does_not_end_is_stopped(self):
        self.assertIn("did not end in 1 seconds", self.ask("sleep 30", timeout=1)["error"])

    def test_refuses_what_it_cannot_do(self):
        self.assertIn("not listed", self.ask("true", 9909)["error"])
        for wrong in ({"command": ""}, {"command": 5}, {"command": "a\0b"}, {"command": "true", "timeout": 301}, {"command": "true", "timeout": True}, {"command": "true", "user": "x"}):
            self.assertIn("not valid" if "timeout" not in wrong else "between 1 and", self.ask(**wrong)["error"])
        self.fault(shell=127)
        self.assertIn("no shell", self.ask("true")["error"])
        self.fault()
        (self.dir / "run/9901").unlink()
        self.assertIn("is off", self.ask("true")["error"])
