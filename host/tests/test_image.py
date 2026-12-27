import json
import os
import stat
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from oci_console import image
from oci_console.run import ENV
from tests.images import FakeImage

CONFIG = {"Env": ["A=1", "B=x=y"], "Entrypoint": ["/app"], "Cmd": ["serve"], "WorkingDir": "/srv",
          "User": "10", "StopSignal": "SIGINT", "Volumes": {"/data": {}}}

SKOPEO = """#!{python}
import sys, json, shutil
with open({log!r}, "a") as f: f.write(json.dumps(sys.argv[1:]) + "\\n")
a = sys.argv[1:]
if a[0] == "inspect" and "--raw" in a: sys.stdout.write(open({raw!r}).read())
elif a[0] == "copy": shutil.copy({archive!r}, a[-1].split(":", 1)[1])
"""


class ImageTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = Path(tmp.name)
        self.one = FakeImage({"/v": "1"}, CONFIG)
        self.serve(self.one, self.one.index())
        patch = unittest.mock.patch.dict(ENV, PATH=f"{self.dir}:{os.environ['PATH']}")
        patch.start()
        self.addCleanup(patch.stop)

    def serve(self, archived, raw):
        archived.archive(self.dir / "served.tar")
        (self.dir / "raw").write_text(raw)
        tool = self.dir / "skopeo"
        tool.write_text(SKOPEO.format(python=sys.executable, log=str(self.dir / "log"), raw=str(self.dir / "raw"),
                                      archive=str(self.dir / "served.tar")))
        tool.chmod(tool.stat().st_mode | stat.S_IXUSR)

    def calls(self):
        return [json.loads(line) for line in (self.dir / "log").read_text().splitlines()]

    def test_index_resolves_to_linux_amd64(self):
        self.assertEqual(image.resolve("docker.io/x/y", "1"), self.one.digest)

    def test_single_manifest_digest_is_that_of_its_bytes(self):
        self.serve(self.one, self.one.manifest.decode())
        self.assertEqual(image.resolve("docker.io/x/y", "1"), self.one.digest)

    def test_image_without_amd64_is_refused(self):
        only_arm = json.loads(self.one.index())
        only_arm["manifests"] = only_arm["manifests"][:1]
        self.serve(self.one, json.dumps(only_arm))
        with self.assertRaisesRegex(image.ImageError, "amd64"):
            image.resolve("docker.io/x/y", "1")

    def test_fetch_uses_the_digest_and_not_the_tag(self):
        self.serve(self.one, self.one.manifest.decode())
        got = image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")
        for call in self.calls():
            self.assertIn(f"docker://docker.io/x/y@{self.one.digest}", call)
        self.assertTrue((self.dir / "out.tar").is_file())
        self.assertEqual(got, {"env": {"A": "1", "B": "x=y"}, "entrypoint": ["/app", "serve"], "cwd": "/srv",
                               "user": "10", "signal": "SIGINT", "volumes": ["/data"], "ports": []})

    def test_wrong_archive_digest_is_rejected_and_removed(self):
        self.serve(FakeImage({"/v": "evil"}, CONFIG), self.one.manifest.decode())
        with self.assertRaisesRegex(image.ImageError, "does not match"):
            image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")
        self.assertEqual(list(self.dir.glob("out.tar*")), [])

    def test_damaged_layer_is_rejected_even_if_its_description_is_right(self):
        self.serve(self.one, self.one.manifest.decode())
        served = self.dir / "served.tar"
        raw = served.read_bytes()
        self.assertEqual(raw.count(self.one.layer[1]), 1)
        served.write_bytes(raw.replace(self.one.layer[1], self.one.layer[1].replace(b"1", b"9")))
        with self.assertRaisesRegex(image.ImageError, "damaged"):
            image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")

    def test_registry_answering_another_manifest_is_rejected(self):
        other = FakeImage({"/v": "evil"}, CONFIG)
        self.serve(other, other.manifest.decode())
        with self.assertRaisesRegex(image.ImageError, "different"):
            image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")

    def test_an_archive_already_there_is_verified_and_reused(self):
        self.serve(self.one, self.one.manifest.decode())
        image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")
        before = len([c for c in self.calls() if c[0] == "copy"])
        image.fetch("docker.io/x/y", self.one.digest, self.dir / "out.tar")
        self.assertEqual(len([c for c in self.calls() if c[0] == "copy"]), before)

    def test_a_long_list_of_tags_gets_minutes(self):
        waits = []

        def slow(args, timeout, *_):
            waits.append((args[1], timeout))
            return '{"Tags": ["1", "2"]}'
        with unittest.mock.patch.object(image, "run", slow):
            self.assertEqual(image.tags("docker.io/x/y"), ["1", "2"])
            self.assertEqual(image.tags("docker.io/x/y", 20), ["1", "2"])
        self.assertEqual(waits, [("list-tags", 300), ("list-tags", 20)])

    def test_installed_round_trip(self):
        state = self.dir / "state"
        self.assertIsNone(image.installed(state, 9901))
        image.record(state, 9901, tag="1", digest="sha256:x", defaults={"env": {}}, backup="pbs:a")
        self.assertEqual(image.installed(state, 9901),
                         {"image": None, "tag": "1", "digest": "sha256:x", "defaults": {"env": {}}, "backup": "pbs:a"})
        self.assertEqual((state / "installed" / "9901.json").stat().st_mode & 0o777, 0o600)
