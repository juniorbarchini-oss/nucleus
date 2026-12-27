import contextlib
import hashlib
import io
import os
import pathlib
import tempfile
import threading
import time
import unittest
import unittest.mock

from oci_console import compare, image, listing, ops
from oci_console.host import NotListed
from tests.fake_host import REPO, VMID, HostCase
from tests.images import layer


class MergedTest(unittest.TestCase):
    def merged(self, *layers):
        with tempfile.TemporaryDirectory() as folder:
            paths = [pathlib.Path(folder) / str(n) for n in range(len(layers))]
            for path, entries in zip(paths, layers):
                layer(path, entries)
            return {path: seen if isinstance(seen, str) else None for path, seen in compare.merged(paths).items()}

    def test_a_later_layer_replaces_and_removes(self):
        first = [("app", None), ("app/a", "1"), ("app/b", "1"), ("old", None), ("old/x", "1"), ("one", "1")]
        self.assertEqual(self.merged(first, [("app/.wh.a", ""), ("app/c", "2"), ("old/.wh..wh..opq", ""), ("old/y", "2"), (".wh.one", "")]),
                         dict.fromkeys(["app/b", "app/c", "old/y"]))
        self.assertEqual(self.merged(first, [("app", "now a file"), ("one", None), ("one/z", "2")]), dict.fromkeys(["app", "old/x", "one/z"]))

    def test_a_removal_does_not_touch_its_own_layer(self):
        self.assertEqual(self.merged([("d/a", "1")], [("d/b", "2"), ("d/.wh..wh..opq", ""), ("e/f", "2"), (".wh.e", "")]), dict.fromkeys(["d/b", "e/f"]))

    def test_files_are_where_the_links_of_their_folders_lead(self):
        base = [("usr/bin", None), ("bin", ("link", "usr/bin")), ("usr/bin/a", "1"), ("sbin", ("link", "/bin"))]
        self.assertEqual(self.merged(base, [("bin/b", "2"), ("./sbin/c", "2"), ("d", ("same", "bin/a"))]), 
                         {"bin": "usr/bin", "sbin": "/bin", **dict.fromkeys(["d", "usr/bin/a", "usr/bin/b", "usr/bin/c"])})
        self.assertEqual(self.merged(base, [("bin", None), ("bin/b", "2")]), {"sbin": "/bin", **dict.fromkeys(["bin/b", "usr/bin/a"])})

    def test_what_cannot_be_followed_is_refused(self):
        for layers in ([("a", ("link", "b")), ("b", ("link", "a")), ("a/x", "1")], [("a", ("same", "nowhere"))]):
            with self.assertRaises(image.ImageError):
                self.merged(layers)

    def test_too_many_files_are_refused(self):
        with unittest.mock.patch.object(compare, "ENTRIES", 2), self.assertRaises(image.ImageError):
            self.merged([("a", "1"), ("b", "1"), ("c", "1")])


