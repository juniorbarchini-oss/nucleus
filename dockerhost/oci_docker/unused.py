"""What no container uses any more, and removing what a person chose from it. Nothing is removed by itself,
nothing that changed since the person looked, and nothing when it is not known who uses it."""
import hashlib
import json
import os
import time

from . import journal, saves
from .gate import DOCKER
from .host import Busy, Failed
from .review import Refused, containers, full, within
from .sizes import deadline

PATIENCE = 240  # seconds to look, and for each thing that Docker removes
ONE = 120  # seconds for Docker to remove one name
ENOUGH = 400  # seconds after which nothing more of a long list is begun: the console waits for the answer
MOST = 200
SHOWN = 6
KINDS = ("images", "volumes")
GONE = "It is used now, or it is not there any more."
CHANGED = "It changed since you looked. Look at it again."
LATER = "There was no time for it. Choose it again."
BROKEN = "The records of some operations on this host cannot be read, so it is not known which images they keep."


def unused(host):
    with deadline(PATIENCE):
        return look(host)


def look(host, kinds=KINDS):
    found = containers(host)
    whole = host.docker("/v1.44/system/df")
    makers = {"images": lambda: images(found, whole, saved(host)), "volumes": lambda: volumes(host, found, whole)}
    return {kind: makers[kind]() for kind in kinds}


def saved(host):
    """[(operation, names of its images, IDs of its images, its files)], for each version that can still be gone back to
    or that left something behind."""
    kept = []
    for op in journal.every(host)[0]:
        tags = [t for t in (op.get("backup_tag"), *(b["backup"] for b in op.get("more") or ())) if t]
        try:
            manifest = json.loads(next(p for p in saves.manifests(op) if p.exists()).read_text())
            ids = {manifest["from"]["image_id"], *(b["old"] for b in manifest.get("more") or ())}
        except (StopIteration, OSError, ValueError, KeyError, TypeError):
            ids = set()
        if tags or ids:
            kept.append((op, {full(t): t for t in tags}, ids, [(str(p.relative_to(op.folder)), i.st_size, i.st_mtime_ns, i.st_ctime_ns) for p in sorted(op.folder.rglob("*")) for i in [p.lstat()]]))
    return kept


def images(found, whole, kept):
    used, rows = {c.image_id for c in found}, []
    holders = {full(t): item["Id"] for item in whole.get("Images") or [] for t in item.get("RepoTags") or [] if "@" not in t}
    for item in whole.get("Images") or []:
        if item["Id"] in used or (item.get("Containers") or 0) > 0:
            continue
        tags = sorted(t for t in item.get("RepoTags") or [] if "<none>" not in t and "@" not in t)
        mine = {full(t) for t in tags}
        own = [k for k in kept if item["Id"] in k[2] or mine & set(k[1])]
        keeps = [{"operation": op.id, "app": op["name"], "saved": room(op), "also": sorted(t for name, t in names.items() if name not in mine and name in holders),
                  "with": sorted({holders[name] for name in names if name in holders} - {item["Id"]})} for op, names, _, _ in own]
        plan = sorted((op.id, sorted((t, holders.get(name)) for name, t in names.items()), files) for op, names, _, files in own)
        rows.append({
            "id": item["Id"], "tags": tags, "created": item.get("Created"), "size": item["Size"],
            "own": max(0, item["Size"] - max(0, item.get("SharedSize") or 0)),  # what is free for sure when it goes
            "names": sorted({d.partition("@")[0] for d in item.get("RepoDigests") or [] if "<none>" not in d}),
            "keeps": sorted(keeps, key=lambda k: k["operation"]),
            "revision": hashlib.sha256(json.dumps([item["Id"], tags, sorted(item.get("RepoDigests") or []), plan]).encode()).hexdigest()})
    return sorted(rows, key=lambda row: (-row["own"], row["tags"], row["id"]))


def room(op):
    return sum(path.stat().st_size for path in op.folder.glob("*.tar"))


def volumes(host, found, whole):
    used = {m.get("Name") for c in found for m in c.mounts if m.get("Type") == "volume"}
    binds, places = [(c, os.path.realpath(m["Source"]), m.get("RW", True)) for c in found for m in c.mounts if m.get("Source") and m.get("Type") != "volume"], mounted(host)
    asks = {c.id for c, source, _ in binds if source == os.path.realpath(DOCKER)}
    rows = []
    for item in whole.get("Volumes") or []:
        # One with options or another driver has its data somewhere else, such as a server of files or of backups:
        # that is not a leftover of an app, and it is not for here.
        if item["Name"] in used or ((item.get("UsageData") or {}).get("RefCount") or 0) > 0 or item.get("Driver") != "local" or item.get("Options"):
            continue
        labels, place = item.get("Labels") or {}, os.path.realpath(item["Mountpoint"])
        home = os.path.dirname(os.path.dirname(place))  # where Docker keeps all of them
        alls = {home, os.path.dirname(home), "/"}
        # One that has the folder of all of them and only reads it, or that also talks to Docker, is there to show
        # them, such as the agent of Portainer. Any other may have its data in this one.
        seers = [(c, p, writes) for c, p, writes in binds if p in alls and (not writes or c.id in asks)]
        if any((within(p, place) or within(place, p)) and (c, p, writes) not in seers for c, p, writes in binds) or any(within(p, place) for p in places) or host.busy([place]):
            continue  # it is used by its path
        watchers = sorted({c.name for c, _, _ in seers})
        rows.append({"name": item["Name"], "anonymous": "com.docker.volume.anonymous" in labels, "project": labels.get("com.docker.compose.project"),
                     "created": item.get("CreatedAt"), "watchers": watchers, **facts(item["Mountpoint"], item.get("CreatedAt"), sorted((c.id, p, writes) for c, p, writes in seers))})
    return sorted(rows, key=lambda row: (-(row["bytes"] or 0), row["name"]))


