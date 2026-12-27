"""Decide whether an update is safe, and whether an app is healthy."""
import json
import re
import socket
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import NamedTuple

from . import image as images
from . import listing, ops
from .conf import raw_options, split_volume
from .host import ASK, NotListed  # noqa: F401  (NotListed is part of this module's interface)
from .run import CommandError, run

UNITS = {"K": 1 << 10, "M": 1 << 20, "G": 1 << 30, "T": 1 << 40}
METADATA_LIMIT = 80
GOOD_ANSWERS = 3


class Problem(NamedTuple):
    code: str
    message: str


def _size(value):
    found = re.fullmatch(r"(\d+(?:\.\d+)?)([KMGT]?)", split_volume(value)[1].get("size", ""))
    return int(float(found[1]) * UNITS.get(found[2], 1)) if found else 0


def inside(path, mounts):
    path = path.rstrip("/")
    return any(path == m or path.startswith(m + "/") for m in (m.rstrip("/") for m in mounts) if m)


def preflight(host, app, new, current=None, copies=()):
    """Every reason not to change app to an image with the defaults in new.

    copies are the disks that a temporary container needs besides the system's.
    """
    vmid, found = app["vmid"], []

    def problem(code, message):
        found.append(Problem(code, message))

    live = host.conf(vmid)
    if live is None:
        return [Problem("no-container", f"Container {vmid} does not exist on this host.")]

    if any(op.vmid == vmid and op.id != current for op in ops.unfinished(host.state)):
        problem("unfinished", "An earlier operation on this app did not finish. Resolve it first.")
    if "oci" not in re.split(r"[;, ]", live.get("tags") or ""):
        problem("not-oci", "The container does not have the 'oci' tag.")
    if live.get("lock"):
        problem("locked", f"Proxmox has the container locked ({live.get('lock')}).")
    if "pve:pending" in live.sections:
        problem("pending-changes", "The container has pending changes. Restart it or revert them.")
    if live.get("template") == "1":
        problem("template", "The container is a template.")
    if live.get("unprivileged") != "1":
        problem("privileged", "Only unprivileged containers can be updated.")
    raw = [key for key in live.keys() if key.startswith("lxc.")]
    if live.get("hookscript") or any(key.startswith("lxc.hook") for key in raw):
        problem("hookscript", "The container uses a hook script.")
    if {"lxc.idmap", "lxc.id_map"} & set(raw):
        problem("custom-id-map", "The container uses a custom user ID map.")

    mounts = live.mounts()
    disks = {key: m for key, m in mounts.items() if not m["volume"].startswith("/")}
    if (len(disks) < len(mounts) or any(key.startswith(("lxc.mount", "lxc.rootfs")) for key in raw)
            or any(re.fullmatch(r"dev\d+", key) for key in live.keys())):
        problem("host-mount", "The container uses folders or devices of the host.")
    for key, mount in disks.items():
        if not mount["backup"]:
            problem("disk-without-backup", f"Disk {key} ({mount['path']}) is not included in backups.")
    if any(re.fullmatch(r"unused\d+", key) for key in live.keys()):
        problem("detached-disk", "The container has a detached disk. Attach it or remove it.")
    if not host.api(f"/nodes/localhost/lxc/{vmid}/feature", "--feature", "snapshot").get("hasFeature"):
        problem("no-snapshot-support", "The container's storage does not support snapshots.")

    good = []
    for path in app.get("data_paths", []):
        if not path.startswith("/") or ".." in path.split("/") or path.rstrip("/") == "":
            problem("bad-data-path", f"'{path}' is not a valid data folder.")
        else:
            good.append(path)
    lost = app.get("ephemeral", [])  # the person said these do not matter
    for path in dict.fromkeys(p.rstrip("/") for p in [*good, *new["volumes"]] if p.rstrip("/") not in lost):
        if not inside(path, [m["path"] for m in mounts.values()]):
            problem("data-in-root", f"{path} holds data but is not on its own disk, so an update would erase it.")

    installed = images.installed(host.state, vmid)
    if installed is None:
        problem("installed-unknown", "The installed image is not recorded. Adopt the app first.")
    else:
        old = installed["defaults"]
        if old["volumes"] != new["volumes"]:
            problem("volumes-changed", "The new image keeps its data in different folders.")
        if raw_options(old) != raw_options(new):
            problem("oci-options-changed", "The new image changes its user, working folder or stop signal.")

    try:
        listing.check_health(app["health"], listing.address(live))
    except listing.Invalid as error:
        problem("health-address", str(error))
    _storage(host, app, live, disks, copies, problem)
    if any(r.get("sid") == f"ct:{vmid}" for r in host.api("/cluster/ha/resources")):
        problem("high-availability", "The container is managed by Proxmox high availability.")
    return found


