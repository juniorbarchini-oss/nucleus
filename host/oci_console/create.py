"""A new app from an image. Until it is published, a failure removes everything it made."""
import ipaddress
import json
import posixpath
import re

from . import image as images
from . import listing
from .check import inside
from .check import shortage
from .engine import COPY, Refused, Unsafe, Work, storable
from .host import ASK, identity
from .listing import Invalid
from .run import CommandError

NAME = re.compile(r"[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?", re.ASCII)
BRIDGE = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,14}", re.ASCII)
PATH = re.compile(r"(?:/[\w.@+\-]+)+", re.ASCII)
WHOLE = {"rootfs_gb": (1, 1024), "memory_mb": (16, 1 << 20), "cores": (1, 128)}


def _path(value):
    if not isinstance(value, str) or not PATH.fullmatch(value) or posixpath.normpath(value) != value:
        raise Invalid("A folder is not valid. Use a full path such as /data.")
    return value


def _number(value, low, high, name):
    if type(value) is not int or not low <= value <= high:
        raise Invalid(f"The value of '{name}' must be between {low} and {high}.")


def valid(wanted):
    """Refuse anything malformed. Returns the app file and the container's details, without variable values."""
    listing.matching(wanted, {
        "name": NAME, "image": listing.REPOSITORY, "tag": listing.TAG, "digest": images.DIGEST, "storage": listing.STORAGE,
        "backup_storage": listing.STORAGE, "bridge": BRIDGE, "rootfs_gb": None, "memory_mb": None, "cores": None,
        "ip": None, "gateway": None, "env": None, "mounts": None, "ephemeral": None, "stateless": None, "health": None})
    for name, limits in WHOLE.items():
        _number(wanted[name], *limits, name)
    try:
        own = ipaddress.IPv4Interface(wanted["ip"])
        gateway = ipaddress.IPv4Address(wanted["gateway"])
        if "/" not in wanted["ip"] or gateway not in own.network or own.ip in (
                gateway, own.network.network_address, own.network.broadcast_address):
            raise ValueError
    except (ValueError, TypeError):
        raise Invalid("The address must look like 192.168.1.20/24, with a gateway in the same network.") from None
    if not isinstance(wanted["mounts"], list) or not isinstance(wanted["ephemeral"], list) or len(wanted["mounts"]) > 32:
        raise Invalid("The list of disks is not valid.")
    for mount in wanted["mounts"]:
        if not isinstance(mount, dict) or set(mount) != {"path", "gb"}:
            raise Invalid("Each disk needs a folder and a size.")
        _number(mount["gb"], 1, 1 << 16, "gb")
    paths = [_path(mount["path"]) for mount in wanted["mounts"]]
    if any(inside(a, [b]) for i, a in enumerate(paths) for j, b in enumerate(paths) if i != j):
        raise Invalid("Two disks use the same folder, or one is inside the other.")
    if type(wanted["stateless"]) is not bool or wanted["stateless"] == bool(paths):
        raise Invalid("Give the app a disk for its data, or say that it keeps none.")
    if not isinstance(wanted["env"], dict):
        raise Invalid("The variables are not valid.")
    try:
        storable(wanted["env"])
    except Refused as error:
        raise Invalid(str(error)) from None
    listing.check_health(wanted["health"], str(own.ip))
    app = {"name": wanted["name"], "image": wanted["image"], "data_paths": paths,
           "ephemeral": [_path(p) for p in wanted["ephemeral"]], "backup_storage": wanted["backup_storage"],
           "stage_storage": wanted["storage"], "health": wanted["health"]}
    return app, {k: wanted[k] for k in ("storage", "rootfs_gb", "memory_mb", "cores", "bridge", "ip", "gateway", "mounts")}


