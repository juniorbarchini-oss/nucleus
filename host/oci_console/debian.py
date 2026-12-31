"""The containers with a whole Debian inside, which nobody updates with an image."""
import contextlib
import re
import time
from pathlib import Path

from . import ops
from .host import ASK, NotListed, identity
from .listing import tagged
from .run import run

SCRIPT = Path(__file__).with_name("debian.sh")
LOOK, SNAPSHOT = 100, 110
KEEP = 3 * 86400  # how long the snapshot of an update stays
OURS = re.compile(r"nucleus-[a-z2-7]{10}")


def fits(conf):
    return conf.get("ostype") in ("debian", "ubuntu") and not tagged(conf) and not conf.get("entrypoint") and conf.get("template") != "1"


def systems(host):
    running = host.all_running()
    found = []
    for file in sorted((host.pve / "lxc").glob("*.conf"), key=lambda f: f.stem.zfill(9)):
        conf = host.conf(file.stem)
        if conf is not None and fits(conf) and host.allowed(file.stem):
            found.append({"vmid": int(file.stem), "name": conf.get("hostname") or file.stem, "uid": identity(conf),
                          "running": running.get(int(file.stem), False)})
    return found


def _known(host, vmid):
    conf = host.conf(vmid)
    if conf is None or not fits(conf) or not host.allowed(vmid):
        raise NotListed(f"Container {vmid} is not a Debian that this console can update.")
    if not host.running(vmid):
        raise ops.Busy(f"{conf.get('hostname') or vmid} is off.")
    return conf


def _inside(vmid, *words, timeout=LOOK):
    return run(["pct", "exec", vmid, "--", "/bin/sh", "-c", SCRIPT.read_text(), "debian", *words], timeout)


def look(host, vmid, fresh=False):
    conf = _known(host, vmid)
    if fresh:
        _tidy(host, vmid, conf)
    return _inside(vmid, "look", "fresh" if fresh else "again")


def _tidy(host, vmid, conf, besides=None, older=KEEP):
    """Take away the snapshots of earlier updates. One that cannot go now goes another day."""
    for name, section in conf.sections.items():
        if OURS.fullmatch(name) and name != besides and time.time() - int(section.get("snaptime") or 0) > older:
            with contextlib.suppress(Exception), ops.lock(host.state):
                run(["pct", "delsnapshot", vmid, name], SNAPSHOT)


def update(host, vmid, op_id):
    """Start it, with a snapshot to go back to. Asking twice for the same one starts it once."""
    conf = _known(host, vmid)
    name = f"nucleus-{op_id}"
    if name not in conf.sections:
        if conf.get("lock"):
            raise ops.Busy(f"Proxmox has the container locked ({conf.get('lock')}).")
        with ops.lock(host.state):
            run(["pct", "snapshot", vmid, name, "--description", "Before the updates of Debian. Nucleus removes it after three days."], SNAPSHOT)
    said = _inside(vmid, "update", op_id).strip()
    if said != "started":
        raise ops.Busy("Another update is running there.")
    _tidy(host, vmid, host.conf(vmid), besides=name, older=0)
    return name


def status(host, vmid, op_id, start):
    _known(host, vmid)
    return _inside(vmid, "status", op_id, start)


def restart(host, vmid):
    conf = _known(host, vmid)
    if conf.get("lock"):
        raise ops.Busy(f"Proxmox has the container locked ({conf.get('lock')}).")
    if "busy" in _inside(vmid, "look", "again").splitlines():
        raise ops.Busy("Its updates are being installed.")
    run(["pct", "reboot", vmid, "--timeout", 60], SNAPSHOT)
