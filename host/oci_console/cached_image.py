"""Recognise an unmanaged container from an OCI archive without trusting its filename."""
import contextlib
import hashlib
import json
import os
import re
import tarfile

from . import compare, image, listing, ops
from .conf import same_command

ARCHIVES, SIZE, METADATA, SECONDS = 64, 1 << 30, 1 << 20, 15
SOURCE = re.compile(r"https://github\.com/([a-zA-Z0-9-]+/[a-zA-Z0-9_.-]+)/?")
REGISTRIES = {"docker.io", "ghcr.io", "quay.io"}
VERSION = re.compile(r"v?[0-9]+\.[0-9]+\.[0-9]+(?:-[a-zA-Z0-9][a-zA-Z0-9.-]*)?", re.ASCII)
BAD_ARCHIVE = (OSError, EOFError, ValueError, TypeError, KeyError, AttributeError, tarfile.TarError, image.ImageError)


def blob(digest):
    if not image.DIGEST.fullmatch(digest):
        raise ValueError("Invalid blob digest")
    return "blobs/sha256/" + digest.split(":")[1]


def member(tar, name, limit):
    entry = tar.getmember(name)
    if not entry.isreg() or entry.size > limit:
        raise ValueError("Invalid archive member")
    return tar.extractfile(entry)


def metadata(tar, name, digest=None):
    with member(tar, name, METADATA) as file:
        raw = file.read()
    if digest and "sha256:" + hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Invalid metadata digest")
    return json.loads(raw)


def reference(entry, manifest, labels):
    version = labels.get("org.opencontainers.image.version", "")
    explicit = set()
    for annotations in (entry.get("annotations") or {}, manifest.get("annotations") or {}, labels):
        for key in ("org.opencontainers.image.ref.name", "io.containerd.image.name"):
            name, _, tag = annotations.get(key, "").rpartition(":")
            if (name.split("/", 1)[0] in REGISTRIES and listing.REPOSITORY.fullmatch(name)
                    and len(tag) <= 128 and VERSION.fullmatch(tag)):
                explicit.add((name, tag))
    if explicit:
        if len(explicit) == 1:
            name, tag = next(iter(explicit))
            if not version or version.removeprefix("v") == tag.removeprefix("v"):
                return name, tag
        return None
    source = SOURCE.fullmatch(labels.get("org.opencontainers.image.source", ""))
    if source and len(version) <= 128 and VERSION.fullmatch(version):
        name = f"ghcr.io/{source[1].lower()}"
        if listing.REPOSITORY.fullmatch(name):
            return name, version
    return None


def candidate(tar, conf):
    entries = metadata(tar, "index.json")["manifests"]
    if len(entries) != 1:
        return None
    digest = entries[0]["digest"]
    manifest = metadata(tar, blob(digest), digest)
    config_digest = manifest["config"]["digest"]
    document = metadata(tar, blob(config_digest), config_digest)
    if (document.get("os"), document.get("architecture")) != ("linux", "amd64"):
        return None
    config = document["config"]
    labels = config.get("Labels") or {}
    origin = reference(entries[0], manifest, labels)
    defaults = image._defaults(config)
    if origin and same_command(conf.get("entrypoint"), defaults["entrypoint"]):
        return *origin, tuple(image._parts(manifest)), defaults, manifest["layers"]
    return None


def layer_files(tar, layers):
    size = 0
    for layer in layers:
        digest = layer["digest"]
        path = blob(digest)
        size += tar.getmember(path).size
        if size > SIZE:
            raise ValueError("Archive is too large")
        with member(tar, path, SIZE) as file:
            if "sha256:" + hashlib.file_digest(file, "sha256").hexdigest() != digest:
                raise ValueError("Invalid layer digest")
            file.seek(0)
            yield file


def archives(cache):
    """Bound the work, including in a cache with thousands of old templates."""
    with contextlib.suppress(FileNotFoundError):
        with os.scandir(cache) as entries:
            yield from (entry.path for entry in entries if entry.name.endswith(".tar") and entry.is_file(follow_symlinks=False))


def matching(host, vmid, conf, running):
    """Return the only matching archive identity, if the program files agree."""
    matches = {}
    skipped = (*compare.SKIPPED, *(path.strip("/") for path in listing.data_paths(conf)))
    with contextlib.ExitStack() as stack:
        root = None
        for count, path in enumerate(archives(host.cache), 1):
            if count > ARCHIVES:
                return None
            try:
                with tarfile.open(path, "r:") as tar:
                    hit = candidate(tar, conf)
                    if hit is None:
                        continue
                    name, version, parts, defaults, layers = hit
                    with contextlib.closing(layer_files(tar, layers)) as files:
                        tree = compare.merged(files, archive_layers=True)
            except BAD_ARCHIVE:
                continue
            wanted = {path: seen for path, seen in tree.items() if compare.counts(path, skipped)}
            command = defaults["entrypoint"][0] if defaults["entrypoint"] else ""
            executable = wanted.get(command.removeprefix("/"))
            if not command.startswith("/") or not isinstance(executable, tuple):
                continue
            if root is None:
                folder = None
                if not running:
                    compare.alone()
                    folder = ops.private_folder(host.state / "identify")
                root = stack.enter_context(compare.opened(host, vmid, conf, folder))
            if not all(compare.same(root, path, seen) for path, seen in wanted.items()):
                continue
            if any(path not in wanted for path, _ in compare.walk(root, skipped)):
                continue
            matches[name, version, parts] = defaults, len(wanted)
            if len(matches) > 1:
                return None
    return next(iter(matches.items()), None)


def identify(host, vmid, conf, running, registry):
    try:
        with compare.limited(SECONDS):
            match = matching(host, vmid, conf, running)
        if match is None:
            return None
        (name, tag, parts), (defaults, files) = match
        digest = image.resolve(name, tag, registry.wait())
        got, manifest = image._raw(f"{name}@{digest}", registry.wait())
        if got != digest or tuple(image._parts(manifest)) != parts:
            return None
        current = host.conf(vmid)
        if current is None or current.digest != conf.digest:
            return None
        return name, tag, digest, defaults, files
    except (*BAD_ARCHIVE, compare.NotCompared, compare.CommandError, compare.StillRunning):
        return None