def _storage(host, app, live, disks, copies, problem):
    storages = {s["storage"]: s for s in host.api("/nodes/localhost/storage")}
    if not storages.get(app["backup_storage"], {}).get("active"):
        problem("backup-storage-offline", f"Backup storage '{app['backup_storage']}' is not available.")
    root = live.get("rootfs") or ""
    needed = {app["stage_storage"]: _size(root)}
    for value in [root, *(live.get(key) for key in disks), *copies]:
        name = value.split(":")[0]
        needed[name] = needed.get(name, 0) + _size(value)
    for name, size in needed.items():
        if lack := shortage(host, storages, name, size):
            problem("not-enough-space", lack)


def shortage(host, storages, name, size):
    """What keeps a storage from taking that many more bytes, or None."""
    storage = storages.get(name, {})
    if not storage.get("active") or storage.get("avail", 0) < size:
        return f"Storage '{name}' needs {size / UNITS['G']:.1f} GiB free."
    if storage["type"] == "lvmthin":
        pool = host.api(f"/storage/{name}")
        report = json.loads(run(["lvs", "--reportformat", "json", "-o", "metadata_percent",
                                 f"{pool['vgname']}/{pool['thinpool']}"], ASK))
        if float(report["report"][0]["lv"][0]["metadata_percent"]) >= METADATA_LIMIT:
            return f"The metadata of thin pool '{name}' is nearly full."
    return None


class SameServer(urllib.request.HTTPRedirectHandler):
    """Follows a page only within the server that was asked, so that a container cannot send this host elsewhere."""

    def redirect_request(self, request, page, code, message, headers, url):
        if (there := urllib.parse.urlsplit(url).hostname) != urllib.parse.urlsplit(request.full_url).hostname:
            page.close()
            raise ValueError(f"the page sends to another server, {there}")
        return super().redirect_request(request, page, code, message, headers, url)


def answers(health):
    """None if the app answers well, or what is wrong."""
    kind = health["type"]
    try:
        if kind == "tcp":
            socket.create_connection((health["host"], health["port"]), 5).close()
        elif kind == "http":
            # Home servers often have their own certificates; this only asks whether the app is up.
            context = ssl.create_default_context()
            context.check_hostname, context.verify_mode = False, ssl.CERT_NONE
            opener = urllib.request.build_opener(
                urllib.request.ProxyHandler({}), SameServer(), urllib.request.HTTPSHandler(context=context))
            with opener.open(health["url"], timeout=5) as page:
                body = page.read(1 << 20).decode("utf-8", "replace")
            if health.get("expect") and not re.search(health["expect"], body):
                return "The page does not have the expected text."
        elif kind != "running":
            return f"Unknown health check '{kind}'."
    except urllib.error.HTTPError as error:
        error.close()
        return f"The page answered with error {error.code}."
    except (OSError, ValueError) as error:
        return f"No answer ({getattr(error, 'reason', None) or error})."
    return None


def healthy(host, app, timeout=120, every=2):
    """Good answers in a row, with the container running at each one."""
    deadline, good = time.monotonic() + timeout, 0
    while True:
        try:
            if not host.running(app["vmid"]):
                return False, "The container is not running."
            wrong = answers(app["health"])
            if not wrong and not host.running(app["vmid"]):
                return False, "The container is not running."
        except CommandError as error:
            wrong = str(error)
        good = 0 if wrong else good + 1
        if good == GOOD_ANSWERS:
            return True, "The app answers."
        if time.monotonic() + every > deadline:
            return False, wrong or "The app did not stay up."
        time.sleep(every)
