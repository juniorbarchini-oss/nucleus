"""How much room each app takes and on which disk. Looking changes nothing.

Every byte is counted once: a folder inside another one is apart from it, and a layer that several
images have is told by itself."""
import contextlib
import json
import os
import signal
import time

from .host import Failed
from .review import DOCKER, NETWORK, NOT_DATA, containers, special, within

CONTAINERD = "/var/lib/containerd"
FLAGS = "NAME,PATH,TYPE,SIZE,ROTA,MODEL"
MOST = 840  # seconds for everything: the console waits a bit more


@contextlib.contextmanager
def deadline(seconds, held=lambda: False, every=2):
    """What was launched ends too when the time is over, also if nobody waits for the answer any more, and
    when somebody begins to change the containers: that goes first."""
    end = time.monotonic() + seconds

    def look_up(*_):
        if time.monotonic() >= end:
            raise Failed(["sizes"], f"took more than {seconds} s")
        if held():
            raise Failed(["sizes"], "stopped, because the containers of this host are being updated. It is done again later")
    before = signal.signal(signal.SIGALRM, look_up)
    signal.setitimer(signal.ITIMER_REAL, min(every, seconds), min(every, seconds))
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, before)


def sizes(host):
    if host.held():
        raise Failed(["sizes"], "waits, because the containers of this host are being updated")
    with deadline(MOST, host.held):
        return look(host)


def look(host):
    mounts = json.loads(host.run(["findmnt", "-J", "-l", "-o", "TARGET,SOURCE,FSTYPE"]))["filesystems"]
    found, whole = containers(host), host.docker("/v1.44/system/df")
    places = folders(found, lambda path: ((mount_of(mounts, path) or {}).get("fstype") or "").startswith(NETWORK))
    room = host.weigh([p["source"] for p in places if not p["far"]])
    here = disks(host, mounts)
    known = {d["id"] for d in here}
    parts = images(found, whole, disk_of(mounts, store(host)))
    parts += [{"kind": "data", "type": p["type"], "source": p["name"] or p["source"], "disk": disk_of(mounts, p["source"]),
               "bytes": room.get(p["source"]), "users": sorted(p["users"]), "network": p["far"]} for p in places]
    for part in parts:
        part["disk"] = part["disk"] if part["disk"] in known else None
    return {"disks": here, "parts": parts}


def device(mount):
    """The disk of a mount, or None if it is not one of this host. A subvolume is written after it."""
    source = (mount["source"] or "").partition("[")[0]
    return source if source.startswith("/dev/") else None


def mount_of(mounts, path):
    """Where a path is. Of two mounts in the same place, the last one is seen."""
    found = None
    for mount in mounts:
        if within(path, mount["target"]) and (found is None or len(mount["target"]) >= len(found["target"])):
            found = mount
    return found


def disk_of(mounts, path):
    mount = mount_of(mounts, path)
    return device(mount) if mount else None


def disks(host, mounts):
    """The file systems of this host's own disks, by where they are mounted, and the drives under each one."""
    drives = {}

    def walk(node, top):
        drives.setdefault(node["path"], {})[top["name"]] = {"name": top["name"], "model": (top["model"] or "").strip() or None, "size": top["size"], "ssd": not top["rota"]}
        for child in node.get("children") or []:
            walk(child, top)
    for top in json.loads(host.run(["lsblk", "-J", "-b", "-o", FLAGS]))["blockdevices"]:
        if top["type"] == "disk":
            walk(top, top)
    seen = {}
    for mount in mounts:
        source, target = device(mount), mount["target"]
        if source in drives and not within(target, "/boot") and (source not in seen or len(target) < len(seen[source])):
            seen[source] = target
    found = []
    for source, target in sorted(seen.items(), key=lambda item: item[1]):
        if room := host.capacity(target):
            found.append({"id": source, "names": [target], "drives": list(drives[source].values()), "total": room[0], "used": room[1]})
    return found


def store(host):
    """Where Docker keeps its images: its own folder, or the one of containerd."""
    info = json.loads(host.run(["docker", "info", "--format", "{{json .}}"]))
    outside = any("io.containerd.snapshotter" in str(value) for _, value in info.get("DriverStatus") or [])
    return CONTAINERD if outside else info.get("DockerRootDir") or os.path.dirname(DOCKER)


def images(found, whole, disk):
    """What only one image has goes to its containers. The layers of several images, and what nobody uses, go apart."""
    users = {}
    for c in found:
        users.setdefault(c.image_id, []).append(c.name)
    alone = {i["Id"]: max(0, i["Size"] - max(0, i.get("SharedSize") or 0)) for i in whole.get("Images") or []}
    idle = sum(size for image, size in alone.items() if image not in users)
    idle += sum(c["Size"] for c in whole.get("BuildCache") or [] if not c.get("Shared"))
    written = {c["Id"]: c.get("SizeRw") or 0 for c in whole.get("Containers") or []}
    part = lambda kind, size, who, source=None: {"kind": kind, "type": None, "source": source, "disk": disk, "bytes": size, "users": sorted(who)}
    return [
        *(part("image", alone.get(image), who, next(c.ref for c in found if c.image_id == image)) for image, who in sorted(users.items(), key=lambda item: item[1])),
        *(part("layer", written.get(c.id), [c.name]) for c in sorted(found, key=lambda c: c.name)),
        part("layers", max(0, (whole.get("LayersSize") or 0) - sum(alone.values())), []),
        part("unused", idle, []),
    ]


def folders(found, far):
    """Each folder or volume that a container keeps data in, the deepest first, and everybody who sees it.
    One of the network is only named: just asking for it waits for a server that may be off."""
    real = lambda path: os.path.normpath(path) if far(path) else os.path.realpath(path)
    homes = {c.project.name: real(c.project.directory) for c in found if c.project}
    places, sees = {}, []
    for c in found:
        mine = c.project.name if c.project else None
        for m in c.mounts:
            if m.get("Type") not in ("bind", "volume") or not m.get("Source"):
                continue
            source = real(m["Source"])
            away = far(source)
            if any(within(source, skip) for skip in (*NOT_DATA, "/usr/share/zoneinfo")) or not away and (special(source) or not os.path.exists(source)):
                continue
            # One that looks at the folders of every app, as a monitor does, does not use their data.
            if within(DOCKER, source) or any(within(home, source) for name, home in homes.items() if name != mine):
                continue
            try:
                info = None if away else os.stat(source)
            except OSError:
                continue  # it went away meanwhile
            place = places.setdefault((info.st_dev, info.st_ino) if info else source, {"source": source, "name": m.get("Name"), "type": m["Type"], "far": away, "users": set()})
            sees.append((place["source"], c.name))
    for place in places.values():
        place["users"] = {name for source, name in sees if within(place["source"], source)}
    return sorted(places.values(), key=lambda p: (-p["source"].count("/"), p["source"]))
