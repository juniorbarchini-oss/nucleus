import contextlib
import io
import json
import os
import unittest.mock

from oci_console import VERSION, cli, ops, runner
from tests.fake_host import REPO, VMID, HostCase

ID, OTHER = "abcdefghij", "bcdefghijk"


class RequestsTest(HostCase):
    def remote(self, command, stdin=None):
        out = io.StringIO()
        raw = io.BytesIO(json.dumps(stdin).encode() if stdin is not None else b"")
        with unittest.mock.patch.dict(os.environ, SSH_ORIGINAL_COMMAND=command), \
                unittest.mock.patch("sys.stdin", io.TextIOWrapper(raw)), contextlib.redirect_stdout(out):
            code = cli.main(["remote"], self.host)
        return code, json.loads(out.getvalue().splitlines()[0])

    def work(self, op_id):
        return self.remote_free("run", op_id)

    def remote_free(self, *args):
        with contextlib.redirect_stdout(io.StringIO()):
            return cli.main(list(args), self.host)

    def test_update_takes_the_callers_id_and_repeating_it_is_harmless(self):
        command = f"update {VMID} 2 {self.images['2'].digest} {ID}"
        self.assertEqual(self.remote(command), (0, {"operation": ID}))
        self.assertEqual(self.remote(command), (0, {"operation": ID}))
        self.assertEqual(len(self.calls("systemd-run")), 1)
        self.work(ID)
        self.assertEqual(self.remote(command), (0, {"operation": ID}))  # also after it ended
        self.assertEqual(len(self.calls("systemd-run")), 1)

    def test_the_console_asks_the_version_and_the_upgrade(self):
        self.assertEqual(self.remote("version"), (0, {"version": VERSION}))
        self.assertEqual(self.remote(f"upgrade {VERSION}"), (0, {"version": VERSION}))
        self.assertEqual(self.remote("upgrade https://example.com/x")[0], 2)

    def test_status_tells_how_it_ended(self):
        self.remote(f"update {VMID} 2 {self.images['2'].digest} {ID}")
        self.assertEqual(self.remote(f"status {ID}")[1]["outcome"], None)
        self.work(ID)
        _, answer = self.remote(f"status {ID}")
        self.assertEqual({k: answer[k] for k in ("id", "kind", "vmid", "outcome", "detail", "tag")},
                         {"id": ID, "kind": "update", "vmid": VMID, "outcome": "updated", "detail": "demo is now on 2.", "tag": "2"})
        self.assertEqual(self.remote(f"status {OTHER}")[0], 1)

    def test_backups_and_rollback(self):
        self.assertEqual(self.remote(f"backups {VMID}"), (0, {"backups": []}))
        self.assertEqual(self.update().outcome, "updated")
        _, answer = self.remote(f"backups {VMID}")
        (backup,) = answer["backups"]
        self.assertEqual((backup["tag"], backup["digest"]), ("1", self.images["1"].digest))
        self.assertNotIn("defaults", backup)
        self.assertEqual(self.remote(f"rollback {VMID} {backup['volid']} {ID}"), (0, {"operation": ID}))
        self.work(ID)
        self.assertEqual(ops.Operation.load(self.host.state, ID).outcome, "restored")

    def test_backups_that_were_pruned_are_not_offered(self):
        self.update()
        for folder in (self.dir / "backups").iterdir():
            folder.rename(self.dir / "gone")
        self.assertEqual(self.remote(f"backups {VMID}"), (0, {"backups": []}))

    def test_variables(self):
        _, answer = self.remote(f"variables {VMID}")
        self.assertEqual(answer["env"], {"APP_VERSION": "1", "PORT": "9000", "SECRET": "hunter22"})
        self.assertEqual(answer["image"], ["APP_VERSION", "PORT"])
        change = {"revision": answer["revision"], "set": {"PORT": "9100"}, "remove": []}
        self.assertEqual(self.remote(f"set-variables {VMID} {ID}", change), (0, {"operation": ID}))
        self.work(ID)
        self.assertEqual(self.conf().env()["PORT"], "9100")

    def test_one_operation_at_a_time_of_any_kind(self):
        self.remote(f"update {VMID} 2 {self.images['2'].digest} {ID}")
        change = {"revision": "x", "set": {}, "remove": []}
        self.assertEqual(self.remote(f"set-variables {VMID} {OTHER}", change)[0], 1)
        with self.assertRaises(ops.NotFound):
            ops.Operation.load(self.host.state, OTHER)

    def test_disks(self):
        _, answer = self.remote("disks")
        self.assertEqual(answer["disks"], {str(VMID): [
            {"key": "rootfs", "path": "/", "volume": "hdd2:vm-9901-disk-0", "used": 1 << 20, "total": 1 << 30, "backup": True},
            {"key": "mp0", "path": "/data", "volume": "hdd2:vm-9901-disk-1", "used": 1 << 20, "total": 1 << 30, "backup": True},
            {"key": "mp1", "path": "/extra", "volume": "hdd2:vm-9901-disk-2", "used": 1 << 20, "total": 1 << 30, "backup": True}]})
        (self.dir / "run/9901").unlink()
        self.assertEqual(self.remote("disks")[1]["disks"][str(VMID)][0]["used"], None)
        self.assertEqual(len(self.calls("pct")), len([c for c in self.calls("pct") if c[1] in ("df", "status")]))

    def test_disks_of_an_app_being_changed_are_not_measured(self):
        runner.reserve(self.host, VMID, "2", self.images["2"].digest, ID)
        self.assertEqual(self.remote("disks")[1]["disks"][str(VMID)][0]["used"], None)
        self.assertEqual([c for c in self.calls("pct") if c[1] == "df"], [])

    def test_tags_and_inspect(self):
        self.assertEqual(self.remote(f"tags {REPO}"), (0, {"image": REPO, "tags": ["1", "2"]}))
        _, answer = self.remote(f"inspect {REPO} 1")
        self.assertEqual((answer["digest"], answer["env"], answer["volumes"], answer["ports"], answer["entrypoint"]),
                         (self.images["1"].digest, {"APP_VERSION": "1", "PORT": "8080"}, ["/data"], ["8080/tcp"], ["/app", "serve"]))
        self.assertEqual(self.remote("tags --help")[0], 2)

    def test_only_some_commands_work_from_afar(self):
        for command in ("run abcdefghij", "recover", "token", "resolve abcdefghij", f"adopt {VMID} 1 {self.images['1'].digest}",
                        f"rollback {VMID} ../x {ID}", f"rollback {VMID} pbs:backup/x;id {ID}", "variables", "disks 1"):
            self.assertEqual(self.remote(command)[0], 2, command)

    def test_enroll_grants_and_unlist_removes_the_permission(self):
        (self.dir / "etc/token").write_text("oci-console@pve!console\n")
        self.remote(f"unlist {VMID}")
        self.assertEqual([c for c in self.calls("pveum")], [
            ["pveum", "acl", "delete", f"/vms/{VMID}", "--roles", "OCIConsoleApp",
             "--users", "oci-console@pve", "--tokens", "oci-console@pve!console"]])
        wanted = {"image": REPO, "tag": "1", "digest": self.images["1"].digest, "backup_storage": "pbs",
                  "stage_storage": "hdd2", "health": {"type": "running"}}
        self.assertEqual(self.remote(f"enroll {VMID}", wanted)[0], 0)
        self.assertEqual([c[:4] for c in self.calls("pveum")[1:]], [["pveum", "acl", "modify", f"/vms/{VMID}"]])

    def test_a_permission_that_cannot_be_given_leaves_the_app_out(self):
        (self.dir / "etc/token").write_text("oci-console@pve!console\n")
        self.remote(f"unlist {VMID}")
        self.fault(pveum="fails")
        wanted = {"image": REPO, "tag": "1", "digest": self.images["1"].digest, "backup_storage": "pbs",
                  "stage_storage": "hdd2", "health": {"type": "running"}}
        self.assertEqual(self.remote(f"enroll {VMID}", wanted)[0], 1)
        self.assertEqual(self.remote("apps")[1]["apps"], [])
