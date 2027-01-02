"""One fake for every Proxmox tool the engine uses. State lives in the folder above the tool's own.

Volumes are folders, snapshots are copies and a mount is a symlink, so the real
rsync runs over real files. The rules it enforces were read in Proxmox VE 9.3.

A test starts dozens of these. fake_entry.py answers the most frequent questions; the rest comes
here, and whatever only some tools need is imported when it is used.
"""
import json
import os
import re
import signal
import sys
from pathlib import Path

from oci_console.conf import ENV, parse, split_volume

ROOT = Path(sys.argv[0]).parents[1]


class Later:
    """A module imported at its first use."""

    def __init__(self, name):
        self.name = name

    def __getattr__(self, key):
        return getattr(__import__(self.name), key)


hashlib, shutil, subprocess = Later("hashlib"), Later("shutil"), Later("subprocess")


def die(text, code=255):
    print(text, file=sys.stderr)
    sys.exit(code)


def fault(name):
    faults = json.loads((ROOT / "faults.json").read_text())
    return faults.get(name)


def kill_caller():
    os.kill(os.getppid(), signal.SIGKILL)
    sys.exit(1)


class Ct:
    def __init__(self, vmid):
        self.id = str(vmid)
        self.path = ROOT / "pve/lxc" / f"{self.id}.conf"
        if not self.path.exists():
            die(f"Configuration file 'nodes/fake/lxc/{self.id}.conf' does not exist", 2)
        self.conf = parse(self.path.read_text())

    def put(self, key, value):
        self.conf.items = [i for i in self.conf.items if i[0] != key]
        if value is not None:
            self.conf.items.append((key, value))

    def save(self):
        out = [f"#{line}" for line in self.conf.description.split("\n") if line]
        out += [f"{k}: {v}" for k, v in self.conf.items]
        for name, section in self.conf.sections.items():
            out += ["", f"[{name}]"] + [f"{k}: {v}" for k, v in section.items]
        self.path.write_text("\n".join(out) + "\n")

    def unlocked(self):
        if self.conf.get("lock"):
            die(f"CT is locked ({self.conf.get('lock')})")

    @property
    def flag(self):
        return ROOT / "run" / self.id

    @property
    def root(self):
        return ROOT / "lxc" / self.id / "rootfs"

    def volumes(self, items=None):
        out = {}
        for key, value in items or self.conf.items:
            if key == "rootfs" or re.fullmatch(r"mp\d+", key):
                volume, options = split_volume(value)
                out[key] = (volume.split(":")[1], options.get("mp", "/"), options.get("backup") == "1")
        return out


def vol(name):
    return ROOT / "vols" / name


def options(args):
    found, rest, i = {}, [], 0
    while i < len(args):
        if args[i].startswith("--"):
            found[args[i][2:]] = args[i + 1]
            i += 2
        else:
            rest.append(args[i])
            i += 1
    return found, rest


