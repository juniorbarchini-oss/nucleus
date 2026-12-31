import contextlib
import dataclasses
import io
import json
import unittest.mock

from oci_console import access, cli, ops
from tests.fake_host import VMID, HostCase

LOOK = "VM.Audit,Datastore.Audit,Sys.Audit,SDN.Audit"


class AccessTest(HostCase):
    def token(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(["token"], self.host)
        return code, json.loads(out.getvalue())

    def test_creates_a_token_that_can_only_look(self):
        self.assertEqual(self.token(), (0, {"token": "oci-console@pve!console=new-secret"}))
        calls = [c[1:] for c in self.calls("pveum")]
        self.assertIn(["role", "add", "OCIConsole", "--privs", LOOK], calls)
        self.assertIn(["role", "add", "OCIConsoleApp", "--privs", "VM.Audit,VM.PowerMgmt,VM.Console"], calls)
        self.assertIn(["user", "add", "oci-console@pve", "--comment", "OCI Console"], calls)
        both = ["--users", "oci-console@pve", "--tokens", "oci-console@pve!console"]
        self.assertIn(["acl", "modify", "/", "--roles", "OCIConsole", *both], calls)
        self.assertIn(["acl", "modify", f"/vms/{VMID}", "--roles", "OCIConsoleApp", *both], calls)
        self.assertEqual((self.dir / "etc/token").read_text().strip(), "oci-console@pve!console")

    def test_the_token_has_only_its_own_permissions(self):
        self.token()
        (made,) = [c for c in self.calls("pveum") if c[1:4] == ["user", "token", "add"]]
        self.assertEqual(made[made.index("--privsep") + 1], "1")

    def test_gives_nothing_over_an_app_left_outside_the_only_file(self):
        (self.dir / "etc/only").write_text("9902\n")
        self.assertEqual(self.token()[0], 0)
        self.assertEqual([c for c in self.calls("pveum") if any("/vms/" in part for part in c)], [])

    def test_a_second_time_replaces_the_token(self):
        self.api["/access/roles"] = [{"roleid": "OCIConsole"}, {"roleid": "OCIConsoleApp"}]
        self.api["/access/users"] = [{"userid": "oci-console@pve"}]
        self.api["/access/users/oci-console@pve/token"] = [{"tokenid": "console"}]
        self.write_api()
        self.assertEqual(self.token()[0], 0)
        calls = [c[1:4] for c in self.calls("pveum")]
        self.assertIn(["role", "modify", "OCIConsole"], calls)
        self.assertNotIn(["user", "add", "oci-console@pve"], calls)
        self.assertLess(calls.index(["user", "token", "remove"]), calls.index(["user", "token", "add"]))

    def leave(self, text):
        keys = self.dir / "authorized_keys"
        keys.write_text(text)
        link = self.dir / "link"
        link.symlink_to(keys)
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(["leave"], dataclasses.replace(self.host, keys=link))
        self.assertTrue(link.is_symlink())
        return code, json.loads(out.getvalue()), keys.read_text()

    def test_leaving_takes_out_the_token_and_only_the_key_of_the_console(self):
        self.api["/access/users"] = [{"userid": "oci-console@pve"}]
        self.api["/access/users/oci-console@pve/token"] = [{"tokenid": "console"}]
        self.write_api()
        mine = 'restrict,command="/usr/local/sbin/oci-console remote" ssh-ed25519 AAAA oci-console\n'
        self.assertEqual(self.leave(f"ssh-rsa BBBB root@one\n{mine}ssh-rsa CCCC root@two\n"),
                         (0, {"left": True}, "ssh-rsa BBBB root@one\nssh-rsa CCCC root@two\n"))
        self.assertIn(["user", "token", "remove", "oci-console@pve", "console"], [c[1:] for c in self.calls("pveum")])

    def test_leaving_twice_is_harmless(self):
        self.api["/access/users"] = []
        self.write_api()
        self.assertEqual(self.leave("ssh-rsa BBBB root@one\n"), (0, {"left": True}, "ssh-rsa BBBB root@one\n"))
        self.assertEqual([c for c in self.calls("pveum") if "remove" in c], [])

    def test_it_does_not_leave_halfway_through_an_operation(self):
        with ops.lock(self.host.state, "reserve"):
            code, answer, _ = self.leave("")
        self.assertEqual((code, "running" in answer["error"]), (1, True))

    def test_a_key_written_meanwhile_stays(self):
        keys = self.dir / "authorized_keys"
        mine = 'restrict,command="/usr/local/sbin/oci-console remote" ssh-ed25519 AAAA oci-console\n'
        keys.write_text(mine)
        make = access.tempfile.mkstemp

        def meanwhile(**options):
            if "BBBB" not in keys.read_text():
                keys.write_text(keys.read_text() + "ssh-rsa BBBB root@one\n")
            return make(**options)
        with unittest.mock.patch("oci_console.access.tempfile.mkstemp", meanwhile), unittest.mock.patch("oci_console.access.time.sleep"):
            access.forget_key(keys)
        self.assertEqual(keys.read_text(), "ssh-rsa BBBB root@one\n")
        self.assertEqual([f.name for f in self.dir.glob("authorized_keys*")], ["authorized_keys"])