class Create(Work):
    steps = ("check", "image", "create", "variables", "start", "health", "publish", "cleanup")
    outcome = "created"

    def permitted(self):
        return self.host.allowed(self.vmid) and self.host.conf(self.vmid) is None

    def check(self):
        spec = self.data["spec"]
        self.new = images.pinned(self.app["image"], self.data["digest"])
        for path in self.new["volumes"]:
            if not inside(path, self.app["data_paths"]) and path.rstrip("/") not in self.app["ephemeral"]:
                raise Refused(f"The image keeps data in {path}. Give it a disk, or mark it as not important.")
        bridges = self.host.api("/nodes/localhost/network", "--type", "any_bridge")
        if spec["bridge"] not in [b["iface"] for b in bridges]:
            raise Refused(f"This host has no bridge {spec['bridge']}.")
        storages = {s["storage"]: s for s in self.host.api("/nodes/localhost/storage")}
        if not storages.get(self.app["backup_storage"], {}).get("active"):
            raise Refused(f"Backup storage '{self.app['backup_storage']}' is not available.")
        size = (spec["rootfs_gb"] + sum(m["gb"] for m in spec["mounts"])) << 30
        if lack := shortage(self.host, storages, spec["storage"], size):
            raise Refused(lack)
        address = spec["ip"].split("/")[0]
        try:
            self.run("ping", "-c", "1", "-W", "1", address, timeout=ASK)
        except CommandError:
            return  # silence proves little, but an answer proves it is taken
        raise Refused(f"Something already answers at {address}.")

    def create(self):
        spec = self.data["spec"]
        self.op.update(creating=True)
        disks = [part for n, m in enumerate(spec["mounts"])
                 for part in (f"--mp{n}", f"{spec['storage']}:{m['gb']},mp={m['path']},backup=1")]
        self.run("pct", "create", self.vmid, f"local:vztmpl/{self.archive.name}", "--hostname", self.app["name"],
                 "--description", self.mark, "--rootfs", f"{spec['storage']}:{spec['rootfs_gb']}", *disks,
                 "--net0", f"name=eth0,bridge={spec['bridge']},host-managed=1,ip={spec['ip']},gw={spec['gateway']}",
                 "--memory", spec["memory_mb"], "--swap", "0", "--cores", spec["cores"], "--tags", "oci",
                 "--unprivileged", "1", "--onboot", "0", timeout=COPY, show=True)
        self.app["uid"] = identity(self.conf())
        self.op.update(app=self.app)

    def variables(self):
        live, wanted = self.conf(), self.op.input().get("set", {})
        env = {**live.env(), **wanted}
        if env == live.env():
            return
        self.run("oci-console-set-options", stdin=json.dumps(
            {"vmid": self.vmid, "digest": live.digest, "env": env, "entrypoint": live.get("entrypoint") or ""}))
        if self.conf().env() != env or self.conf().get("entrypoint") != live.get("entrypoint"):
            raise Refused("Proxmox did not keep the variables.")
        for name in sorted(wanted):
            self.say(f"{name}: set")

    def publish(self):
        self.op.update(granted=True)
        listing.grant(self.host, self.vmid)
        self.op.update(committed=True, defaults=self.new)
        self.settle()

    def settle(self):
        """Every step can be repeated."""
        if identity(self.conf()) != self.app["uid"]:
            raise Unsafe(f"Container {self.vmid} is no longer the one that was created, so it was left alone.")
        images.record(self.host.state, self.vmid, self.data["tag"], self.data["digest"], self.data["defaults"],
                      name=self.app["image"])
        listing.write(self.host, self.app)
        self.run("pct", "set", self.vmid, "--onboot", "1")
        if self.conf().description == self.mark:
            self.run("pct", "set", self.vmid, "--delete", "description")

    def cleanup(self):
        self.clean_temporary()
        self.op.finish(self.outcome, self.good_news())

    def good_news(self):
        return f"{self.app['name']} is running on {self.data['tag']}."

    def back(self, reason):
        if self.data.get("committed"):
            self.settle()
            if not self.running():
                self.run("pct", "start", self.vmid, show=True)
            self.clean_temporary()
            return self.outcome, self.good_news()
        self.op.step("remove")
        if self.data.get("creating") and self.host.conf(self.vmid) is not None:
            if self.conf().description != self.mark:
                raise Unsafe(f"Container {self.vmid} does not carry this operation's mark, so it was left alone.")
            if self.running():
                self.run("pct", "stop", self.vmid)
            self.run("pct", "destroy", self.vmid)
        if self.data.get("granted"):
            listing.revoke(self.host, self.vmid)
        left = self.clean_temporary()
        return "removed", f"{reason} " + (f"Remove by hand: {', '.join(left)}." if left else "Nothing was left behind.")

    def explain(self):
        self.say(f"Look at container {self.vmid} on the host: pct config {self.vmid}")
        self.say(f"When it is solved, run on this host as root: oci-console resolve {self.op.id}")