def pct(args):
    verb, vmid = args[0], args[1]
    opts, rest = options(args[2:])
    if verb == "create":
        target = ROOT / "pve/lxc" / f"{vmid}.conf"
        if target.exists():
            die(f"unable to create CT {vmid}: CT {vmid} already exists")
        from tests.images import read_layer
        files, _behaviour, config = read_layer(ROOT / "cache" / rest[0].split("/")[-1])
        name = f"vm-{vmid}-disk-0"
        for path, content in files.items():
            file = vol(name) / path.lstrip("/")
            file.parent.mkdir(parents=True, exist_ok=True)
            file.write_text(content)
            os.utime(file, (1, 1))  # as reproducible images do
        (vol(name) / ".behaviour").write_text(json.dumps(_behaviour))
        for path in config.get("Volumes") or {}:
            (vol(name) / path.lstrip("/")).mkdir(parents=True, exist_ok=True)
        storage, size = opts["rootfs"].split(":")
        disks = []
        for key in (k for k in opts if re.fullmatch(r"mp\d+", k)):
            place, *more = opts[key].split(",")
            disk = f"vm-{vmid}-disk-{len(disks) + 1}"
            vol(disk).mkdir()
            disks.append(f"{key}: {place.split(':')[0]}:{disk},{','.join(more)},size={place.split(':')[1]}G")
        lines = [f"#{line}" for line in opts.get("description", "").split("\n") if line]
        lines += [f"hostname: {opts['hostname']}", f"onboot: {opts['onboot']}", f"meta: ctime=1,uid=stage{vmid}",
                  f"rootfs: {storage}:{name},size={size}G", f"unprivileged: {opts['unprivileged']}",
                  "entrypoint: " + " ".join((config.get("Entrypoint") or []) + (config.get("Cmd") or []))]
        lines += disks + [f"{k}: {opts[k]}" for k in ("net0", "memory", "swap", "cores", "tags") if k in opts]
        lines += [f"{ENV}: {e}" for e in config.get("Env") or []]
        lines += [f"lxc.init.cwd: {config.get('WorkingDir') or '/'}", "lxc.signal.halt: SIGTERM"]
        target.write_text("\n".join(lines) + "\n")
        return
    if verb == "restore":
        target = ROOT / "pve/lxc" / f"{vmid}.conf"
        if target.exists():
            die(f"unable to restore CT {vmid} - CT {vmid} already exists")
        folder = stored(rest[0])
        saved = parse((folder / "pct.conf").read_text())
        saved.description = opts.pop("description", saved.description)
        for n, (key, value) in enumerate(i for i in list(saved.items) if i[0] == "rootfs" or re.fullmatch(r"mp\d+", i[0])):
            storage, size = opts[key].split(",")[0].split(":")
            shutil.copytree(folder / "vols" / split_volume(value)[0].split(":")[1], vol(f"vm-{vmid}-disk-{n}"), symlinks=True)
            more = [part for part in opts.pop(key).split(",")[1:]]
            saved.items = [i for i in saved.items if i[0] != key] + [
                (key, ",".join([f"{storage}:vm-{vmid}-disk-{n}", *more, f"size={size}G"]))]
        saved.items = [i for i in saved.items if i[0] not in opts] + list(opts.items())
        if fault("restore"):  # the name of a disk that does not come back
            saved.items = [i for i in saved.items if i[0] != fault("restore")]
        target.write_text("")
        ct = Ct(vmid)
        ct.conf = saved
        ct.save()
        return
    ct = Ct(vmid)
    if verb == "start":
        ct.unlocked()
        if ct.flag.exists():
            die("CT already running")
        volumes = ct.volumes()
        behaviour = json.loads((vol(volumes["rootfs"][0]) / ".behaviour").read_text())
        for path, content in (behaviour.get("write") or {}).items():
            name, mount, _ = max((v for v in volumes.values() if path.startswith(v[1])), key=lambda v: len(v[1]))
            (vol(name) / os.path.relpath(path, mount)).write_text(content)
        if not behaviour.get("crash"):
            ct.flag.touch()
    elif verb == "exec":
        if not ct.flag.exists():
            die(f"CT {vmid} not running", 255)
        if fault("shell"):
            die('lxc-attach: Failed to exec "/bin/sh"', fault("shell"))
        if fault("inside"):  # really, on this computer
            sys.stdout.flush()
            sys.exit(subprocess.run(args[args.index("--") + 1:]).returncode)
    elif verb == "df":
        if not ct.flag.exists():
            die("CT is not running")
        print("MP     Volume               Size   Used Avail Use% Path")
        for key, (name, path, _) in ct.volumes().items():
            print(f"{key:6} hdd2:{name} 1.0G   1.0M 900.0M  0.1 {path}")
    elif verb in ("shutdown", "stop"):
        ct.unlocked()
        if not ct.flag.exists():
            die(f"CT {vmid} not running")
        if verb == "shutdown" and fault("shutdown"):
            if fault("shutdown") == "late":
                subprocess.Popen(["/bin/sh", "-c", f"sleep 0.4; rm '{ct.flag}'"], start_new_session=True,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
            die("container did not stop")
        ct.flag.unlink()
    elif verb == "reboot":
        ct.unlocked()
    elif verb == "set":
        ct.unlocked()
        if opts == {"delete": "description"}:
            ct.conf.description, opts = "", {}
        for key, value in opts.items():
            ct.put(*((value, None) if key == "delete" else (key, value)))
        ct.save()
    elif verb == "unlock":
        ct.put("lock", None)
        ct.save()
    elif verb == "mount":
        ct.unlocked()
        if ct.flag.exists():
            die("cannot mount a running container")
        ct.put("lock", "mounted")
        ct.save()
        volumes = ct.volumes()
        ct.root.parent.mkdir(parents=True, exist_ok=True)
        base = vol(volumes.pop("rootfs")[0])
        ct.root.symlink_to(base)
        for name, path, _ in volumes.values():
            if fault("mount") == "no-data":
                continue
            inside = base / path.lstrip("/")
            inside.mkdir(parents=True, exist_ok=True)
            inside.rename(str(inside) + ".under")
            inside.symlink_to(vol(name))
        print(f"mounted CT {vmid} in '{ct.root}'")
    elif verb == "unmount":
        if ct.conf.get("lock") != "mounted":
            die("not mounted")
        if fault("unmount"):
            die("target is busy")
        volumes = ct.volumes()
        base = vol(volumes.pop("rootfs")[0])
        for name, path, _ in volumes.values():
            inside = base / path.lstrip("/")
            if inside.is_symlink():
                inside.unlink()
                under = Path(str(inside) + ".under")
                under.rename(inside) if under.exists() else inside.mkdir()
            else:  # the sync went over the data
                shutil.rmtree(vol(name))
                vol(name).mkdir()
        ct.root.unlink(missing_ok=True)
        ct.put("lock", None)
        ct.save()
    elif verb == "snapshot":
        ct.unlocked()
        name = rest[0]
        items = [i for i in ct.conf.items if i[0] != "parent"]
        section = parse("")
        section.items = items + [("snaptime", "1")]
        ct.conf.sections[name] = section
        for position, (volume, _, _) in enumerate(ct.volumes().values()):
            if position == 1 and fault("snapshot"):
                section.items.append(("snapstate", "prepare"))
                ct.put("lock", "snapshot")
                ct.save()
                kill_caller() if fault("snapshot") == "kill" else die("snapshot failed")
            shutil.copytree(vol(volume), ROOT / "snaps" / name / volume, symlinks=True)
        ct.put("parent", name)
        ct.save()
    elif verb == "rollback":
        ct.unlocked()
        name = rest[0]
        section = ct.conf.sections.get(name)
        if section is None or section.get("snapstate"):
            die(f"snapshot '{name}' does not exist or is incomplete")
        if fault("rollback") == "refused":
            die("rollback refused")
        ct.flag.unlink(missing_ok=True)
        ct.put("lock", "rollback")
        ct.save()
        for position, (volume, _, _) in enumerate(ct.volumes(section.items).values()):
            shutil.rmtree(vol(volume))
            if position == 1 and fault("rollback"):
                kill_caller() if fault("rollback") == "kill" else die("no space left")
            shutil.copytree(ROOT / "snaps" / name / volume, vol(volume), symlinks=True)
        ct.conf.items = [i for i in section.items if i[0] != "snaptime"] + [("parent", name)]
        ct.save()
    elif verb == "delsnapshot":
        name = rest[0]
        if fault("delsnapshot"):
            die("cannot remove snapshot")
        if name not in ct.conf.sections:
            die("snapshot does not exist")
        ct.unlocked()
        gone = [v for v, _, _ in ct.volumes().values() if not (ROOT / "snaps" / name / v).exists()]
        if (gone and opts.get("force") != "1") or fault("half-delete"):
            ct.put("lock", "snapshot-delete")
            ct.conf.sections[name].items.append(("snapstate", "delete"))
            shutil.rmtree(ROOT / "snaps" / name / next(iter(ct.volumes().values()))[0], ignore_errors=True)
            ct.save()
            die("lvremove failed")
        del ct.conf.sections[name]
        ct.put("parent", None)
        shutil.rmtree(ROOT / "snaps" / name, ignore_errors=True)
        ct.save()
    elif verb == "destroy":
        ct.unlocked()
        if ct.flag.exists():
            die("CT is running")
        planned = fault("destroy")
        if planned == "refused":
            die("can't remove CT - protection mode enabled")
        for name, _, _ in ct.volumes().values():
            if planned == "leaves-disk":
                planned = None  # Proxmox only warns
                continue
            shutil.rmtree(vol(name), ignore_errors=True)
            if planned == "half":
                kill_caller()
        if planned == "zombie":  # what Proxmox writes between the disks and the settings
            ct.path.write_text("lock: destroyed\n")
            kill_caller()
        ct.path.unlink()
    else:
        die(f"fake pct: unknown verb {verb}")


def vzdump(args):
    opts, rest = options(args)
    ct = Ct(rest[0])
    ct.unlocked()
    was_running = ct.flag.exists()
    ct.flag.unlink(missing_ok=True)
    if fault("vzdump") == "fails":
        die("ERROR: Backup of VM failed - connection refused")
    count = len(list((ROOT / "backups").iterdir()))
    stamp = f"2026-12-23T18:00:{count:02d}Z"
    folder = ROOT / "backups" / stamp.replace(":", "_")
    (folder / "vols").mkdir(parents=True)
    print(f"INFO: Starting Backup of VM {ct.id} (lxc)")
    for key, (name, path, backup) in ct.volumes().items():
        if key != "rootfs" and (not backup or fault("vzdump") == f"skips-{key}"):
            print(f"INFO: excluding volume mount point {key} ('{path}') from backup (disabled)")
            continue
        print(f"INFO: including mount point {key} ('{path}') in backup")
        shutil.copytree(vol(name), folder / "vols" / name, symlinks=True)
    print(f"INFO: creating Proxmox Backup Server archive 'ct/{ct.id}/{stamp}'")
    (folder / "pct.conf").write_text(ct.path.read_text().split("\n[")[0])
    (folder / "protected").write_text(opts.get("protected", "0"))
    if fault("vzdump") == "other-settings":
        (folder / "pct.conf").write_text((folder / "pct.conf").read_text().replace("memory: 128", "memory: 64"))
    if was_running or fault("vzdump") == "starts":
        ct.flag.touch()


def stored(volid):
    if not re.fullmatch(r"pbs:backup/ct/\d+/[\dT:Z-]+", volid):
        die(f"unable to parse PBS volume name '{volid.split(':', 1)[1]}'")
    return ROOT / "backups" / volid.split("/")[-1].replace(":", "_")


def pvesm(args):
    if args[0] == "extractconfig":
        print((stored(args[1]) / "pct.conf").read_text())
    elif args[0] == "list":
        print("Volid Format Type Size VMID")
        if args[1] != "pbs":
            if fault("list"):
                die("storage is offline")
            for folder in sorted((ROOT / "vols").glob(f"vm-{args[3]}-disk-*")):
                print(f"{args[1]}:{folder.name} raw rootdir 1073741824 {args[3]}")
            return
        for folder in sorted((ROOT / "backups").iterdir()):
            print(f"pbs:backup/ct/9901/{folder.name.replace('_', ':')} pbs-ct backup 1048576 9901")
    else:
        die("fake pvesm: unknown")


def pvesh(args):
    verb, path = args[0], args[1]
    answers = json.loads((ROOT / "api.json").read_text())
    if verb == "get" and path == "/cluster/nextid":
        used = {p.stem for p in (ROOT / "pve/lxc").iterdir()}
        print(json.dumps(str(next(n for n in range(100, 999) if str(n) not in used))))
    elif verb == "get" and path in answers:
        print(json.dumps(answers[path]))
    elif verb == "set" and "/content/" in path:
        (stored(path.split("/content/")[1]) / "protected").write_text(options(args[2:])[0]["protected"])
    else:
        die(f"No '{verb}' handler defined for '{path}'")


def set_options(_args):
    value = json.load(sys.stdin)
    ct = Ct(value["vmid"])
    ct.unlocked()
    if hashlib.sha1(ct.path.read_bytes()).hexdigest() != value["digest"]:
        die("the container changed")
    if value.get("terminal"):
        ct.put("cmode", "shell")
        return ct.save()
    if ct.flag.exists():
        die("the container is running")
    ct.conf.items = [i for i in ct.conf.items if i[0] not in ("env", "entrypoint", ENV)]
    ct.conf.items += [("entrypoint", value["entrypoint"])] + [(ENV, f"{k}={v}") for k, v in value["env"].items()]
    ct.save()


def skopeo(args):
    images = json.loads((ROOT / "images.json").read_text())
    if args[0] == "list-tags":
        name = args[1][9:]
        print(json.dumps({"Repository": name, "Tags": [k[len(name) + 1:] for k in images if k.startswith(name + ":")]}))
        return
    reference = next(a for a in args if a.startswith("docker://"))[9:]
    entry = images.get(reference) or die(f"manifest unknown: {reference}", 1)
    if args[0] == "inspect":
        sys.stdout.write((ROOT / entry["raw" if "--raw" in args else "config"]).read_text())
    elif args[-1].startswith("dir:"):
        from tests.images import unpack
        unpack(ROOT / entry["archive"], Path(args[-1][4:]))
    else:
        print("Copying blob", file=sys.stderr)
        shutil.copyfile(ROOT / entry["archive"], args[-1].split(":", 1)[1])


def main():
    name, args = Path(sys.argv[0]).name, sys.argv[1:]
    if name in ("rsync", "sync"):
        planned = fault(name)
        if planned == "part":  # only one file arrives before everything dies
            subprocess.run(["/usr/bin/rsync", "-ac", f"{args[-2]}app", args[-1]], check=True)
            kill_caller()
        if planned == "fails":
            die(f"{name}: write error: No space left on device", 11)
        code = subprocess.run([f"/usr/bin/{name}", *args]).returncode
        if planned == "kill":
            kill_caller()
        sys.exit(code)
    if name == "perl":  # the volume of a container, as a folder or as a device
        folder = vol(args[-1].split(":")[1])
        device = ROOT / "device"
        device.write_text(str(folder))
        print(device if fault("volume") == "device" else folder)
        return
    if name == "mkfs.ext4":
        return
    if name == "mount":
        if any("loop" in arg.split(",") for arg in args):
            place = Path(args[-1])
            place.unlink() if place.is_symlink() else shutil.rmtree(place)
            place.symlink_to(Path(args[-2]).read_text()) if args[-2].endswith("device") else place.mkdir()
        return
    if name == "lxc-info":
        print(77)
        return
    if name == "findmnt":
        print("/")
        for link in (ROOT / "lxc").glob("*/rootfs"):
            print(link)
        return
    if name == "systemctl" and args[0] == "is-system-running":
        print(fault("system") or "running")
        return
    if name == "systemctl":
        state = ROOT / "units" / args[1]
        print(state.read_text() if state.exists() else "inactive")
        return
    if name == "systemd-run":
        unit = next(a for a in args if a.startswith("--unit=")).split("=", 1)[1]
        if fault("systemd-run"):
            die("Failed to start transient service unit")
        (ROOT / "units" / unit).write_text("active")
        if fault("launch") == "lost":
            die("Connection timed out")
        return
    if name == "pveum":
        if args[:3] == ["user", "token", "add"]:
            print(json.dumps({"full-tokenid": "!".join(args[3:5]), "value": "new-secret"}))
        return die("permission denied") if fault("pveum") else None
    if name == "ping":
        sys.exit(0 if fault("ping") else 1)
    if name == "lvs":
        answer = json.loads((ROOT / "api.json").read_text())["lvs"]
        print(json.dumps({"report": [{"lv": [{"metadata_percent": answer}]}]}))
        return
    {"pct": pct, "vzdump": vzdump, "pvesm": pvesm, "pvesh": pvesh, "skopeo": skopeo,
     "oci-console-set-options": set_options}[name](args)
