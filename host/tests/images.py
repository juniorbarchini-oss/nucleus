"""Build small OCI archives and serve them through a fake skopeo."""
import hashlib
import io
import json
import tarfile

OCI = "application/vnd.oci.image.manifest.v1+json"
INDEX = "application/vnd.oci.image.index.v1+json"


def blob(value):
    raw = value if isinstance(value, bytes) else json.dumps(value).encode()
    return "sha256:" + hashlib.sha256(raw).hexdigest(), raw


class FakeImage:
    """files: {path: content} of the root. behaviour: read by the fake pct."""

    def __init__(self, files, config, behaviour=None):
        self.layer = blob({"files": files, "behaviour": behaviour or {}})
        self.config = blob({"architecture": "amd64", "os": "linux", "created": "2026-01-01T00:00:00.123456789Z", "config": config})
        self.manifest_value = {
            "schemaVersion": 2, "mediaType": OCI,
            "config": {"mediaType": "c", "digest": self.config[0], "size": len(self.config[1])},
            "layers": [{"mediaType": "l", "digest": self.layer[0], "size": len(self.layer[1])}]}
        self.digest, self.manifest = blob(self.manifest_value)

    def index(self):
        return json.dumps({"schemaVersion": 2, "mediaType": INDEX, "manifests": [
            {"mediaType": OCI, "digest": "sha256:" + "a" * 64, "platform": {"os": "linux", "architecture": "arm64"}},
            {"mediaType": OCI, "digest": self.digest, "platform": {"os": "linux", "architecture": "amd64"}},
            {"mediaType": OCI, "digest": "sha256:" + "b" * 64, "platform": {"os": "unknown", "architecture": "unknown"}},
        ]})

    def archive(self, path):
        # skopeo may rewrite the manifest wrapper, so this one differs from the source on purpose
        wrapper = blob({**self.manifest_value, "annotations": {"converted": "yes"}})
        index = {"schemaVersion": 2, "manifests": [{"mediaType": OCI, "digest": wrapper[0], "size": len(wrapper[1])}]}
        with tarfile.open(path, "w") as tar:
            def add(name, raw):
                info = tarfile.TarInfo(name)
                info.size = len(raw)
                tar.addfile(info, io.BytesIO(raw))
            add("oci-layout", b'{"imageLayoutVersion":"1.0.0"}')
            add("index.json", json.dumps(index).encode())
            for digest, raw in (wrapper, self.config, self.layer):
                add("blobs/sha256/" + digest.split(":")[1], raw)


def read_layer(path):
    """What the fake pct needs from an archive: files, behaviour, config."""
    with tarfile.open(path) as tar:
        def get(digest):
            return json.loads(tar.extractfile("blobs/sha256/" + digest.split(":")[1]).read())
        manifest = get(json.loads(tar.extractfile("index.json").read())["manifests"][0]["digest"])
        layer = get(manifest["layers"][0]["digest"])
        return layer["files"], layer["behaviour"], get(manifest["config"]["digest"])["config"]


def unpack(archive, folder):
    """As 'skopeo copy --dest-decompress' to a folder: a manifest and plain layers."""
    files, _, _ = read_layer(archive)
    layer(folder / ("c" * 64), [(path.lstrip("/"), content) for path, content in files.items()])
    (folder / "manifest.json").write_text(json.dumps({"layers": [{"digest": "sha256:" + "c" * 64}]}))


def layer(path, entries):
    """entries: (path, content), (path, None) for a folder, (path, ("link" or "same", target)) for a symbolic or hard link."""
    with tarfile.open(path, "w") as tar:
        for name, content in entries:
            info = tarfile.TarInfo(name)
            if content is None:
                info.type = tarfile.DIRTYPE
            elif isinstance(content, tuple):
                info.type, info.linkname = {"link": tarfile.SYMTYPE, "same": tarfile.LNKTYPE}[content[0]], content[1]
            else:
                info.size = len(content.encode())
            tar.addfile(info, io.BytesIO(content.encode()) if isinstance(content, str) else None)
