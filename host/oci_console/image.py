"""Resolve, download and verify images; remember what is installed."""
import datetime
import hashlib
import json
import os
import re
import tarfile
import time
from pathlib import Path

from . import ghcr
from .ops import private_folder, write_json
from .run import CommandError, run

DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
QUERY, TAGS, DOWNLOAD = 60, 300, 1800  # seconds. Some images have tens of thousands of tags


class ImageError(Exception):
    pass


def _raw(reference, wait=QUERY):
    raw = run(["skopeo", "inspect", "--raw", f"docker://{reference}"], wait)
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest(), json.loads(raw)


def resolve(image, tag, wait=QUERY):
    """Digest of the linux/amd64 manifest that a tag points to right now."""
    digest, manifest = _raw(f"{image}:{tag}", wait)
    if "manifests" not in manifest:
        return digest
    for entry in manifest["manifests"]:
        platform = entry.get("platform") or {}
        if (platform.get("os"), platform.get("architecture")) == ("linux", "amd64"):
            return entry["digest"]
    raise ImageError(f"{image}:{tag} has no linux/amd64 version.")


def _parts(manifest):
    return [manifest["config"]["digest"], *(layer["digest"] for layer in manifest["layers"])]


def _read(path):
    """The parts and defaults inside an archive, with its metadata checked against its digests."""
    with tarfile.open(path) as tar:
        def blob(digest):
            if not DIGEST.fullmatch(digest):
                raise ImageError("The downloaded image is damaged.")
            raw = tar.extractfile("blobs/sha256/" + digest.split(":")[1]).read()
            if "sha256:" + hashlib.sha256(raw).hexdigest() != digest:
                raise ImageError("The downloaded image is damaged.")
            return json.loads(raw)
        entries = json.loads(tar.extractfile("index.json").read())["manifests"]
        if len(entries) != 1:
            raise ImageError("The downloaded file holds more than one image.")
        manifest = blob(entries[0]["digest"])
        config = blob(manifest["config"]["digest"]).get("config") or {}
        for layer in manifest["layers"]:
            if not DIGEST.fullmatch(layer["digest"]):
                raise ImageError("The downloaded image is damaged.")
            content = tar.extractfile("blobs/sha256/" + layer["digest"].split(":")[1])
            if "sha256:" + hashlib.file_digest(content, "sha256").hexdigest() != layer["digest"]:
                raise ImageError("The downloaded image is damaged.")
    return _parts(manifest), _defaults(config)


def _defaults(config):
    return {
        "env": dict(e.split("=", 1) for e in config.get("Env") or [] if "=" in e),
        "entrypoint": [*(config.get("Entrypoint") or []), *(config.get("Cmd") or [])],
        "cwd": config.get("WorkingDir") or "", "user": config.get("User") or "",
        "signal": config.get("StopSignal") or "SIGTERM", "volumes": sorted(config.get("Volumes") or {}),
        "ports": sorted(config.get("ExposedPorts") or {})}


def look(image, digest, wait=QUERY):
    """Defaults of image@digest without downloading its layers."""
    found = json.loads(run(["skopeo", "inspect", "--config", f"docker://{image}@{digest}"], wait))
    return _defaults(found.get("config") or {})


def created(image, tag, wait=QUERY):
    """When a version was made, in seconds."""
    found = json.loads(run(["skopeo", "inspect", "--config", f"docker://{image}:{tag}"], wait))
    return datetime.datetime.fromisoformat(found.get("created") or "1970-01-01T00:00:00Z").timestamp()


def _names(raw):
    found = json.loads(raw)
    names = found.get("Tags") if isinstance(found, dict) else None
    if not isinstance(names, list) or not all(isinstance(name, str) for name in names):
        raise ImageError("The registry sent a list of versions that could not be read.")
    return names


def tags(image, wait=TAGS):
    deadline = time.monotonic() + wait
    if image.startswith("ghcr.io/"):
        try:
            return _names(run(ghcr.command(image.removeprefix("ghcr.io/"), wait), wait))
        except CommandError as error:
            if error.code == ghcr.CODES[ghcr.TooMany]:
                raise ImageError("The registry says that it was asked too many times. Try again later.") from None
            if error.code == ghcr.CODES[ghcr.TooLong]:
                raise ImageError(f"The list of versions of {image} is too long to be read.") from None
            wait = deadline - time.monotonic()  # skopeo may have a key for it, or say what is wrong
            if error.code in (None, ghcr.CODES[ghcr.NoAnswer]) or wait < 1:
                raise ImageError(f"The registry of {image} did not answer. Try again later.") from None
    return _names(run(["skopeo", "list-tags", f"docker://{image}"], wait))


def pinned(image, digest, wait=QUERY):
    """Defaults of an image, making sure the digest is that of one platform and not of a list."""
    got, manifest = _raw(f"{image}@{digest}", wait)
    if got != digest or "layers" not in manifest:
        raise ImageError("That digest is not the one of a linux/amd64 image.")
    return look(image, digest, wait)


def fetch(image, digest, target, on_line=None):
    """Put image@digest in target and return its defaults."""
    target = Path(target)
    got, manifest = _raw(f"{image}@{digest}")
    if got != digest or "layers" not in manifest:
        raise ImageError("The registry answered with a different image.")
    temporary = target.with_name(target.name + ".part")
    try:
        if target.exists():
            try:
                parts, defaults = _read(target)
                if parts == _parts(manifest):
                    return defaults
            except (ImageError, OSError, KeyError, ValueError, tarfile.TarError):
                pass  # a damaged or foreign file is downloaded again
        run(["skopeo", "copy", f"docker://{image}@{digest}", f"oci-archive:{temporary}"], DOWNLOAD, on_line)
        try:
            parts, defaults = _read(temporary)
        except (OSError, KeyError, ValueError, tarfile.TarError) as error:
            raise ImageError("The downloaded image could not be read.") from error
        if parts != _parts(manifest):
            raise ImageError("The downloaded image does not match the reviewed one.")
        os.replace(temporary, target)
        return defaults
    finally:
        temporary.unlink(missing_ok=True)


def installed(state, vmid):
    try:
        return json.loads((Path(state) / "installed" / f"{vmid}.json").read_text())
    except FileNotFoundError:
        return None


def record(state, vmid, tag, digest, defaults, backup=None, name=None):
    folder = private_folder(private_folder(state) / "installed")
    write_json(folder / f"{vmid}.json", {"image": name, "tag": tag, "digest": digest, "defaults": defaults, "backup": backup})


def backups(state, vmid):
    """What is known of each backup made before a change: the version that was running then."""
    try:
        return json.loads((Path(state) / "installed" / f"{vmid}.backups.json").read_text())
    except FileNotFoundError:
        return []


def forget_backups(state, vmid):
    """They stay in their storage; the console no longer offers to go back to them."""
    (Path(state) / "installed" / f"{vmid}.backups.json").unlink(missing_ok=True)


def forget(state, vmid):
    """The app is gone, and its number may go to another one."""
    forget_backups(state, vmid)
    (Path(state) / "installed" / f"{vmid}.json").unlink(missing_ok=True)


def record_backup(state, vmid, volid, known, meta):
    others = [b for b in backups(state, vmid) if b["volid"] != volid]
    folder = private_folder(private_folder(state) / "installed")
    write_json(folder / f"{vmid}.backups.json", [*others, {
        "volid": volid, "tag": known["tag"], "digest": known["digest"], "defaults": known["defaults"], "meta": meta}])
