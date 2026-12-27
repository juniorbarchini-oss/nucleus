import contextlib
import io
import json

from oci_console import cli, delete, image, listing, runner
from oci_console.conf import parse
from oci_console.ops import Busy
from tests.fake_host import VMID, HostCase, each_step


class DeleteTest(HostCase):
    def setUp(self):
        super().setUp()
        (self.dir / "run/9901").unlink()
        (self.dir / "etc/token").write_text("oci-console@pve!console")
        self.app["uid"] = "original"
        self.write_app()

    def reserve_delete(self):
        return runner.reserve_delete(self.host, VMID, {"name": "demo", "uid": "original"})

    def delete(self, before=lambda step: None):
        op = self.reserve_delete()
        runner.perform(self.host, op, before)
        return self.reload(op)

    def cut(self, **faults):
        """The host dies in the middle of the command."""
        self.fault(**faults)
        return self.recover(self.killed(reserve=self.reserve_delete))

    def disks(self):
        return sorted(p.name for p in (self.dir / "vols").iterdir())

    def assert_gone(self, op):
        self.assertEqual(op.outcome, "deleted", op.detail)
        self.assertEqual((self.conf_file.exists(), self.disks()), (False, []))
        self.assertFalse((self.dir / "etc/apps/9901.json").exists())
        self.assertIsNone(image.installed(self.host.state, VMID))
        self.assertEqual(image.backups(self.host.state, VMID), [])
        self.assertIn(["pveum", "acl", "delete", "/vms/9901"], [c[:4] for c in self.calls("pveum")])
        (backup,) = (self.dir / "backups").iterdir()
        self.assertEqual((backup / "protected").read_text(), "1")
        self.assertEqual(len(list((backup / "vols").iterdir())), 3)
        self.assertIn(op.data["backup"], op.detail)

    def assert_untouched(self, op):
        self.assertEqual(op.outcome, "untouched", op.detail)
        self.assert_original(running=self.running())
        self.assertTrue((self.dir / "etc/apps/9901.json").exists())
        self.assertIsNotNone(image.installed(self.host.state, VMID))

    def never_destroyed(self):
        self.assertEqual([c for c in self.calls("pct") if c[1] == "destroy"], [])

    def test_backs_up_and_then_deletes(self):
        op = self.delete()
        self.assert_gone(op)
        order = [c[0] if c[0] == "vzdump" else c[1] for c in self.calls() if c[0] == "vzdump" or c[:2] == ["pct", "destroy"]]
        self.assertEqual(order, ["vzdump", "destroy"])
        self.assertIn(["pct", "destroy", "9901", "--purge", "1"], self.calls("pct"))

    def test_an_app_without_an_image(self):
        self.app["image"] = None
        del self.app["stage_storage"]
        self.write_app()
        self.assert_gone(self.delete())

    def test_refuses_an_app_that_is_on(self):
        (self.dir / "run/9901").touch()
        op = self.delete()
        self.assert_untouched(op)
        self.assertIn("Turn it off", op.detail)
        self.assertEqual(self.calls("vzdump"), [])
        self.never_destroyed()

    def test_someone_turns_it_on_meanwhile(self):
        def start(step):
            if step == "destroy":
                (self.dir / "run/9901").touch()
        self.assert_untouched(self.delete(start))
        self.never_destroyed()

    def test_refuses_what_a_backup_would_not_hold_or_others_need(self):
        text = self.conf_file.read_text()
        for change, words in (
                (("mp1: hdd2:vm-9901-disk-2,mp=/extra,backup=1", "mp1: hdd2:vm-9901-disk-2,mp=/extra"), "not included in backups"),
                (("mp1: hdd2:vm-9901-disk-2,mp=/extra,backup=1", "mp1: /srv/shared,mp=/extra,backup=1"), "not included in backups"),
                (("onboot: 1", "onboot: 1\nunused0: hdd2:vm-9901-disk-7"), "detached disk"),
                (("onboot: 1", "onboot: 1\nprotection: 1"), "protected"),
                (("onboot: 1", "onboot: 1\ntemplate: 1"), "template"),
                (("onboot: 1", "onboot: 1\nlock: backup"), "locked"),
                (("lxc.signal.halt: SIGTERM\n", "lxc.signal.halt: SIGTERM\n\n[mine]\nsnaptime: 1\n"), "snapshots")):
            with self.subTest(words=words):
                self.conf_file.write_text(text)
                self.edit(*change)
                before = self.conf_file.read_text()
                op = self.delete()
                self.assertEqual(op.outcome, "untouched")
                self.assertIn(words, op.detail)
                self.assertEqual(self.conf_file.read_text(), before)
        self.conf_file.write_text(text)
        for path, answer in (("/cluster/ha/resources", [{"sid": "ct:9901"}]), ("/cluster/replication", [{"guest": 9901}])):
            with self.subTest(path=path):
                kept, self.api[path] = self.api[path], answer
                self.write_api()
                self.assert_untouched(self.delete())
                self.api[path] = kept
                self.write_api()
        self.assertEqual(self.calls("vzdump"), [])
        self.never_destroyed()

    def test_a_backup_that_fails_or_is_not_whole_stops_it(self):
        for fault in ("fails", "skips-mp1", "other-settings", "starts"):
            with self.subTest(fault=fault):
                self.setUp()
                self.fault(vzdump=fault)
                self.assert_untouched(self.delete())
                self.never_destroyed()

    @each_step(("check", "backup", "destroy"))
    def test_failure_or_kill_before_destroying_leaves_the_app(self, step):
        def fail(now):
            if now == step:
                raise RuntimeError("planned")
        self.assert_untouched(self.delete(fail))
        self.assert_untouched(self.recover(self.killed(step, reserve=self.reserve_delete)))
        self.never_destroyed()

    def test_a_cut_while_it_destroys_is_finished(self):
        for fault in ("half", "zombie"):
            with self.subTest(fault=fault):
                self.setUp()
                self.assert_gone(self.cut(destroy=fault))

    def test_a_cut_after_taking_the_lock_off_is_finished_too(self):
        self.fault(destroy="zombie")
        op = self.killed(reserve=self.reserve_delete)
        self.conf_file.write_text("meta: rtime=1798141156879,uid=4zv7p2z4prc2jvl6yaac\n")  # as Proxmox leaves it
        self.assert_gone(self.recover(op))

    def test_what_changed_after_the_backup_is_left_alone(self):
        for change in (lambda: self.edit("onboot: 0", "onboot: 0\nmp2: hdd2:vm-9901-disk-3,mp=/new,backup=1"),
                       lambda: (self.dir / "run/9901").touch()):
            self.setUp()
            self.fault(destroy="half")
            op = self.killed(reserve=self.reserve_delete)
            change()
            calls = len(self.calls("pct"))
            op = self.recover(op)
            self.assertEqual(op.outcome, "needs-attention")
            if "mp2" in self.conf_file.read_text():
                self.assertNotRegex("\n".join(e["text"] for e in op.events()), "(?m)^pct (destroy|restore)")
            self.assertNotIn("destroy", [c[1] for c in self.calls("pct")[calls:]])

    def test_a_snapshot_made_after_the_check_stops_it(self):
        def snapshot(step):
            if step == "destroy":
                self.conf_file.write_text(self.conf_file.read_text() + "\n[mine]\nsnaptime: 1\n")
        op = self.delete(snapshot)
        self.assertEqual(op.outcome, "untouched", op.detail)
        self.never_destroyed()

    def test_a_disk_that_is_gone_from_the_settings_too_is_not_resolved(self):
        self.fault(destroy="half")
        op = self.killed(reserve=self.reserve_delete)
        (self.dir / "vols/vm-9901-disk-0").mkdir(exist_ok=True)
        self.edit("mp0: hdd2:vm-9901-disk-1,mp=/data,backup=1,size=1G\n", "")
        op = self.recover(op)
        self.assertEqual(op.outcome, "needs-attention")
        with self.assertRaises(Busy):
            runner.work(self.host, op).clean_temporary()

    def test_an_app_listed_without_its_identity(self):
        self.app["uid"] = None
        self.write_app()
        op = runner.reserve_delete(self.host, VMID, {"name": "demo", "uid": None})
        runner.perform(self.host, op)
        self.assert_untouched(self.reload(op))
        self.assertEqual(self.calls("vzdump"), [])

    def test_locked_by_something_else_while_it_destroys(self):
        op = self.killed("destroy", reserve=self.reserve_delete)
        op.update(destroying=True, fingerprint=delete.fingerprint(self.conf()))
        self.edit("onboot: 0", "onboot: 0\nlock: backup")
        op = self.recover(op)
        self.assertEqual((op.outcome, self.conf().get("lock")), ("needs-attention", "backup"))
        self.never_destroyed()
        with self.assertRaises(Busy):
            runner.work(self.host, op).clean_temporary()
        self.edit("lock: backup\n", "")
        runner.work(self.host, op).clean_temporary()
        self.assertEqual(self.conf().get("onboot"), "1")
        self.assertTrue((self.dir / "etc/apps/9901.json").exists())

    def test_an_empty_shell_with_sections_is_not_one(self):
        self.assertTrue(delete.shell(parse("lock: destroyed\n")))
        for text in ("lock: destroyed\n\n[mine]\nrootfs: hdd2:vm-9901-disk-0\n", "lock: backup\n", "hostname: a\n"):
            self.assertFalse(delete.shell(parse(text)))

    def test_restored_by_hand_it_stays_listed(self):
        whole = self.conf_file.read_text()
        self.fault(destroy="half")
        op = self.killed(reserve=self.reserve_delete)
        self.fault(list="offline")
        op = self.recover(op)
        self.fault()
        for n in range(3):
            (self.dir / f"vols/vm-9901-disk-{n}").mkdir(exist_ok=True)
        self.conf_file.write_text(whole.replace("onboot: 1", "onboot: 0"))  # as the backup has it
        runner.work(self.host, op).clean_temporary()
        self.assertTrue((self.dir / "etc/apps/9901.json").exists())
        self.assertEqual(self.conf().get("onboot"), "1")

    def test_another_name_deletes_nothing(self):
        for wanted in ({"name": "other"}, {}, {"name": "demo"}, {"name": "demo", "uid": "another"}):
            with self.assertRaises(listing.Invalid):
                runner.reserve_delete(self.host, VMID, wanted)
        self.assertEqual(self.calls("vzdump"), [])

    def test_a_cut_after_destroying_forgets_the_app(self):
        self.assert_gone(self.recover(self.killed("cleanup", reserve=self.reserve_delete)))

    def test_proxmox_refuses(self):
        self.fault(destroy="refused")
        op = self.delete()
        self.assertEqual(op.outcome, "untouched", op.detail)
        self.assert_original(running=False)

    def test_disks_that_cannot_be_checked_need_a_person(self):
        self.fault(destroy="half")
        op = self.killed(reserve=self.reserve_delete)
        self.fault(list="offline")
        op = self.recover(op)
        self.assertEqual(op.outcome, "needs-attention")
        self.assertTrue(self.conf_file.exists())
        lines = [e["text"] for e in op.events()]
        at = next(n for n, line in enumerate(lines) if line.endswith("run on this host as root:"))
        self.assertEqual(lines[at + 1], f"oci-console finish {op.id}")
        self.assertNotRegex("\n".join(lines), "(?m)^pct ")
        self.fault()
        self.assertEqual(self.finish(op), (0, "deleted"))
        self.assert_gone(self.reload(op))
        self.assertEqual(self.finish(op)[0], 1)  # once

    def finish(self, op):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(["finish", op.id], self.host)
        return code, json.loads(out.getvalue()).get("outcome")

    def test_finishing_late_never_touches_another_container(self):
        self.fault(destroy="half")
        op = self.killed(reserve=self.reserve_delete)
        self.fault(list="offline")
        op = self.recover(op)
        self.fault()
        self.conf_file.write_text("hostname: other\nmeta: ctime=9,uid=other\nrootfs: hdd2:vm-9901-disk-0,size=1G\n")
        before, calls = self.conf_file.read_text(), len(self.calls("pct"))
        self.assertEqual(self.finish(op), (0, "needs-attention"))
        self.assertEqual(self.conf_file.read_text(), before)
        self.assertNotIn("destroy", [c[1] for c in self.calls("pct")[calls:]])
        runner.work(self.host, op).clean_temporary()
        op.update(resolved=True)
        self.assertEqual(self.finish(op)[0], 1)

    def test_only_a_deletion_that_was_cut_can_be_finished(self):
        op = self.reserve()
        op.finish("needs-attention", "x")
        self.assertEqual(self.finish(op)[0], 1)
        self.assertEqual(cli.VERBS["finish"][2], False)  # nor from the console

    def test_after_finishing_by_hand_resolve_forgets_the_app(self):
        self.fault(destroy="half")
        op = self.killed(reserve=self.reserve_delete)
        self.fault(list="offline")
        op = self.recover(op)
        self.fault()
        with self.assertRaises(Busy):  # still half deleted
            runner.work(self.host, op).clean_temporary()
        self.assertTrue((self.dir / "etc/apps/9901.json").exists())
        self.conf_file.unlink()
        self.assertEqual(runner.work(self.host, op).clean_temporary(), [])
        self.assertFalse((self.dir / "etc/apps/9901.json").exists())

    def test_another_container_with_the_number_is_never_touched(self):
        op = self.killed("cleanup", reserve=self.reserve_delete)
        self.conf_file.write_text("hostname: other\nmeta: ctime=9,uid=other\nrootfs: hdd2:vm-9901-disk-0,size=1G\n")
        before = self.conf_file.read_text()
        op = self.recover(op)
        self.assertEqual(op.outcome, "needs-attention")
        self.assertEqual(self.conf_file.read_text(), before)
        log = "\n".join(e["text"] for e in op.events())
        self.assertNotIn("pct destroy 9901 --purge", log)
        self.assertNotIn("pct restore", log)
        runner.work(self.host, op).clean_temporary()
        self.assertEqual(self.conf_file.read_text(), before)
        self.assertFalse((self.dir / "etc/apps/9901.json").exists())

    def test_says_which_disks_stayed(self):
        self.fault(destroy="leaves-disk")
        op = self.delete()
        self.assertEqual(op.outcome, "deleted")
        self.assertIn("Remove by hand: hdd2:vm-9901-disk-", op.detail)

    def test_an_app_with_an_unfinished_operation(self):
        first = self.reserve()
        first.finish("needs-attention", "x")
        self.assertEqual(self.delete().outcome, "untouched")
        self.never_destroyed()

    def test_the_number_can_be_used_again(self):
        self.delete()
        self.assertIsNone(self.host.conf(VMID))
        self.assertEqual(listing.candidates(self.host), [])
        self.assertIsNone(listing.was(self.host, VMID))

    def test_asking_twice_with_the_same_id_is_one_deletion(self):
        op = runner.reserve_delete(self.host, VMID, {"name": "demo", "uid": "original"}, "aaaaaaaaaa")
        self.assertEqual(runner.reserve_delete(self.host, VMID, {"name": "demo", "uid": "original"}, "aaaaaaaaaa").id, op.id)
        with self.assertRaises(Busy):
            runner.reserve_rollback(self.host, VMID, "pbs:backup/ct/9901/x", "aaaaaaaaaa")

    def test_no_secret_reaches_the_log(self):
        op = self.delete()
        self.assertNotIn("hunter22", json.dumps(op.events()))
