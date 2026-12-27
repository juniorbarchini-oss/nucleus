from oci_console import engine, image, ops, runner
from oci_console.engine import Work
from tests.fake_host import HostCase, each_step
from tests.test_failure import BEFORE_COMMIT, expected


class RecoverTest(HostCase):
    @each_step(BEFORE_COMMIT)
    def test_kill_at_every_step_then_recover(self, step):
        op = self.recover(self.killed(step))
        self.assertEqual(op.outcome, expected(step))
        self.assert_original()
        self.assert_clean()

    def test_kill_after_the_point_of_no_return_only_cleans_up(self):
        for step in Work.steps[Work.steps.index("cleanup"):]:
            op = self.recover(self.killed(step))
            self.assertEqual(op.outcome, "updated")
            self.assertEqual(self.file("app"), "program 2")
            self.assertEqual(self.conf().get("onboot"), "1")
            self.assert_clean()

    @each_step(("settle", "restore_onboot", "clean"))
    def test_power_cut_after_commit_starts_the_new_version(self, inside):
        op = self.killed(inside=inside)
        (self.dir / "run/9901").unlink()
        op = self.recover(op)
        self.assertEqual((op.outcome, self.running(), self.conf().get("onboot")), ("updated", True, "1"))
        self.assertEqual(self.file("app"), "program 2")
        self.assertEqual(image.installed(self.host.state, 9901)["tag"], "2")
        self.assert_clean()

    def test_new_version_that_does_not_come_back_after_commit_needs_attention(self):
        op = self.killed(inside="settle")
        (self.dir / "run/9901").unlink()
        (self.dir / "vols/vm-9901-disk-0/.behaviour").write_text('{"crash": true}')
        op = self.recover(op)
        self.assertEqual(op.outcome, "needs-attention")
        self.assertIn(f"ocic-{op.id}", self.conf().sections)
        self.assertEqual([c for c in self.calls("pct") if c[1] == "rollback"], [])

    def test_sync_that_copied_only_a_part(self):
        self.fault(rsync="part")
        op = self.killed()
        self.assertEqual((self.file("app"), self.file("lib/old")), ("program 2", "old"))
        self.assertEqual(self.recover(op).outcome, "rolled-back")
        self.assert_original()

    def test_a_replaced_container_is_never_touched(self):
        for step in ("backup", "sync", "cleanup"):
            with self.subTest(step=step):
                self.setUp()
                op = self.killed(step)
                self.edit("uid=original", "uid=somebody-else")
                before, calls = self.conf_file.read_text(), len(self.calls())
                self.assertEqual(self.recover(op).outcome, "needs-attention")
                self.assertEqual(self.conf_file.read_text(), before)
                changed = [c for c in self.calls()[calls:] if c[0] in ("pct", "pvesh") and "9901" in c[:4]
                           and c[1] not in ("status",)]
                self.assertEqual(changed, [])

    def test_settings_reserved_are_the_ones_used(self):
        op = self.reserve()
        self.app["stage_storage"] = "other"
        self.write_app()
        runner.perform(self.host, op)
        self.assertEqual(self.reload(op).outcome, "untouched")

    def test_recovery_waits_for_the_next_boot_while_the_host_shuts_down(self):
        op = self.killed("sync")
        self.fault(system="stopping")
        self.assertIsNone(self.recover(op).outcome)

    def test_recover_can_be_limited_to_one_operation(self):
        op = self.killed("sync")
        self.assertEqual(runner.recover(self.host, "aaaaaaaaaa"), [])
        self.assertEqual([o.id for o in runner.recover(self.host, op.id)], [op.id])

    def test_kill_at_commit_goes_back(self):
        self.assertEqual(self.recover(self.killed("commit")).outcome, "rolled-back")
        self.assert_original()

    def test_kill_in_the_middle_of_the_snapshot(self):
        self.fault(snapshot="kill")
        self.assertEqual(self.recover(self.killed()).outcome, "untouched")
        self.assert_original()
        self.assert_clean()

    def test_kill_in_the_middle_of_the_sync(self):
        self.fault(rsync="kill")
        op = self.killed()
        self.assertEqual(self.conf().get("lock"), "mounted")
        self.assertEqual(self.conf().get("onboot"), "0")
        self.assertEqual(self.recover(op).outcome, "rolled-back")
        self.assert_original()
        self.assert_clean()

    def test_leftover_mount_lock_after_reboot_is_cleared(self):
        self.fault(rsync="kill")
        op = self.killed()
        self.reboot()
        self.assertEqual(self.recover(op).outcome, "rolled-back")
        self.assert_original()
        self.assert_clean()

    def reboot(self):
        for link in (self.dir / "lxc").glob("*/rootfs"):
            link.unlink()
        root = self.dir / "vols/vm-9901-disk-0"
        for under in root.glob("*.under"):
            target = root / under.name.removesuffix(".under")
            target.unlink()
            under.rename(target)

    def test_an_app_that_is_still_mounted_is_not_unlocked(self):
        self.fault(rsync="kill")
        op = self.killed()
        self.fault(unmount="busy")
        self.assertEqual(self.recover(op).outcome, "needs-attention")
        self.assertEqual(self.conf().get("lock"), "mounted")
        self.assertEqual([c for c in self.calls("pct") if c[1] in ("unlock", "rollback")], [])

    def test_a_return_cut_short_is_not_repeated_even_without_its_lock(self):
        self.fault(rsync="fails", rollback="kill")
        op = self.killed()
        self.edit("lock: rollback\n", "")
        self.assertEqual(self.recover(op).outcome, "needs-attention")
        self.assertEqual(len([c for c in self.calls("pct") if c[1] == "rollback"]), 1)

    def test_a_lock_that_is_not_ours_needs_attention(self):
        op = self.killed("sync")
        self.edit("tags: oci", "tags: oci\nlock: migrate")
        self.assertEqual(self.recover(op).outcome, "needs-attention")
        self.assertEqual(self.conf().get("lock"), "migrate")

    def test_kill_during_rollback_needs_attention_and_keeps_everything(self):
        self.fault(rsync="fails", rollback="kill")
        op = self.recover(self.killed())
        self.assertEqual(op.outcome, "needs-attention")
        self.assertEqual(self.conf().get("onboot"), "0")
        self.assertIn(f"ocic-{op.id}", self.conf().sections)
        self.assertEqual(len(self.stages()), 1)
        self.assertEqual(len([c for c in self.calls("pct") if c[1] == "rollback"]), 1)

    def test_recover_skips_an_operation_that_is_still_running(self):
        op = self.killed("sync")
        (self.dir / "units" / runner.unit(op.id)).write_text("active")
        self.assertIsNone(self.recover(op).outcome)
        (self.dir / "units" / runner.unit(op.id)).unlink()
        with ops.lock(self.host.state):
            self.assertEqual(runner.recover(self.host), [])
        self.assertIsNone(self.reload(op).outcome)

    def test_recovery_from_the_unit_that_is_closing(self):
        op = self.killed("sync")
        (self.dir / "units" / runner.unit(op.id)).write_text("deactivating")
        self.assertEqual(self.recover(op).outcome, "rolled-back")

    def test_failed_boot_recovery_leaves_the_app_off_with_onboot_zero(self):
        op = self.killed("health")
        (self.dir / "run/9901").unlink()
        self.fault(rollback="refused")
        self.assertEqual(self.recover(op).outcome, "needs-attention")
        self.assertEqual(self.conf().get("onboot"), "0")
        self.assertFalse(self.running())

    def test_app_started_by_hand_during_an_operation_needs_attention(self):
        op = self.killed("configure")
        (self.dir / "run/9901").touch()
        self.assertEqual(self.recover(op).outcome, "needs-attention")
        self.assertTrue(self.running())

    def test_finished_operations_are_left_alone(self):
        op = self.fail_at("sync")
        self.assertEqual(runner.recover(self.host), [])
        self.assertEqual(self.reload(op).outcome, "rolled-back")

    def test_one_that_cannot_be_recovered_does_not_stop_the_others(self):
        lost = ops.Operation.create(self.host.state, 9902, "update", {"tag": "2", "stopped": True})
        op = self.killed("sync")
        runner.recover(self.host)
        self.assertEqual(self.reload(lost).outcome, "needs-attention")
        self.assertEqual(self.reload(op).outcome, "rolled-back")

    def test_reserved_but_never_started(self):
        op = self.reserve()
        self.assertEqual(self.recover(op).outcome, "untouched")
        self.assert_original()
