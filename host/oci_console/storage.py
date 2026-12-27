"""How much of this host's disks each listed app takes, and which disk it is on. Looking changes nothing.

A disk here is one drive, or the drives that a volume group, a RAID or a ZFS pool puts together."""
import contextlib
import json
import os
import signal

from .conf import split_volume
from .host import ASK, NotListed
from .run import CommandError, StillRunning, run

NODE = "NAME,PATH,TYPE,SIZE,ROTA,MODEL,FSTYPE,LABEL"
LVM = ("lvmthin", "lvm")
MOST = 90  # seconds for everything: the console waits a bit more


@contextlib.contextmanager
def deadline(seconds):
    """Whatever was launched is ended too when the time is over, also if nobody waits for the answer any more."""
    def over(*_):
        raise StillRunning(f"Measuring the disks took more than {seconds} s.")  # nothing here takes it for a detail
    before = signal.signal(signal.SIGALRM, over)
    signal.alarm(seconds)
    try:
        yield
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, before)


def measure(host):
    with deadline(MOST):
        return look(host)


def look(host):
    mounts = json.loads(run(["findmnt", "-J", "-l", "-o", "TARGET,SOURCE,FSTYPE"], ASK))["filesystems"]
    drives, nodes = blocks()
    volumes, groups = lvm(nodes)
    pools = zfs(nodes)
    together(drives, [*(n["drives"] for n in nodes.values()), *groups.values(), *(p["drives"] for p in pools.values())])
    storages = {s["storage"]: s for s in host.api("/storage")}
    where = {"mounts": mounts, "nodes": nodes, "drives": drives, "groups": groups, "volumes": volumes, "pools": pools, "storages": storages}
    return {"disks": disks(where), "parts": parts(host, where)}


def blocks():
    """({drive: what it is}, {path: a block device and the drives under it})"""
    drives, nodes = {}, {}

    def walk(node, top):
        nodes.setdefault(node["path"], {**node, "drives": set()})["drives"].add(top["name"])
        for child in node.get("children") or []:
            walk(child, top)
    for top in json.loads(run(["lsblk", "-J", "-b", "-o", NODE], ASK))["blockdevices"]:
        if top["type"] == "disk" and not top["name"].startswith(("zd", "rbd", "nbd")) and top["size"]:
            drives[top["name"]] = {"name": top["name"], "model": (top["model"] or "").strip() or None, "size": top["size"], "ssd": not top["rota"], "disk": top["name"]}
            walk(top, top)
    return drives, nodes


def report(command, rows, columns):
    said = json.loads(run([command, "--reportformat", "json", "--units", "b", "--nosuffix", "-o", columns], ASK))
    return said["report"][0][rows]


def lvm(nodes):
    """({(group, volume): its bytes in use}, {group: its drives})"""
    groups, volumes = {}, {}
    for pv in report("pvs", "pv", "pv_name,vg_name"):
        if pv["vg_name"] and pv["pv_name"] in nodes:
            groups.setdefault(pv["vg_name"], set()).update(nodes[pv["pv_name"]]["drives"])
    for lv in report("lvs", "lv", "lv_name,vg_name,lv_size,data_percent,pool_lv,lv_layout,lv_dm_path"):
        size, thin = int(float(lv["lv_size"])), "thin" in lv["lv_layout"].split(",")
        volumes[lv["vg_name"], lv["lv_name"]] = {
            "bytes": round(size * float(lv["data_percent"] or 0) / 100) if thin else size,
            "inside": bool(lv["pool_lv"]), "path": lv["lv_dm_path"], "size": size}
    return volumes, groups


def zfs(nodes):
    """{pool: its size, its bytes in use and its drives}"""
    found = {}
    for node in nodes.values():
        if node["fstype"] == "zfs_member" and node["label"]:
            found.setdefault(node["label"], set()).update(node["drives"])
    if not found:
        return {}
    rows = (line.split("\t") for line in run(["zpool", "list", "-Hp", "-o", "name,size,allocated"], ASK).splitlines())
    return {name: {"size": int(size), "bytes": int(used), "drives": found[name]} for name, size, used in rows if name in found}


def together(drives, sets):
    """Drives that keep the same things are one disk, named after the first of them."""
    for names in sets:
        disks = {drives[name]["disk"] for name in names if name in drives}
        if len(disks) > 1:
            first = min(disks)
            for drive in drives.values():
                if drive["disk"] in disks:
                    drive["disk"] = first


def disk_of(where, names):
    return next((where["drives"][name]["disk"] for name in sorted(names or ()) if name in where["drives"]), None)


def within(path, folder):
    return path == folder or path.startswith(folder.rstrip("/") + "/")


