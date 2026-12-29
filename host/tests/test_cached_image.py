import io
import json
import tarfile
import unittest.mock

from oci_console import identify, image
from tests.fake_host import BASE, VMID, HostCase
from tests.images import blob

NAME = "ghcr.io/example-org/sample"
TAG = "1.2.3"


class CachedImageTest(HostCase):
    def setUp(self):
        super().setUp()
        (self.host.etc / f"apps/{VMID}.json").unlink()
        self.edit("hostname: demo", "hostname: sample")
        self.root = self.dir / "vols/vm-9901-disk-0"
        (self.root / ".behaviour").unlink()
        (self.root / "lib/old").unlink()
        # Let the real comparison read files as it does through the running container's proc root.
        self.root_link = self.host.proc / str(VMID) / "root"
        self.root_link.parent.mkdir(parents=True, exist_ok=True)
        self.root_link.symlink_to(self.root)
        self.registry = {}

        def raw(reference, _wait):
            try:
                return self.registry[reference]
            except KeyError:
                raise image.ImageError("No such image") from None

        patch = unittest.mock.patch.object(image, "_raw", raw)
        patch.start()
        self.addCleanup(patch.stop)

    def archive(self, filename="unrelated-name.tar", *, program=b"program 1", name=NAME, tag=TAG, corrupt=False, reference=None):
        layer = io.BytesIO()
        with tarfile.open(fileobj=layer, mode="w:gz") as tar:
            self.add(tar, "app", program)
        layer_digest, layer_raw = blob(layer.getvalue())
        config_digest, config_raw = blob({"architecture": "amd64", "os": "linux", "config": {
            **BASE, "Labels": {"org.opencontainers.image.source": "https://github.com/" + name.split("/", 1)[1],
                               "org.opencontainers.image.version": tag}}})
        manifest = {"config": {"digest": config_digest}, "layers": [{"digest": layer_digest}]}
        digest, _ = blob(manifest)
        self.registry[f"{name}:{tag}"] = digest, manifest
        self.registry[f"{name}@{digest}"] = digest, manifest
        wrapper, manifest_raw = blob({**manifest, "annotations": {"converted": "yes"}})
        with tarfile.open(self.host.cache / filename, "w") as tar:
            entry = {"digest": wrapper}
            if reference:
                entry["annotations"] = {"org.opencontainers.image.ref.name": reference}
            self.add(tar, "index.json", json.dumps({"manifests": [entry]}).encode())
            for key, data in ((wrapper, manifest_raw), (config_digest, config_raw), (layer_digest, layer_raw)):
                self.add(tar, key.replace("sha256:", "blobs/sha256/"), b"bad" if corrupt and key == layer_digest else data)
        return digest

    @staticmethod
    def add(tar, name, data):
        entry = tarfile.TarInfo(name)
        entry.size = len(data)
        tar.addfile(entry, io.BytesIO(data))

    def find(self):
        from oci_console import compare
        real = compare.ask

        def ask(*args):
            return str(VMID) if args[0] == "lxc-info" else real(*args)

        with unittest.mock.patch.object(compare, "ask", side_effect=ask):
            return identify.identify(self.host, VMID)

    def test_matches_cached_files_and_registry_without_using_the_archive_name(self):
        digest = self.archive()
        self.archive("other-version.tar", program=b"program 2", tag="2.0.0")
        found = self.find()
        self.assertEqual((found["image"], found["tag"], found["digest"]), (NAME, TAG, digest))
        self.assertEqual((found["suggestion_source"], found["comparison"]["files"]), ("archive", 1))
        self.assertTrue(found["suggested"])

    def test_an_explicit_versioned_registry_reference_is_used(self):
        name = "quay.io/example-org/sample"
        self.archive(name=name, reference=f"{name}:{TAG}")
        self.assertEqual(self.find()["image"], name)

    def test_a_reference_that_disagrees_with_the_version_label_is_refused(self):
        self.archive(reference=f"{NAME}:9.9.9")
        self.assertIsNone(self.find()["image"])

    def test_same_command_with_different_files_does_not_match(self):
        self.archive(program=b"program 2")
        found = self.find()
        self.assertIsNone(found["image"])
        self.assertIsNone(found["tag"])

    def test_different_archive_identities_for_the_same_files_are_ambiguous(self):
        self.archive()
        self.archive("second.tar", name="ghcr.io/second-org/sample")
        self.assertIsNone(self.find()["image"])

    def test_a_republished_tag_is_not_suggested(self):
        original = self.archive()
        replacement, manifest = blob({"config": {"digest": self.registry[f"{NAME}@{original}"][1]["config"]["digest"]},
                                      "layers": [{"digest": "sha256:" + "0" * 64}]})
        self.registry[f"{NAME}:{TAG}"] = replacement, manifest
        self.registry[f"{NAME}@{replacement}"] = replacement, manifest
        self.assertIsNone(self.find()["image"])

    def test_invalid_archive_can_be_ignored(self):
        self.archive(corrupt=True)
        (self.host.cache / "unreadable.tar").write_text("not a tar")
        self.assertIsNone(self.find()["image"])
