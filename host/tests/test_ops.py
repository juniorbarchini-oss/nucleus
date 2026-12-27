import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from oci_console import ops

HOST = Path(__file__).resolve().parents[1]


class OpsTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name) / "state"

    def new(self, **data):
        return ops.Operation.create(self.root, 9901, "update", data)

    def test_id_fits_in_a_snapshot_name(self):
        op = self.new()
        self.assertRegex(op.id, r"^[a-z2-7]{10}$")

    def test_step_is_on_disk_before_it_returns(self):
        op = self.new(tag="2")
        op.step("backup")
        again = ops.Operation.load(self.root, op.id)
        self.assertEqual((again.step_name, again.vmid, again.data["tag"]), ("backup", 9901, "2"))
        self.assertEqual(op.events()[-1]["step"], "backup")

    def test_events_are_numbered_and_typed(self):
        op = self.new()
        op.step("image")
        op.line("copying")
        op.finish("updated", "Now on 2")
        self.assertEqual([(e["n"], e["kind"]) for e in op.events()], [(1, "step"), (2, "line"), (3, "end")])
        self.assertEqual([e["n"] for e in op.events(start=2)], [2, 3])

    def test_numbers_continue_after_a_reload(self):
        op = self.new()
        op.step("image")
        again = ops.Operation.load(self.root, op.id)
        again.line("x")
        self.assertEqual(again.events()[-1]["n"], 2)

    def test_truncated_temporary_journal_keeps_the_last_good_one(self):
        op = self.new()
        op.step("sync")
        (op.folder / "journal.json.tmp").write_text('{"id":')
        self.assertEqual(ops.Operation.load(self.root, op.id).step_name, "sync")

    def test_an_incomplete_last_event_is_ignored_and_a_broken_middle_one_is_reported(self):
        op = self.new()
        op.step("image")
        log = op.folder / "events.jsonl"
        good = log.read_text()
        log.write_text(good + '{"n":2,"te')
        self.assertEqual(len(op.events()), 1)
        again = ops.Operation.load(self.root, op.id)
        again.line("after the cut")
        self.assertEqual(again.events()[-1]["text"], "after the cut")
        log.write_text("garbage\n" + good)
        self.assertEqual(op.events()[0]["text"], "[unreadable event]")

    def test_state_modes_are_700_and_600(self):
        op = self.new()
        op.step("image")
        for folder in (self.root, op.folder):
            self.assertEqual(folder.stat().st_mode & 0o777, 0o700)
        for name in ("journal.json", "events.jsonl"):
            self.assertEqual((op.folder / name).stat().st_mode & 0o777, 0o600)

    def test_unfinished_lists_open_and_needs_attention(self):
        done, open_, stuck = self.new(), self.new(), self.new()
        done.finish("updated", "")
        stuck.finish("needs-attention", "")
        self.assertEqual({o.id for o in ops.unfinished(self.root)}, {open_.id, stuck.id})

    def test_a_resolved_operation_no_longer_blocks(self):
        op = self.new()
        op.finish("needs-attention", "")
        op.update(resolved=True)
        self.assertEqual(ops.unfinished(self.root), [])

    def test_unknown_or_unsafe_id_is_refused(self):
        for bad in ("../../etc", "aaaaaaaaaa", ""):
            with self.assertRaises(ops.NotFound):
                ops.Operation.load(self.root, bad)

    def test_two_processes_cannot_hold_the_lock(self):
        code = ("import sys;from oci_console import ops\n"
                "try:\n  with ops.lock(sys.argv[1]): print('got it')\n"
                "except ops.Busy: print('busy')")
        def other():
            return subprocess.run([sys.executable, "-c", code, str(self.root)], cwd=HOST,
                                  capture_output=True, text=True, timeout=10).stdout.strip()
        with ops.lock(self.root):
            self.assertEqual(other(), "busy")
        self.assertEqual(other(), "got it")

    def test_journal_is_plain_json(self):
        op = self.new(tag="2")
        self.assertEqual(json.loads((op.folder / "journal.json").read_text())["data"], {"tag": "2"})
