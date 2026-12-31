"""Paths and read-only questions about this Proxmox host."""
import hashlib
import json
import re
from dataclasses import dataclass
from pathlib import Path

from .conf import parse
from .run import run

ASK = 30


class NotListed(Exception):
    pass


def identity(conf):
    """What tells a container from another one that took its number. A restore keeps it."""
    meta = dict(part.split("=", 1) for part in (conf.get("meta") or "").split(",") if "=" in part)
    return meta.get("uid") or meta.get("ctime")


@dataclass(frozen=True)
class Host:
    state: Path = Path("/var/lib/oci-console")
    etc: Path = Path("/etc/oci-console")
    pve: Path = Path("/etc/pve")
    lxc: Path = Path("/var/lib/lxc")
    cache: Path = Path("/var/lib/vz/template/cache")
    proc: Path = Path("/proc")
    keys: Path = Path("/root/.ssh/authorized_keys")

    def app(self, vmid):
        """The app's file. Without one, this program does not touch the container."""
        refused = NotListed(f"Container {vmid} is not listed for OCI Console on this host.")
        if not re.fullmatch(r"[1-9]\d{2,8}", str(vmid)) or not self.allowed(vmid):
            raise refused
        try:
            app = json.loads((self.etc / "apps" / f"{vmid}.json").read_text())
        except FileNotFoundError:
            raise refused from None
        if app.get("vmid") != int(vmid):
            raise refused
        conf = self.conf(vmid) if app.get("uid") else None
        if conf is not None and identity(conf) != app["uid"]:
            raise NotListed(f"Number {vmid} now belongs to another container. Adopt it again to manage it.")
        return app

    def only(self):
        try:
            return " ".join((self.etc / "only").read_text().split())
        except FileNotFoundError:
            return None

    def allowed(self, vmid):
        """An administrator can limit the console to the numbers and ranges in the file 'only'."""
        if (only := self.only()) is None:
            return True
        lines = only.split()
        ranges = [re.fullmatch(r"(\d{1,9})(?:-(\d{1,9}))?", line, re.ASCII) for line in lines]
        return any(r and int(r[1]) <= int(vmid) <= int(r[2] or r[1]) for r in ranges)

    def conf(self, vmid):
        try:
            raw = (self.pve / "lxc" / f"{vmid}.conf").read_bytes()
        except FileNotFoundError:
            return None
        found = parse(raw.decode())
        found.digest = hashlib.sha1(raw).hexdigest()  # the one Proxmox computes
        return found

    def running(self, vmid):
        return run(["pct", "status", vmid], ASK).strip() == "status: running"

    def all_running(self):
        """{vmid: whether it runs} of all the containers. Asking for each one takes Proxmox almost a second every time."""
        rows = (line.split() for line in run(["pct", "list"], ASK).splitlines())
        return {int(row[0]): row[1] == "running" for row in rows if len(row) > 1 and row[0].isdigit()}

    def api(self, path, *options):
        return json.loads(run(["pvesh", "get", path, *options, "--output-format", "json"], ASK))
