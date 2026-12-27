from oci_console.engine import Work
from oci_console.run import StillRunning
from tests.fake_host import HostCase, each_step

BEFORE_COMMIT = Work.steps[:Work.steps.index("commit")]


def expected(step):
    return "untouched" if Work.steps.index(step) <= Work.steps.index("snapshot") else "rolled-back"


class FailureTest(HostCase):
    @each_step(BEFORE_COMMIT)
    def test_failure_at_every_step(self, step):
        op = self.fail_at(step)
        self.assertEqual(op.outcome, expected(step))
        self.assertIn("planned failure", op.detail)
        self.assert_original()
        self.assert_clean()

    def test_data_migrated_by_the_new_version_is_reverted(self):
        self.publish("3", {"/app": "program 3"}, {"write": {"/data/db": "migrated"}, "crash": True}, Env=["APP_VERSION=3"])
        op = self.update("3")
        self.assertEqual(op.outcome, "rolled-back")
        self.assert_original()

    def test_backup_without_mp1_ends_untouched_and_running(self):
        self.fault(vzdump="skips-mp1")
        op = self.update()
        self.assertEqual(op.outcome, "untouched")
        self.assertIn("mp1", op.detail)
        self.assert_original()

    def test_backup_with_other_settings_ends_untouched(self):
        self.fault(vzdump="other-settings")
        op = self.update()
        self.assertEqual(op.outcome, "untouched")
        self.assertIn("different configuration", op.detail)
        self.assert_original()

    def test_an_app_that_is_running_after_its_backup_ends_untouched(self):
        self.fault(vzdump="starts")
        self.assertEqual(self.update().outcome, "untouched")
        self.assertEqual([c for c in self.calls("pct") if c[1] == "snapshot"], [])
        self.assert_original()

    def test_nothing_is_touched_while_a_task_may_still_be_working(self):
        def before(step):
            if step == "sync":
                before.calls = len(self.calls())
                raise StillRunning("A Proxmox task could not be stopped.")
        op = self.update(before=before)
        self.assertEqual(op.outcome, "needs-attention")
        self.assertEqual(self.calls()[before.calls:], [])
        self.assertIn(f"ocic-{op.id}", self.conf().sections)

    def test_files_are_never_copied_from_a_container_that_is_not_ours(self):
        def before(step):
            if step == "sync":
                file = self.dir / "pve/lxc" / f"{self.stages()[0]}.conf"
                file.write_text(file.read_text().replace("oci-console", "someone else"))
        self.assertEqual(self.update(before=before).outcome, "rolled-back")
        self.assertEqual(self.calls("rsync"), [])
        self.assertEqual(len(self.stages()), 1)
        self.assert_original()

    def test_failed_backup_ends_untouched(self):
        self.fault(vzdump="fails")
        self.assertEqual(self.update().outcome, "untouched")
        self.assert_original()

    def test_failed_rollback_deletes_nothing_and_needs_attention(self):
        self.fault(rsync="fails", rollback="refused")
        self.assert_kept(self.update())

    def test_failure_between_two_volumes_of_a_rollback_needs_attention(self):
        self.fault(rsync="fails", rollback="half")
        self.assert_kept(self.update())

    def assert_kept(self, op):
        self.assertEqual(op.outcome, "needs-attention")
        self.assertEqual(self.conf().get("onboot"), "0")
        self.assertFalse(self.running())
        self.assertEqual(len(self.stages()), 1)
        self.assertIn(f"ocic-{op.id}", self.conf().sections)
        text = "\n".join(e["text"] for e in op.events())
        self.assertIn(f"pct restore 9901 {op.data['backup']} --force 1", text)
        self.assertIn("pct set 9901 --onboot 1", text)

    def test_partial_snapshot_ends_untouched(self):
        self.fault(snapshot="half")
        self.assertEqual(self.update().outcome, "untouched")
        self.assert_original()
        self.assert_clean()

    def test_failure_during_cleanup_keeps_the_new_version(self):
        self.fault(delsnapshot=True)
        op = self.update()
        self.assertEqual(op.outcome, "updated")
        self.assertIn(f"ocic-{op.id}", op.detail)
        self.assertEqual(self.file("app"), "program 2")
        self.assertEqual(self.conf().get("onboot"), "1")

    def test_app_that_was_off_is_off_after_rollback(self):
        (self.dir / "run/9901").unlink()
        self.assertEqual(self.fail_at("health").outcome, "rolled-back")
        self.assert_original(running=False)

    def break_old_version(self):
        (self.dir / "vols/vm-9901-disk-0/.behaviour").write_text('{"crash": true}')

    def test_old_version_that_no_longer_starts_needs_attention(self):
        for step in ("backup", "health"):
            with self.subTest(step=step):
                self.setUp()

                def before(now):
                    if now == "backup":
                        self.break_old_version()
                    if now == step:
                        raise RuntimeError("planned")
                self.assertEqual(self.update(before=before).outcome, "needs-attention")

    def test_app_that_does_not_answer_beforehand_is_not_updated(self):
        self.app["health"].update(type="tcp", host="127.0.0.10", port=1, timeout=1)
        self.write_app()
        op = self.update()
        self.assertEqual(op.outcome, "untouched")
        self.assertIn("before the update", op.detail)
        self.assertNotIn("shutdown", [c[1] for c in self.calls("pct")])

    def test_app_that_stops_later_than_asked_is_still_updated(self):
        self.fault(shutdown="late")
        self.assertEqual(self.update().outcome, "updated")

    def test_snapshot_half_deleted_never_leaves_the_app_locked_and_called_good(self):
        def before(step):
            if step == "cleanup":
                self.fault(**{"half-delete": True})
        op = self.update(before=before)
        self.assertEqual(op.outcome, "needs-attention")
        self.assertIn("locked", op.detail)
        self.assertEqual(self.file("app"), "program 2")

    def test_restore_commands_name_every_disk_and_its_storage(self):
        self.fault(rsync="fails", rollback="half")
        op = self.update()
        text = "\n".join(e["text"] for e in op.events())
        self.assertIn("--rootfs hdd2:1 --mp0 hdd2:1,mp=/data,backup=1 --mp1 hdd2:1,mp=/extra,backup=1", text)
        self.assertIn("may be missing", text)

    def test_backup_of_a_failed_update_is_released(self):
        op = self.fail_at("health")
        folder = self.dir / "backups" / op.data["backup"].split("/")[-1].replace(":", "_")
        self.assertEqual((folder / "protected").read_text(), "0")

    def test_no_secret_reaches_events_journal_or_errors(self):
        for step in ("configure", "health"):
            with self.subTest(step=step):
                self.setUp()

                def before(now):
                    if now == step:
                        raise RuntimeError("the value is hunter22")
                op = self.update(before=before)
                for file in op.folder.iterdir():
                    self.assertNotIn("hunter22", file.read_text())
        self.assertNotIn("hunter22", str(self.calls()))