def disk_at(where, path):
    """The disk of a path, or None if it is not one of this host."""
    found = None
    for mount in where["mounts"]:
        if within(path, mount["target"]) and (found is None or len(mount["target"]) >= len(found["target"])):
            found = mount
    if not found:
        return None
    source = (found["source"] or "").partition("[")[0]
    if found["fstype"] == "zfs":
        return disk_of(where, where["pools"].get(source.split("/")[0], {}).get("drives"))
    return disk_of(where, where["nodes"].get(source, {}).get("drives"))


def disks(where):
    units = {}  # {disk: [(size, bytes in use)]}

    def add(names, size, used):
        if disk := disk_of(where, names):
            units.setdefault(disk, []).append((size, used))
    measured = set()
    for mount in where["mounts"]:
        source = (mount["source"] or "").partition("[")[0]
        if source in where["nodes"] and source not in measured:
            try:
                room = os.statvfs(mount["target"])
            except OSError:
                continue
            measured.add(source)
            add(where["nodes"][source]["drives"], room.f_blocks * room.f_frsize, (room.f_blocks - room.f_bfree) * room.f_frsize)
    for (group, _), volume in where["volumes"].items():
        if not volume["inside"] and volume["path"] not in measured:
            add(where["groups"].get(group), volume["size"], volume["bytes"])
    for pool in where["pools"].values():
        add(pool["drives"], pool["size"], pool["bytes"])
    for path, node in where["nodes"].items():
        if node["fstype"] == "swap" and node["type"] != "lvm":
            add(node["drives"], node["size"], node["size"])
    names = {}
    for name, storage in sorted(where["storages"].items()):
        if disk := home(where, storage):
            names.setdefault(disk, []).append(name)
    found = []
    for disk in sorted({d["disk"] for d in where["drives"].values()}):
        mine = [{k: v for k, v in d.items() if k != "disk"} for d in where["drives"].values() if d["disk"] == disk]
        # Several drives may keep copies of each other: what fits is what they offer together.
        total = mine[0]["size"] if len(mine) == 1 else sum(size for size, _ in units.get(disk, []))
        used = sum(used for _, used in units.get(disk, []))
        found.append({"id": disk, "names": names.get(disk, []), "drives": mine, "total": max(total, used), "used": used})
    return found


def home(where, storage):
    """The disk where a storage of Proxmox is, or None if it is elsewhere."""
    if storage["type"] in LVM:
        return disk_of(where, where["groups"].get(storage.get("vgname")))
    if storage["type"] == "zfspool":
        return disk_of(where, where["pools"].get(storage["pool"].split("/")[0], {}).get("drives"))
    return disk_at(where, storage["path"]) if storage["type"] in ("dir", "btrfs") and storage.get("path") else None


def parts(host, where):
    """The disks of each listed app: its system, and each one of its data. On or off, they take the same."""
    found, seen = [], {}
    for file in sorted((host.etc / "apps").glob("*.json")):
        try:
            vmid = host.app(file.stem)["vmid"]
        except (NotListed, ValueError):
            continue
        if (conf := host.conf(vmid)) is None:
            continue
        rows = [("rootfs", "/", conf.get("rootfs") or ""), *((key, m["path"], conf.get(key)) for key, m in conf.mounts().items())]
        for key, path, value in rows:
            volume = split_volume(value)[0]
            disk, size = room(where, volume)
            part = {"kind": "system" if key == "rootfs" else "data", "vmid": vmid, "key": key, "path": path, "volume": volume, "disk": disk, "bytes": size}
            if volume in seen:  # two apps with the same disk: it counts for the first one
                part.update(bytes=None, same=seen[volume])
            seen.setdefault(volume, vmid)
            found.append(part)
    return found


def room(where, volume):
    """(disk, bytes in use) of a volume. None is what could not be known."""
    if volume.startswith("/"):
        return disk_at(where, os.path.realpath(volume)), None  # a folder of the host, which may be anything
    name, _, inside = volume.partition(":")
    storage = where["storages"].get(name)
    if not storage:
        return None, None
    disk, last = home(where, storage), inside.split("/")[-1]
    if disk is None:
        return None, None  # a server of the network that does not answer would keep us waiting
    try:
        if storage["type"] in LVM:
            return disk, where["volumes"].get((storage.get("vgname"), last), {}).get("bytes")
        if storage["type"] == "zfspool":
            return disk, int(run(["zfs", "get", "-Hp", "-o", "value", "used", f"{storage['pool']}/{last}"], ASK))
        path = run(["pvesm", "path", volume], ASK).strip()
        return disk, os.stat(path).st_blocks * 512 if os.path.isfile(path) else None
    except (CommandError, OSError, ValueError):
        return disk, None
