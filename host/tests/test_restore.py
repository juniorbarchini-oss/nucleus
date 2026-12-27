import json
import shutil
import tempfile
from pathlib import Path

from oci_console import engine, image, runner
from oci_console.ops import Busy, Operation
from tests.fake_host import VMID, HostCase, each_step

STEPS = engine.Rollback.steps


class RestoreTest(HostCase):
    """Version 1 was updated to 2, and then the app wrote new data."""

    updated = None  # the host after a real update, made once per process, and the operation's id

    def setUp(self):
        super().setUp()
        if RestoreTest.updated is None:
            op = self.update()
            self.assertEqual(op.outcome, "updated")
            folder = tempfile.TemporaryDirectory()
            shutil.copytree(self.dir, Path(folder.name) / "host", symlinks=True)
            RestoreTest.updated = folder, op.id
        else:
            shutil.rmtree(self.dir)
            shutil.copytree(Path(RestoreTest.updated[0].name) / "host", self.dir, symlinks=True)
        self.first = Operation.load(self.host.state, RestoreTest.updated[1])
        self.assertEqual(self.first.outcome, "updated")
        self.volid = self.first.data["backup"]
        (self.dir / "vols/vm-9901-disk-1/db").write_text("written by 2")
        (self.dir / "vols/vm-9901-disk-2/later").write_text("only in 2")

    def back(self, before=lambda step: None, volid=None):
        op = runner.reserve_rollback(self.host, VMID, volid or self.volid)
        runner.perform(self.host, op, before)
        return self.reload(op)

    def assert_second(self):
        self.assertEqual((self.file("app"), self.file("db", 1), self.file("later", 2)),
                         ("program 2", "written by 2", "only in 2"))
        self.assertEqual(self.conf().env()["APP_VERSION"], "2")
        self.assertEqual((self.running(), self.conf().get("onboot"), self.conf().get("lock")), (True, "1", None))
        self.assert_clean()

    def test_rollback_returns_version_data_and_lxc_options(self):
        before = self.conf()
        op = self.back()
        self.assertEqual((op.outcome, op.detail), ("restored", "demo is back on 1, with its data of that moment."))
        self.assert_original()
        self.assertIsNone(self.file("later", 2))
        self.assert_clean()
        for key in ("meta", "net0", "mp0", "mp1", "rootfs", "lxc.init.cwd", "lxc.signal.halt"):
            self.assertEqual(self.conf().get(key), before.get(key))
        known = image.installed(self.host.state, VMID)
        self.assertEqual((known["tag"], known["digest"]), ("1", self.images["1"].digest))

    def test_the_container_is_never_destroyed(self):
        self.back()
        for call in self.calls("pct"):
            if call[1] in ("destroy", "restore", "create"):
                self.assertNotEqual(call[2], str(VMID))
            self.assertFalse(call[1] == "restore" and "--force" in call)

    def test_what_was_there_can_be_restored_too(self):
        op = self.back()
        versions = {b["volid"]: b["tag"] for b in image.backups(self.host.state, VMID)}
        self.assertEqual(versions, {self.volid: "1", op.data["backup"]: "2"})
        self.assertEqual(self.back(volid=op.data["backup"]).outcome, "restored")
        self.assert_second()

    def test_a_broken_app_can_be_rolled_back(self):
        self.app["health"] = {"type": "tcp", "host": "127.0.0.10", "port": 1, "timeout": 1, "interval": 0.01}
        self.write_app()
        op = self.back()
        self.assertEqual(op.outcome, "rolled-back")  # still broken with the old version: nothing is lost
        self.assert_second()

    def test_an_app_that_crashed_ends_running(self):
        (self.dir / "run/9901").unlink()
        self.assertEqual(self.back().outcome, "restored")
        self.assertTrue(self.running())

    def test_refuses_a_backup_the_engine_did_not_make(self):
        for volid in ("pbs:backup/ct/9901/2020-01-01T00:00:00Z", "pbs:backup/ct/202/2026-12-23T18:00:00Z"):
            self.assertEqual(self.back(volid=volid).outcome, "untouched")
        self.assert_second()

    def stored(self):
        return self.dir / "backups" / self.volid.split("/")[-1].replace(":", "_") / "pct.conf"

    def test_refuses_a_backup_of_another_container_or_with_other_disks(self):
        good = self.stored().read_text()
        for old, new in (("uid=original", "uid=other"), ("mp=/extra", "mp=/other"), ("mp=/extra,backup=1", "mp=/extra"),
                         ("mp1: hdd2:vm-9901-disk-2,mp=/extra,backup=1,size=1G\n", ""),
                         ("lxc.init.cwd: /", "lxc.init.uid: 1000"), ("unprivileged: 1\n", "")):
            self.assertIn(old, good)
            self.stored().write_text(good.replace(old, new))
            op = self.back()
            self.assertEqual(op.outcome, "untouched", new)
            self.assertNotIn("stopped", op.data)
        self.assert_second()

    def test_refuses_without_room_for_the_temporary_copy(self):
        self.api["/nodes/localhost/storage"][0]["avail"] = 5 << 30  # enough for an update, not for a copy of every disk
        self.write_api()
        self.assertEqual(self.back().outcome, "untouched")
        self.assert_second()

    def test_a_backup_that_does_not_come_back_whole_changes_nothing(self):
        self.fault(restore="mp1")
        op = self.back()
        self.assertEqual(op.outcome, "untouched")
        self.assertNotIn("stopped", op.data)
        self.assert_second()

    @each_step(STEPS[:-1])
    def test_failure_at_every_step_returns_to_what_was_there(self, step):
        def fail(now):
            if now == step:
                raise RuntimeError("planned")
        self.assertIn(self.back(fail).outcome, ("untouched", "rolled-back"))
        self.assert_second()

    @each_step(STEPS[:-1])
    def test_kill_at_every_step_recovers(self, step):
        op = self.killed(step, reserve=lambda: runner.reserve_rollback(self.host, VMID, self.volid))
        self.assertIn(self.recover(op).outcome, ("untouched", "rolled-back"))
        self.assert_second()

    def test_kill_after_it_was_accepted_keeps_the_old_version(self):
        op = self.killed("cleanup", reserve=lambda: runner.reserve_rollback(self.host, VMID, self.volid))
        self.assertEqual(self.recover(op).outcome, "restored")
        self.assert_original()
        self.assert_clean()

    def test_a_data_disk_that_is_not_mounted_stops_it(self):
        self.fault(mount="no-data")
        self.assertEqual(self.back().outcome, "rolled-back")
        self.fault()
        self.assert_second()