class CompareTest(HostCase):
    def setUp(self):
        super().setUp()
        (self.dir / "etc/apps/9901.json").unlink()
        self.root = self.dir / "vols/vm-9901-disk-0"
        for name in (".behaviour", "data/.keep", "extra/.keep"):
            (self.root / name).unlink()
        (self.dir / "proc/77").mkdir(parents=True)
        (self.dir / "proc/77/root").symlink_to(self.root)
        for name, value in (("unshare", lambda _: None), ("CLONE_NEWNS", 0)):  # only root can
            patch = unittest.mock.patch.object(compare.os, name, value, create=True)
            patch.start()
            self.addCleanup(patch.stop)
        patch = unittest.mock.patch.object(compare, "SPARE", 0)
        patch.start()
        self.addCleanup(patch.stop)

    def off(self):
        (self.dir / "run/9901").unlink()

    def compared(self, tag="1"):
        return compare.compare(self.host, VMID, REPO, self.images[tag].digest)

    def seen(self, tag="1"):
        found = self.compared(tag)
        return found["files"], found["names"], found["extra_names"]

    def test_the_right_version_matches_and_another_does_not(self):
        self.assertEqual(self.seen("1"), (2, [], []))
        self.assertEqual(self.seen("2"), (2, ["/app", "/lib/new"], ["/lib/old"]))

    def test_one_that_is_off_is_read_without_locking_it(self):
        self.off()
        before = self.conf_file.read_text()
        for kind in ("folder", "device"):
            self.fault(volume=kind)
            self.assertEqual((self.seen("1"), self.seen("2")[1]), ((2, [], []), ["/app", "/lib/new"]), kind)
        self.assertEqual(self.conf_file.read_text(), before)
        self.edit("onboot: 1", "onboot: 1\nlock: backup")
        self.assertEqual(self.seen("1"), (2, [], []))

    def test_a_version_that_only_adds_a_file_is_told_apart(self):
        (self.root / "lib/added").write_text("later")
        found = self.compared()
        self.assertEqual((found["changed"], found["extra"], found["extra_names"]), (0, 1, ["/lib/added"]))

    def test_data_and_what_changes_while_running_do_not_count(self):
        self.publish("3", {"/app": "program 1", "/lib/old": "old", "/data/db": "sample", "/etc/hosts": "x", "/var/log/a": "x", "/var/www/a": "x", "/database": "x"})
        for name in ("fastboot", "etc/mine", "data/db", "var/log/b"):
            (self.root / name).parent.mkdir(parents=True, exist_ok=True)
            (self.root / name).write_text("x")
        self.assertEqual(self.seen("3"), (4, ["/database", "/var/www/a"], []))

    def test_the_links_of_the_container_are_not_followed(self):
        outside = self.dir / "outside"
        outside.mkdir()
        (outside / "old").write_text("old")
        (self.root / "lib/old").unlink()
        (self.root / "lib/old").symlink_to(outside / "old")
        self.assertEqual(self.seen(), (2, ["/lib/old"], []))
        (self.root / "lib/old").unlink()
        (self.root / "lib").rmdir()
        (self.root / "lib").symlink_to(outside)
        self.assertEqual(self.seen(), (2, ["/lib/old"], ["/lib"]))

    def test_reading_leaves_no_trace(self):
        os.utime(self.root / "app", (1, 2))
        self.seen()
        self.assertEqual(int((self.root / "app").stat().st_atime), 1)

    def test_a_link_is_the_same_when_it_leads_to_the_same_place(self):
        (self.root / "current").symlink_to("lib/old")
        with folder(self.root) as root:
            self.assertEqual([compare.same(root, "current", to) for to in ("lib/old", "lib/new")], [True, False])
            self.assertFalse(compare.same(root, "app", "lib/old"))

    def test_something_that_is_not_a_file_is_never_opened(self):
        (self.root / "app").unlink()
        os.mkfifo(self.root / "app")
        self.assertEqual(self.seen(), (2, ["/app"], []))

    def test_another_mount_is_not_entered(self):
        if not os.path.ismount("/proc"):
            self.skipTest("There is no other mount to try.")
        with folder("/") as root:
            for path in ("proc/version", "proc/self", "../etc"):
                with compare.inside(root, path, os.O_PATH) as found:
                    self.assertIsNone(found, path)

    def test_only_the_first_names_are_given(self):
        self.publish("3", {f"/n{n:02}": "x" for n in range(30)})
        found = self.compared("3")
        self.assertEqual((found["files"], found["changed"], len(found["names"]), found["names"][0]), (30, 30, 20, "/n00"))

    def test_an_app_that_is_managed_or_is_not_oci_is_left_alone(self):
        self.write_app()
        with self.assertRaises(NotListed):
            self.compared()
        (self.dir / "etc/apps/9901.json").unlink()
        self.edit("tags: oci", "tags: other")
        with self.assertRaises(NotListed):
            self.compared()

    def test_what_the_registry_says_is_not_repeated(self):
        with self.assertRaisesRegex(compare.NotCompared, "does not have that image or version"):
            compare.compare(self.host, VMID, REPO, "sha256:" + "d" * 64)

    def test_too_big_or_without_room_is_said(self):
        for name, value, said in (("SPACE", 1, "too big"), ("SPARE", 1 << 60, "free space")):
            with unittest.mock.patch.object(compare, name, value), self.assertRaisesRegex(compare.NotCompared, said):
                self.compared()

    def test_the_time_also_ends_in_the_middle_of_a_file(self):
        class Endless:
            def read(self, size):
                return b"0" * size
        started = time.monotonic()
        with self.assertRaisesRegex(compare.NotCompared, "too long"), compare.limited(0.2):
            compare.matches(Endless(), 1 << 60, b"")
        self.assertLess(time.monotonic() - started, 5)

    def test_a_file_that_grows_is_read_up_to_its_size(self):
        self.assertTrue(compare.matches(io.BytesIO(b"abcd"), 3, hashlib.sha256(b"abc").digest()))
        self.assertFalse(compare.matches(io.BytesIO(b"ab"), 3, hashlib.sha256(b"ab").digest()))

    def publish_dated(self, *versions):
        """versions: (tag, day it was made, content of /app). The container's /app is of day 20."""
        for tag, _, app in versions:
            self.publish(tag, {"/app": app, "/lib/old": "old"})
        days = {tag: day * 86400 for tag, day, _ in versions}
        for name, day in (("app", 20), ("lib/old", 1)):
            os.utime(self.root / name, (day * 86400, day * 86400 - 60))
        patch = unittest.mock.patch.object(image, "created", lambda _, tag, wait: days[tag])
        patch.start()
        self.addCleanup(patch.stop)

    def found(self):
        with unittest.mock.patch.object(compare, "contrast", side_effect=compare.contrast) as tried:
            found = compare.find(self.host, VMID, REPO)
        return found["tag"], found.get("changed"), tried.call_count

    def test_the_version_is_found_by_its_date_at_the_first_attempt(self):
        self.publish_dated(*((f"1.{n}.0", n * 10, "program 1" if n == 2 else f"other {n}") for n in range(1, 30)))
        self.assertEqual(self.found(), ("1.2.0", 0, 1))
        self.off()
        self.assertEqual(self.found(), ("1.2.0", 0, 1))

    def test_the_versions_beside_it_are_tried_too(self):
        self.publish_dated(("1.1.0", 19, "program 1"), ("1.2.0", 21, "x"), ("1.3.0", 30, "y"))
        self.assertEqual(self.found(), ("1.1.0", 0, 2))

    def test_no_version_is_given_when_none_is_close(self):
        self.publish_dated(*((f"1.{n}.0", n, "x") for n in range(1, 30)))
        tag, _, tried = self.found()
        self.assertIsNone(tag)
        self.assertLessEqual(tried, compare.ATTEMPTS)
        self.publish("only-names", {"/app": "program 1", "/lib/old": "old"})
        self.assertIsNone(self.found()[0])

    def test_the_closest_one_is_given_with_its_differences(self):
        many = {f"/n{n:02}": "x" for n in range(60)}
        for name in many:
            (self.root / name[1:]).write_text("x")
        self.publish_dated(("1.0.0", 21, "x"))
        self.publish("1.0.0", {"/app": "x", "/lib/old": "old", **many})
        self.assertEqual(self.found(), ("1.0.0", 1, 1))

    def test_without_time_for_more_the_closest_one_is_given(self):
        many = {f"/n{n:02}": "x" for n in range(60)}
        for name in many:
            (self.root / name[1:]).write_text("x")
        self.publish_dated(("1.0.0", 15, "x"), ("1.1.0", 21, "x"))
        self.publish("1.1.0", {"/app": "x", "/lib/old": "old", **many})
        first = compare.contrast
        answers = iter([first, compare.NotCompared("It takes too long to compare the files.")])

        def contrast(*args):
            step = next(answers)
            if isinstance(step, Exception):
                raise step
            return step(*args)
        with unittest.mock.patch.object(compare, "contrast", contrast):
            self.assertEqual(compare.find(self.host, VMID, REPO)["tag"], "1.1.0")

    def test_one_that_runs_ends_at_once_when_another_is_asked_for(self):
        class Endless:
            def read(self, size):
                return b"0" * size
        ended = []

        def slow():
            started = time.monotonic()
            with unittest.mock.patch.object(compare, "contrast", lambda *_: compare.matches(Endless(), 1 << 60, b"")):
                with self.assertRaisesRegex(compare.NotCompared, "asked for"):
                    self.compared()
            ended.append(time.monotonic() - started)
        asked = threading.Timer(0.3, (self.host.state / "comparing.next").touch)
        asked.start()
        slow()
        self.assertLess(ended[0], 3)
        self.assertEqual(self.seen(), (2, [], []))  # and the next one starts clean

    def test_a_fix_of_an_old_line_is_found_although_newer_lines_began_before(self):
        self.publish_dated(("1.9.4", 3, "a"), ("1.9.5", 21, "program 1"), ("2.0.0", 4, "b"), ("2.1.0", 6, "c"), ("2.2.0", 8, "d"))
        self.assertEqual(self.found()[:2], ("1.9.5", 0))

    def test_versions_out_of_order_do_not_hide_the_right_one(self):
        made = [10, 30, 50, 90, 40]
        for numbers in ([(1, n, 0) for n in range(5)], [(1, 0, 0), (1, 0, 1), (1, 1, 0), (1, 1, 1), (2, 0, 0)]):
            self.assertIn(2, list(compare.worth([49], numbers, made.__getitem__))[:compare.ATTEMPTS], numbers)

    def test_no_versions_is_no_answer(self):
        self.publish("latest", {"/app": "program 1"})
        with unittest.mock.patch.object(image, "tags", return_value=["latest"]):
            self.assertIsNone(self.found()[0])

    def test_only_full_versions_are_candidates(self):
        self.assertEqual(compare.versions(["1.2", "latest", "1.2.3", "v1.10.0", "1.9.1", "1.2.3-rc1", "1"]), ["1.2.3", "1.9.1", "v1.10.0"])

    def test_the_date_of_a_version(self):
        self.assertEqual(int(image.created(REPO, "1")), 1767225600)

    def test_two_do_not_run_together(self):
        with ops.lock(self.host.state, "comparing"), unittest.mock.patch.object(compare, "TURN", 0):
            with self.assertRaisesRegex(compare.NotCompared, "Another comparison"):
                self.compared()

    def test_it_can_be_imported_afterwards(self):
        digest = self.compared()["digest"]
        listing.enroll(self.host, VMID, {"image": REPO, "tag": "1", "digest": digest, "backup_storage": "pbs", "stage_storage": "hdd2", "health": {"type": "running"}})
        self.assertEqual(self.host.app(VMID)["image"], REPO)


@contextlib.contextmanager
def folder(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        yield descriptor
    finally:
        os.close(descriptor)
