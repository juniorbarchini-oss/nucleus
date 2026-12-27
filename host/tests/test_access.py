import contextlib
import io
import json

from oci_console import cli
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