class VariablesTest(HostCase):
    def change(self, before=lambda step: None, revision=None, **change):
        op = runner.reserve_variables(self.host, VMID, {
            "revision": revision or self.host.conf(VMID).digest, "set": {}, "remove": [], **change})
        runner.perform(self.host, op, before)
        return self.reload(op)

    def everything_written(self, op):
        return "".join(f.read_text() for f in op.folder.iterdir()) + json.dumps(self.calls())

    def test_changes_adds_and_removes_and_keeps_the_rest(self):
        before = self.conf()
        op = self.change(set={"PORT": "9100", "NEW": "", "TEXT": "a b=c"}, remove=["SECRET"])
        self.assertEqual((op.outcome, op.detail), ("changed", "The variables of demo were changed."))
        self.assertEqual(self.conf().env(), {"APP_VERSION": "1", "PORT": "9100", "NEW": "", "TEXT": "a b=c"})
        self.assertEqual((self.conf().get("entrypoint"), self.conf().get("onboot")), (before.get("entrypoint"), "1"))
        self.assertTrue(self.running())
        self.assert_clean()
        self.assertEqual(image.installed(self.host.state, VMID)["tag"], "1")

    def test_values_never_reach_events_journal_or_command_lines(self):
        op = self.change(set={"TOKEN": "s3cret-value"})
        self.assertEqual(op.outcome, "changed")
        self.assertNotIn("s3cret-value", self.everything_written(op))
        self.assertIn("TOKEN", self.everything_written(op))

    def test_values_are_removed_when_it_is_refused_too(self):
        op = self.change(revision="0" * 40, set={"TOKEN": "s3cret-value"})
        self.assertEqual(op.outcome, "untouched")
        self.assertNotIn("s3cret-value", self.everything_written(op))

    def test_an_old_revision_is_refused(self):
        revision = self.host.conf(VMID).digest
        self.edit("PORT=9000", "PORT=9001")
        self.assertEqual(self.change(revision=revision, set={"PORT": "1"}).outcome, "untouched")
        self.assertEqual(self.conf().env()["PORT"], "9001")

    def test_nothing_to_change_or_values_proxmox_cannot_store_are_refused(self):
        for change in ({"set": {"PORT": "9000"}}, {}, {"set": {"BAD-NAME": "1"}}, {"set": {"A": "1\n2"}}, {"remove": ["NOPE"]}):
            op = self.change(**change)
            self.assertEqual(op.outcome, "untouched", change)
            self.assertNotIn("stopped", op.data)

    def test_a_failure_returns_variables_and_data(self):
        def fail(step):
            if step == "commit":
                (self.dir / "vols/vm-9901-disk-1/db").write_text("migrated")
                raise RuntimeError("planned")
        self.assertEqual(self.change(fail, set={"PORT": "1"}).outcome, "rolled-back")
        self.assert_original()
        self.assertEqual(self.conf().env()["PORT"], "9000")

    def test_kill_at_every_step_recovers(self):
        for step in engine.Variables.steps[:-1]:
            with self.subTest(step):
                op = self.killed(step, reserve=lambda: runner.reserve_variables(self.host, VMID, {
                    "revision": self.host.conf(VMID).digest, "set": {"PORT": "1"}, "remove": []}))
                self.assertIn(self.recover(op).outcome, ("untouched", "rolled-back"))
                self.assert_original()
                self.assertEqual(self.conf().env()["PORT"], "9000")
                self.assertFalse((op.folder / "input.json").exists())


class RequestTest(HostCase):
    def test_a_repeated_request_is_the_same_operation(self):
        first = runner.reserve(self.host, VMID, "2", self.images["2"].digest, "abcdefghij")
        self.assertEqual(first.id, "abcdefghij")
        again = runner.reserve(self.host, VMID, "2", self.images["2"].digest, "abcdefghij")
        self.assertEqual((again.id, again.created), (first.id, first.created))

    def test_an_id_of_a_different_request_is_refused(self):
        runner.reserve(self.host, VMID, "2", self.images["2"].digest, "abcdefghij")
        with self.assertRaises(Busy):
            runner.reserve_rollback(self.host, VMID, "pbs:backup/ct/9901/x", "abcdefghij")