def nothing():
    return {"bytes": None, "files": None, "newest": None, "inside": [], "revision": None}


def facts(folder, *more):
    """What a person needs to know before removing what is in a folder, and a mark that changes when any of it does:
    the system moves the ctime of a file with each change of it, and nobody can set it back."""
    def unknown(error):
        raise error
    try:
        top, seen = os.lstat(folder), hashlib.sha256(json.dumps(more).encode())
        size, count, newest = top.st_blocks * 512, 0, None
        seen.update(f"{top.st_dev} {top.st_ino} {top.st_mtime_ns}".encode())  # not its ctime: a new name changes it
        for place, inner, files in os.walk(folder, onerror=unknown):
            inner.sort()
            for names, is_file in ((inner, False), (sorted(files), True)):
                for name in names:
                    info = os.lstat(os.path.join(place, name))
                    if info.st_dev != top.st_dev:
                        return nothing()  # another disk is mounted inside
                    seen.update(b"\0" + os.fsencode(os.path.relpath(os.path.join(place, name), folder)) + f"\0{info.st_ino} {info.st_mode} {info.st_size} {info.st_mtime_ns} {info.st_ctime_ns}".encode())
                    size += info.st_blocks * 512
                    if is_file:
                        count, newest = count + 1, max(newest or 0, int(info.st_mtime))
        inside = sorted(os.listdir(folder))[:SHOWN]
    except OSError:
        return nothing()
    return {"bytes": size, "files": count, "newest": newest, "inside": inside, "revision": seen.hexdigest()}


def mounted(host):
    return {m["target"] for m in json.loads(host.run(["findmnt", "-J", "-l", "-o", "TARGET,SOURCE,FSTYPE"]))["filesystems"]}


def remove(host, request):
    kind, items = checked(request)
    with host.locked() as mine:
        if not mine:
            raise Busy("The containers of this host are being updated. Try again when it ends")
        with host.reserved():
            if any(not op["outcome"] for op in journal.every(host)[0]):
                raise Refused("There is an operation that did not finish on this host. Look at it first.")
            if kind == "images" and journal.every(host)[1]:
                raise Refused(BROKEN)
            with deadline(PATIENCE):
                now = {row[KEY[kind]]: row for row in look(host, (kind,))[kind]}
            done, failed, gone, end = [], [], set(), time.monotonic() + ENOUGH
            for n, item in enumerate(items):
                key = item[KEY[kind]]
                try:
                    if n and time.monotonic() <= end:  # the ones before may have taken long, or changed this one
                        with deadline(PATIENCE):
                            now = {row[KEY[kind]]: row for row in look(host, (kind,))[kind]}
                    if time.monotonic() > end:
                        raise Refused(LATER)
                    if key not in now:
                        if key in gone and not holds(host, key):
                            done.append(key)  # it had no other name than the one of a save that went
                            continue
                        raise Refused(GONE)
                    row = now[key]
                    if not row["revision"] or item["revision"] != row["revision"]:
                        raise Refused(CHANGED)
                    REMOVE[kind](host, row)
                    done.append(key)
                    gone |= {image for keep in row.get("keeps", ()) for image in keep["with"]}
                except (Refused, Failed) as error:
                    failed.append({"id": key, "error": str(error).rstrip(".") + "."})
            return {"removed": done, "failed": failed}


KEY = {"images": "id", "volumes": "name"}
SHAPE = {kind: {key: str, "revision": str} for kind, key in KEY.items()}


def checked(request):
    """Images may go together. What may have data goes one by one."""
    kind, items = request.get("kind"), request.get("items")
    good = (set(request) == {"kind", "items"} and kind in KINDS and isinstance(items, list) and 1 <= len(items) <= (MOST if kind == "images" else 1)
            and all(isinstance(i, dict) and set(i) == set(SHAPE[kind]) and all(isinstance(i[k], t) for k, t in SHAPE[kind].items()) for i in items)
            and len({i[KEY[kind]] for i in items}) == len(items))
    if not good:
        raise Refused("The request is not valid.")
    return kind, items


def remove_image(host, row):
    # All of it is as it was told, and can go, before any of it goes. A name that is not there any more went with
    # another image of the same save.
    if any(c.image_id == row["id"] for c in containers(host)):
        raise Refused(GONE)
    if any(holds(host, name) not in (row["id"], None) for name in row["tags"]):
        raise Refused(CHANGED)
    keeps = {k["operation"] for k in row["keeps"]}
    for op in journal.every(host)[0]:
        if op.id in keeps:
            if left := saves.discard(host, op, lambda tag, image: image and holds(host, tag) == image):
                raise Refused(f"The data saved with it was removed, but Docker did not remove {', '.join(left)}. Look again and choose what is left.")
    for name in row["tags"]:  # without forcing: Docker refuses if somebody uses it now
        now = holds(host, name)
        if now not in (row["id"], None):
            raise Refused(CHANGED)
        if now:
            host.tell(["docker", "image", "rm", name], ONE)
    if holds(host, row["id"]):  # it had no name, or it was also held by its digest
        host.tell(["docker", "image", "rm", row["id"]], ONE)


def holds(host, name):
    """The ID of the image that has this name or ID now, or None if there is none. Not knowing is an error."""
    for item in host.docker("/v1.44/images/json?all=1"):
        if item["Id"] == name or full(name) in {full(t) for t in item.get("RepoTags") or [] if "@" not in t}:
            return item["Id"]
    return None


def remove_volume(host, row):
    host.tell(["docker", "volume", "rm", row["name"]], PATIENCE)


REMOVE = {"images": remove_image, "volumes": remove_volume}
