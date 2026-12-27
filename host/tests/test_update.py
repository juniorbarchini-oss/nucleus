import os

from oci_console import engine, image
from oci_console.engine import Work
from tests.fake_host import VMID, HostCase


class UpdateTest(HostCase):
    def test_steps_run_in_order_and_end_updated(self):
        op = self.update()
        self.assertEqual((op.outcome, op.detail), ("updated", "demo is now on 2."))
        self.assertEqual([e["step"] for e in op.events() if e["kind"] == "step"], list(Work.steps))
        self.assertEqual((self.file("app"), self.file("lib/new")), ("program 2", "new"))
        self.assertTrue(self.running())
        self.assert_clean()
        self.assertEqual(image.installed(self.host.state, VMID)["tag"], "2")

    def test_reasons_read_as_sentences(self):
        self.fault(vzdump="fails")
        self.assertRegex(self.update().detail, r"refused\.$")

    def test_original_container_is_never_destroyed(self):
        self.update()
        destroyed = [c[2] for c in self.calls("pct") if c[1] == "destroy"]
        self.assertEqual(len(destroyed), 1)
        self.assertNotEqual(destroyed[0], str(VMID))

    def test_data_network_and_user_variables_survive(self):
        before = self.conf()
        self.update()
        after = self.conf()
        self.assertEqual((self.file("db", 1), self.file("db", 2)), ("original", "extra original"))
        for key in ("net0", "mp0", "mp1", "rootfs", "meta", "onboot", "lxc.init.cwd", "lxc.signal.halt"):
            self.assertEqual(after.get(key), before.get(key), key)
        self.assertEqual(after.env(), {"APP_VERSION": "2", "PORT": "9000", "SECRET": "hunter22"})

    def test_files_removed_by_the_new_image_are_gone(self):
        self.update()
        self.assertIsNone(self.file("lib/old"))

    def test_same_size_and_date_but_different_content_is_copied(self):
        """Reproducible images give every file the same date, so rsync must compare content."""
        self.assertEqual(len("program 1"), len("program 2"))
        self.update()
        self.assertEqual(self.file("app"), "program 2")

    def test_app_that_was_off_ends_off(self):
        (self.dir / "run/9901").unlink()
        self.assertEqual(self.update().outcome, "updated")
        self.assertFalse(self.running())
        self.assertEqual(self.file("app"), "program 2")

    def test_onboot_is_zero_from_backup_to_commit_and_then_restored(self):
        for original in ("onboot: 1\n", "onboot: 0\n", ""):
            with self.subTest(original=original):
                self.setUp()
                self.edit("onboot: 1\n", original)
                wanted, seen = self.conf().get("onboot"), {}
                self.update(before=lambda step: seen.__setitem__(step, self.conf().get("onboot")))
                self.assertEqual({seen[s] for s in Work.steps[Work.steps.index("snapshot"):Work.steps.index("commit") + 1]}, {"0"})
                self.assertEqual(self.conf().get("onboot"), wanted)

    def test_backup_is_protected_and_the_previous_one_released(self):
        first = self.update()
        self.publish("3", {"/app": "program 3"}, Env=["APP_VERSION=3"])
        second = self.update("3")
        self.assertEqual([self.protected(first), self.protected(second)], ["0", "1"])

    def test_backup_names_of_both_kinds_of_storage(self):
        for line, name in (
                ("INFO: creating Proxmox Backup Server archive 'ct/9901/2026-12-23T21:41:40Z'", "ct/9901/2026-12-23T21:41:40Z"),
                ("INFO: creating vzdump archive '/mnt/x/dump/vzdump-lxc-9901-2026_12_23-18_41_40.tar.zst'",
                 "vzdump-lxc-9901-2026_12_23-18_41_40.tar.zst"), ("INFO: nothing", None)):
            self.assertEqual(engine.backup_name(line), name)

    def protected(self, op):
        return (self.dir / "backups" / op.data["backup"].split("/")[-1].replace(":", "_") / "protected").read_text()

    def test_backup_is_taken_with_the_app_stopped(self):
        self.update()
        calls = [c[:2] if c[0] == "pct" else c[:1] for c in self.calls() if c[0] in ("pct", "vzdump")]
        self.assertLess(calls.index(["pct", "shutdown"]), calls.index(["vzdump"]))

    def test_literal_exclusions(self):
        self.assertEqual(engine.exclusion("/data"), "--exclude=/data")
        self.assertEqual(engine.exclusion("/data [1]/"), r"--exclude=/data \[1]")
        self.assertEqual(engine.exclusion("/a*b\\c"), r"--exclude=/a\*b\\c")
        self.assertEqual(engine.exclusion("/a\\c"), "--exclude=/a\\c")

    def test_real_rsync_respects_odd_folder_names(self):
        for folder, sibling in (("/data [1]", "data 1"), ("/data", "data2"), ("/a*b", "axb")):
            with self.subTest(folder=folder):
                self.setUp()
                self.edit("mp=/data,", f"mp={folder},")
                self.app["data_paths"] = [folder]
                self.write_app()
                volumes = {folder: {}}
                self.publish("1", {"/app": "program 1"}, Env=["APP_VERSION=1", "PORT=8080"], Volumes=volumes)
                self.publish("2", {"/app": "program 2", f"/{sibling}/f": "new"},
                             Env=["APP_VERSION=2", "PORT=8080"], Volumes=volumes)
                image.record(self.host.state, VMID, "1", self.images["1"].digest, self.defaults("1"))
                root = self.dir / "vols/vm-9901-disk-0"
                (root / folder[1:]).mkdir(exist_ok=True)
                (root / sibling).mkdir()
                (root / sibling / "stale").write_text("x")
                self.assertEqual(self.update().outcome, "updated")
                self.assertEqual(self.file("db", 1), "original")
                self.assertEqual((self.file(f"{sibling}/f"), self.file(f"{sibling}/stale")), ("new", None))

    def test_missing_data_mount_stops_before_rsync(self):
        self.fault(mount="no-data")
        self.assertEqual(self.update().outcome, "rolled-back")
        self.assertEqual(self.calls("rsync"), [])
        self.assert_original()

    def test_flush_error_is_a_failure(self):
        self.fault(sync="fails")
        self.assertEqual(self.update().outcome, "rolled-back")
        self.assert_original()

    def test_stage_with_a_foreign_description_is_not_destroyed(self):
        def before(step):
            if step == "cleanup":
                file = self.dir / "pve/lxc" / f"{self.stages()[0]}.conf"
                file.write_text(file.read_text().replace("oci-console", "someone else"))
        op = self.update(before=before)
        self.assertEqual(op.outcome, "updated")
        self.assertEqual(len(self.stages()), 1)
        self.assertIn(self.stages()[0], op.detail)

    def test_same_digest_ends_untouched_without_stopping(self):
        op = self.update("1")
        self.assertEqual(op.outcome, "untouched")
        self.assertNotIn("shutdown", [c[1] for c in self.calls("pct")])

    def test_problems_end_untouched_with_every_reason(self):
        self.edit("tags: oci", "tags: web\nhookscript: local:x")
        op = self.update()
        self.assertEqual(op.outcome, "untouched")
        text = " ".join(e["text"] for e in op.events())
        self.assertIn("'oci' tag", text)
        self.assertIn("hook script", text)

    def test_app_that_does_not_stop_is_left_running(self):
        self.fault(shutdown="ignored")
        self.assertEqual(self.update().outcome, "untouched")
        self.assert_original()
        self.assertNotIn("stop", [c[1] for c in self.calls("pct")])

    def test_configuration_changed_by_someone_during_the_update(self):
        def before(step):
            if step == "backup":
                self.edit("memory: 128", "memory: 256")
        self.assertEqual(self.update(before=before).outcome, "untouched")
        self.assertEqual(self.conf().get("memory"), "256")

    def test_image_that_resolves_its_user_to_another_number(self):
        self.edit("lxc.init.cwd: /", "lxc.init.cwd: /\nlxc.init.uid: 1000")
        op = self.update()
        self.assertEqual(op.outcome, "untouched")
        self.assertIn("user", op.detail)
        self.assert_clean()

    def test_values_proxmox_cannot_store_are_refused_before_stopping(self):
        self.publish("3", {"/app": "program 3"}, Env=["BAD=two\nlines"])
        op = self.update("3")
        self.assertEqual(op.outcome, "untouched")
        self.assertIn("BAD", op.detail)
        self.assertNotIn("shutdown", [c[1] for c in self.calls("pct")])

    def test_archive_can_be_read_from_inside_the_container_user_range(self):
        modes = {}

        def before(step):
            if step == "stage":
                file, = (self.dir / "cache").iterdir()
                modes["archive"] = file.stat().st_mode & 0o777
        self.addCleanup(os.umask, os.umask(0o077))
        self.update(before=before)
        self.assertEqual(modes, {"archive": 0o644})
