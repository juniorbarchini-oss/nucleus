"""Cases found in the review of stage 1."""
import contextlib
import io
import json
import unittest.mock

from oci_console import check, cli, image, listing, ops, runner
from oci_console.host import NotListed
from tests.fake_host import VMID, HostCase

ID = "abcdefghij"
WANTED = {"backup_storage": "pbs", "stage_storage": "hdd2", "health": {"type": "running"}}


class IdentityTest(HostCase):
    def listed_again(self):
        (self.host.etc / f"apps/{VMID}.json").unlink()
        listing.enroll(self.host, VMID, {**WANTED, "image": self.app["image"], "tag": "1", "digest": self.images["1"].digest})

    def replace(self, old, new):
        path = self.host.pve / f"lxc/{VMID}.conf"
        path.write_text(path.read_text().replace(old, new))

    def test_a_number_reused_by_another_container_is_no_longer_the_app(self):
        self.listed_again()
        self.assertEqual(self.host.app(VMID)["uid"], "original")
        self.replace("uid=original", "uid=another")
        with self.assertRaisesRegex(NotListed, "another container"):
            self.host.app(VMID)
        self.assertIn(VMID, [c["vmid"] for c in listing.candidates(self.host)])  # it can be adopted anew

    def test_the_same_container_restored_by_hand_still_is(self):
        self.listed_again()
        self.replace("ctime=1,", "ctime=1,rtime=5,")
        self.assertEqual(self.host.app(VMID)["vmid"], VMID)

    def test_backups_from_before_a_restore_by_hand_still_serve(self):
        self.assertEqual(self.update().outcome, "updated")
        self.replace("ctime=1,", "ctime=1,rtime=5,")
        (backup,) = image.backups(self.host.state, VMID)
        op = runner.reserve_rollback(self.host, VMID, backup["volid"])
        runner.perform(self.host, op)
        self.assertEqual(op.outcome, "restored", op.detail)

    def test_a_health_check_of_an_old_address_prevents_changes(self):
        path = self.host.etc / f"apps/{VMID}.json"
        app = json.loads(path.read_text())
        app["health"] = {"type": "tcp", "host": "192.0.2.77", "port": 80}
        path.write_text(json.dumps(app))
        found = check.preflight(self.host, app, image.look(app["image"], self.images["2"].digest))
        self.assertIn("health-address", [p.code for p in found])


class RequestAgainTest(HostCase):
    def ask(self, *args):
        with contextlib.redirect_stdout(io.StringIO()) as out:
            code = cli.main(list(map(str, args)), self.host)
        return code, json.loads(out.getvalue())

    def test_a_request_cut_before_it_started_starts_when_repeated(self):
        with unittest.mock.patch.object(cli, "run", side_effect=KeyboardInterrupt), self.assertRaises(KeyboardInterrupt):
            self.ask("update", VMID, "2", self.images["2"].digest, ID)
        self.assertEqual(self.calls("systemd-run"), [])
        self.assertEqual(self.ask("update", VMID, "2", self.images["2"].digest, ID), (0, {"operation": ID}))
        self.assertEqual(len(self.calls("systemd-run")), 1)

    def test_the_same_id_with_other_values_is_refused(self):
        wanted = {"revision": self.host.conf(VMID).digest, "set": {"PORT": "1"}, "remove": []}
        op = runner.reserve_variables(self.host, VMID, wanted, ID)
        runner.reserve_variables(self.host, VMID, wanted, ID)
        with self.assertRaises(ops.Busy):
            runner.reserve_variables(self.host, VMID, {**wanted, "set": {"PORT": "2"}}, ID)
        self.assertEqual(op.input(), wanted)

    def test_an_id_in_use_for_something_else_is_refused(self):
        self.ask("update", VMID, "2", self.images["2"].digest, ID)
        code, answer = self.ask("update", VMID, "1", self.images["1"].digest, ID)
        self.assertEqual(code, 1, answer)
