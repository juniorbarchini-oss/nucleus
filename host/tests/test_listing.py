import contextlib
import hashlib
import io
import json
import os
import stat
import unittest.mock

from oci_console import cli, image, listing, ops
from oci_console.host import NotListed
from tests.fake_host import CONF, REPO, VMID, HostCase

URL = "http://127.0.0.10:9000/"


class ListingTest(HostCase):
    def setUp(self):
        super().setUp()
        self.app_file = self.dir / "etc/apps/9901.json"
        self.app_file.unlink()

    def wanted(self, **changes):
        return {"image": REPO, "tag": "1", "digest": self.images["1"].digest, "backup_storage": "pbs",
                "stage_storage": "hdd2", "health": {"type": "http", "url": URL}, **changes}

    def refused(self, error=listing.Invalid, vmid=VMID, **changes):
        with self.assertRaises(error) as caught:
            listing.enroll(self.host, vmid, self.wanted(**changes))
        self.assertFalse(self.app_file.exists())
        return str(caught.exception)

    def remote(self, command, stdin=""):
        out = io.StringIO()
        with unittest.mock.patch.dict(os.environ, SSH_ORIGINAL_COMMAND=command), \
                unittest.mock.patch("sys.stdin", io.TextIOWrapper(io.BytesIO(stdin.encode()))), \
                contextlib.redirect_stdout(out):
            code = cli.main(["remote"], self.host)
        return code, json.loads(out.getvalue())

    def test_only_oci_tagged_containers_are_candidates(self):
        (self.dir / "pve/lxc/9902.conf").write_text(CONF.replace("tags: oci", "tags: web"))
        (self.dir / "pve/lxc/9903.conf").write_text(CONF.replace("tags: oci", "tags: web;oci"))
        found = listing.candidates(self.host)
        self.assertEqual([c["vmid"] for c in found], [VMID, 9903])
        self.assertEqual(found[0], {"vmid": VMID, "name": "demo", "ip": "127.0.0.10",
                                    "data_paths": ["/data", "/extra"], "allowed": True})

    def test_a_listed_app_and_a_temporary_container_are_not_candidates(self):
        self.write_app()
        (self.dir / "pve/lxc/9902.conf").write_text(CONF.replace("#Demo app", "#oci-console abcdefghij"))
        self.assertEqual(listing.candidates(self.host), [])

    def terminal(self):
        self.write_app()
        return self.remote(f"terminal {VMID}")

    def test_the_terminal_opens_a_shell_from_then_on(self):
        self.edit("hostname:", "cmode: console\nhostname:")
        with unittest.mock.patch("oci_console.listing.leave_console") as leave:
            self.assertEqual(self.terminal(), (0, {"vmid": VMID, "shell": True}))
            self.assertEqual(self.host.conf(VMID).get("cmode"), "shell")
            digest = self.host.conf(VMID).digest
            self.assertEqual(self.terminal()[0], 0)
            leave.assert_called_once_with(VMID)  # an open shell is never cut
        self.assertEqual(self.host.conf(VMID).digest, digest)

    def test_no_terminal_without_a_shell_and_the_container_stays_as_it_was(self):
        before = self.conf_file.read_text()
        for code, words in ((127, "no shell"), (126, "exited with 126")):
            self.fault(shell=code)
            answer, said = self.terminal()
            self.assertEqual(answer, 1)
            self.assertIn(words, said["error"])
        self.fault()
        (self.dir / "run/9901").unlink()
        self.assertIn("is off", self.terminal()[1]["error"])
        self.assertEqual(self.conf_file.read_text(), before)

    def test_no_change_while_another_operation_holds_the_host(self):
        self.write_app()
        before = self.conf_file.read_text()
        with ops.lock(self.host.state):
            self.assertIn("Another operation", self.terminal()[1]["error"])
        self.assertEqual(self.conf_file.read_text(), before)

    def test_no_terminal_for_a_container_that_is_not_listed(self):
        self.assertIn("not listed", self.remote(f"terminal {VMID}")[1]["error"])

    def test_enroll_writes_the_file_and_records_the_installed_image(self):
        (self.dir / "state/installed/9901.json").unlink()
        listing.enroll(self.host, VMID, self.wanted())
        self.assertEqual(self.host.app(VMID), {
            "vmid": VMID, "uid": "original", "name": "demo", "image": REPO, "data_paths": ["/data", "/extra"], "backup_storage": "pbs",
            "stage_storage": "hdd2", "health": {"type": "http", "url": URL}})
        self.assertEqual(stat.S_IMODE(self.app_file.stat().st_mode), 0o600)
        known = image.installed(self.host.state, VMID)
        self.assertEqual((known["tag"], known["digest"]), ("1", self.images["1"].digest))

    def manage_only(self, **changes):
        return listing.enroll(self.host, VMID, {"image": None, "backup_storage": "pbs",
                                                "health": {"type": "http", "url": URL}, **changes})

    def test_an_app_without_a_registry_is_only_managed(self):
        before = self.conf_file.read_text()
        self.manage_only()
        self.assertEqual(self.host.app(VMID), {
            "vmid": VMID, "uid": "original", "name": "demo", "image": None, "data_paths": ["/data", "/extra"],
            "backup_storage": "pbs", "health": {"type": "http", "url": URL}})
        self.assertEqual(self.conf_file.read_text(), before)
        app = self.remote("apps")[1]["apps"][0]  # an earlier listing had recorded an image
        self.assertEqual((app["image"], app["tag"], app["digest"], app["running"]), (None, None, None, True))
        self.assertEqual(self.remote(f"backups {VMID}"), (0, {"backups": []}))
        self.assertEqual(self.remote("disks")[0], 0)
        self.assertEqual(self.remote("latest")[0], 0)

    def test_an_app_that_is_only_managed_refuses_every_change_that_needs_its_image(self):
        self.manage_only()
        digest, new = self.images["2"].digest, "abcdefghij"
        change = json.dumps({"revision": "x", "set": {"A": "1"}, "remove": []})
        for command, stdin in ((f"check {VMID} 2", ""), (f"update {VMID} 2 {digest} {new}", ""),
                               (f"rollback {VMID} pbs:backup/ct/9901/2026-01-01T00:00:00Z {new}", ""),
                               (f"variables {VMID}", ""), (f"set-variables {VMID} {new}", change)):
            code, answer = self.remote(command, stdin)
            self.assertEqual(code, 1, command)
            self.assertIn("without an image", answer["error"], command)
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(cli.main(["adopt", str(VMID), "2", digest], self.host), 1)
        self.assertEqual(list(ops.every(self.host.state)), [])

    def test_an_app_that_is_only_managed_can_get_its_image_later(self):
        self.manage_only()
        listing.enroll(self.host, VMID, self.wanted())
        self.assertEqual(self.remote("apps")[1]["apps"][0]["tag"], "1")

    def test_backups_of_another_image_are_forgotten_and_those_of_the_same_one_are_kept(self):
        other = "docker.io/demo/other"
        images = json.loads((self.dir / "images.json").read_text())
        images.update({name.replace(REPO, other): value for name, value in images.items()})
        (self.dir / "images.json").write_text(json.dumps(images))
        listing.enroll(self.host, VMID, self.wanted())
        known = image.installed(self.host.state, VMID)
        image.record_backup(self.host.state, VMID, "pbs:backup/ct/9901/x", known, "m")
        self.manage_only()
        listing.enroll(self.host, VMID, self.wanted())
        self.assertEqual(len(image.backups(self.host.state, VMID)), 1)
        self.manage_only()
        listing.enroll(self.host, VMID, self.wanted(image=other))
        self.assertEqual(image.backups(self.host.state, VMID), [])

    def test_a_permission_that_fails_leaves_the_app_as_it_was(self):
        listing.enroll(self.host, VMID, self.wanted())
        known, listed = image.installed(self.host.state, VMID), self.app_file.read_text()
        image.record_backup(self.host.state, VMID, "pbs:backup/ct/9901/x", known, "m")
        with unittest.mock.patch("oci_console.listing.grant", side_effect=OSError), \
                unittest.mock.patch("oci_console.listing.was", return_value="docker.io/demo/other"), \
                self.assertRaises(OSError):
            listing.enroll(self.host, VMID, self.wanted(tag="2", digest=self.images["2"].digest))
        self.assertEqual(len(image.backups(self.host.state, VMID)), 1)
        self.assertEqual((image.installed(self.host.state, VMID), self.app_file.read_text()), (known, listed))

    def test_managing_only_still_refuses_bad_details(self):
        for changes in ({"tag": "1"}, {"stage_storage": "hdd2"}, {"backup_storage": "../pbs"}, {"image": ""},
                        {"health": {"type": "http", "url": "http://192.0.2.99/"}}):
            with self.assertRaises(listing.Invalid):
                self.manage_only(**changes)
        self.assertFalse(self.app_file.exists())

    def test_enroll_refuses_a_container_without_the_tag(self):
        self.edit("tags: oci", "tags: web")
        self.refused(NotListed)

    def test_enroll_refuses_a_missing_container(self):
        self.refused(NotListed, vmid=9950)

    def test_enroll_refuses_outside_the_only_file(self):
        only = self.dir / "etc/only"
        only.write_text("202\n9902-9949\n")
        self.refused(NotListed)
        self.assertFalse(listing.candidates(self.host)[0]["allowed"])
        only.write_text("9900-9949\n")
        listing.enroll(self.host, VMID, self.wanted())

    def test_an_unreadable_only_file_allows_nothing(self):
        (self.dir / "etc/only").write_text("everything\n")
        self.refused(NotListed)

    def test_an_app_left_outside_the_only_file_is_refused_everywhere(self):
        self.write_app()
        (self.dir / "etc/only").write_text("9902\n")
        with self.assertRaises(NotListed):
            self.host.app(VMID)

    def test_enroll_refuses_unknown_keys_and_bad_values(self):
        self.refused(extra=1)
        self.refused(image="docker.io/demo/app --all")
        self.refused(image="--help")
        self.refused(tag="1 2")
        self.refused(digest="sha256:1")
        self.refused(backup_storage="../pbs")
        self.refused(stage_storage=None)

    def test_enroll_refuses_a_bad_health_check(self):
        self.refused(health={"type": "shell"})
        self.refused(health={"type": "http", "url": "file:///etc/passwd"})
        self.refused(health={"type": "http", "url": URL, "expect": "("})
        self.refused(health={"type": "http", "url": URL, "command": "id"})
        self.refused(health={"type": "tcp", "host": "127.0.0.10", "port": 70000})
        self.refused(health="running")

    def test_the_health_check_must_ask_the_container_itself(self):
        self.assertIn("127.0.0.10", self.refused(health={"type": "http", "url": "http://192.0.2.99/"}))
        self.assertIn("127.0.0.10", self.refused(health={"type": "tcp", "host": "192.0.2.99", "port": 80}))

    def test_enroll_checks_the_digest_is_a_linux_amd64_image(self):
        several = hashlib.sha256((self.dir / "images/1.index").read_bytes()).hexdigest()  # a list of platforms
        images = json.loads((self.dir / "images.json").read_text())
        images[f"{REPO}@sha256:{several}"] = images[f"{REPO}:1"]
        (self.dir / "images.json").write_text(json.dumps(images))
        self.refused(image.ImageError, digest=f"sha256:{several}")

    def test_unlist_removes_only_the_listing(self):
        self.write_app()
        before = self.conf_file.read_text()
        self.assertEqual(self.remote(f"unlist {VMID}"), (0, {"vmid": VMID, "listed": False}))
        self.assertFalse(self.app_file.exists())
        self.assertEqual((self.conf_file.read_text(), self.running()), (before, True))

    def test_unlist_and_enroll_refuse_during_an_operation(self):
        self.write_app()
        self.reserve()
        for command, stdin in ((f"unlist {VMID}", ""), (f"enroll {VMID}", json.dumps(self.wanted()))):
            self.assertEqual(self.remote(command, stdin)[0], 1)
        self.assertEqual(self.host.app(VMID)["health"], self.app["health"])

    def test_enroll_over_ssh_reads_its_details_from_stdin(self):
        code, answer = self.remote(f"enroll {VMID}", json.dumps(self.wanted()))
        self.assertEqual((code, answer["vmid"], answer["tag"]), (0, VMID, "1"))
        self.assertEqual(self.remote("candidates"), (0, {"candidates": []}))

    def test_bad_details_are_refused(self):
        for stdin in ("", "[]", "{", '{"a": "' + "x" * (64 << 10) + '"}'):
            code, answer = self.remote(f"enroll {VMID}", stdin)
            self.assertEqual((code, list(answer)), (1, ["error"]), stdin[:9])
