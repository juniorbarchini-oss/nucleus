import contextlib
import io
import json

from oci_console import cli
from tests.fake_host import VMID as NUMBER
from tests.fake_host import HostCase

ID, VMID = "abcdefghij", str(NUMBER)


class AnswersTest(HostCase):
    def ask(self, *args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = cli.main(list(args), self.host)
        return code, json.loads(out.getvalue())

    def test_apps_tell_how_they_are_checked_and_what_runs(self):
        (app,) = self.ask("apps")[1]["apps"]
        self.assertEqual((app["health"], app["ephemeral"]), (self.host.app(VMID)["health"], []))
        self.ask("update", VMID, "2", self.images["2"].digest, ID)
        (app,) = self.ask("apps")[1]["apps"]
        self.assertEqual({k: app["operation"][k] for k in ("id", "kind", "outcome")}, {"id": ID, "kind": "update", "outcome": None})

    def test_operations_are_listed_newest_first_without_their_input(self):
        self.assertEqual(self.ask("operations"), (0, {"operations": []}))
        first = self.update()
        self.ask("update", VMID, "1", self.images["1"].digest, ID)
        found = self.ask("operations")[1]["operations"]
        self.assertEqual([op["id"] for op in found], [ID, first.id])
        self.assertEqual(set(found[0]), {"id", "kind", "vmid", "name", "tag", "created", "step", "outcome", "detail", "resolved"})

    def test_events_can_be_read_without_waiting(self):
        op = self.update()
        everything = self.ask("events", op.id)[1]["events"]
        self.assertEqual(everything[-1]["kind"], "end")
        self.assertEqual(self.ask("events", op.id, "3")[1]["events"], everything[2:])

    def test_latest_backup_of_each_app(self):
        self.assertEqual(self.ask("latest"), (0, {"latest": {}}))
        self.update()
        newest = self.ask("latest")[1]["latest"][VMID]
        self.assertRegex(newest, r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        (backup,) = self.ask("backups", VMID)[1]["backups"]
        self.assertEqual(backup["time"], newest)

    def test_time_of_a_backup(self):
        self.assertEqual(cli.taken("pbs:backup/ct/9901/2026-12-23T21:41:40Z"), "2026-12-23T21:41:40Z")
        self.assertRegex(cli.taken("local:backup/vzdump-lxc-9901-2026_12_23-21_41_40.tar.zst"), r"^2026-12-2\dT\d\d:41:40Z$")
        self.assertIsNone(cli.taken("local:backup/other.tar"))

    def test_the_containers_it_may_touch(self):
        self.assertIsNone(self.ask("apps")[1]["only"])
        (self.dir / "etc/only").write_text("9900-9999\n202\n")
        self.assertEqual(self.ask("apps")[1]["only"], "9900-9999 202")
