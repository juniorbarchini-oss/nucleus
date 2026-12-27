import hashlib
import io
import tarfile
import unittest
import unittest.mock

from oci_console import VERSION, upgrade

NEW = "99.0.0"


def package(version=NEW, script="#!/bin/bash\necho installed\n", extra=()):
    raw = io.BytesIO()
    with tarfile.open(fileobj=raw, mode="w:gz") as archive:
        for name, text in [("install.sh", script), ("oci_console/__init__.py", f'VERSION = "{version}"\n'), *extra]:
            info = tarfile.TarInfo(name)
            info.size = len(text)
            archive.addfile(info, io.BytesIO(text.encode()))
    return raw.getvalue()


class UpgradeTest(unittest.TestCase):
    def go(self, raw, version=NEW, digest=None):
        self.asked = []

        def get(url, most):
            self.asked.append(url)
            return f"{digest or hashlib.sha256(raw).hexdigest()}  file\n".encode() if url.endswith(".sha256") else raw
        return upgrade.upgrade(version, get)

    def test_it_installs_a_newer_release_of_the_project(self):
        self.assertEqual(self.go(package()), NEW)
        self.assertEqual(self.asked[0], f"https://github.com/juniorbarchini-oss/nucleus/releases/download/v{NEW}/nucleus-host-{NEW}.tar.gz")

    def test_the_same_version_asks_nothing_and_an_older_one_is_refused(self):
        self.assertEqual(self.go(b"", VERSION), VERSION)
        with self.assertRaisesRegex(upgrade.UpgradeError, "already newer"):
            self.go(b"", "0.0.1")
        self.assertEqual(self.asked, [])

    def test_only_a_version_is_taken(self):
        for wrong in ("../../x", "1.0", "1.0.0-beta", "99.0.0/../..", "99.0.0\n", ""):
            with self.assertRaises(upgrade.UpgradeError):
                self.go(package(), wrong)
            self.assertEqual(self.asked, [])

    def test_a_download_that_is_damaged_or_another_version_is_not_installed(self):
        ran = unittest.mock.patch("subprocess.run")
        with ran as run:
            for raw, digest in [(package(), "0" * 64), (package("98.0.0"), None), (b"nothing", None), (package(extra=[("../out", "x")]), None)]:
                with self.assertRaises(upgrade.UpgradeError):
                    self.go(raw, digest=digest)
            run.assert_not_called()

    def test_why_it_could_not_be_installed_is_told(self):
        with self.assertRaisesRegex(upgrade.UpgradeError, "An update is running"):
            self.go(package(script="#!/bin/bash\necho 'An update is running. Try again when it ends.'\nexit 1\n"))
