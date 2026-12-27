"""The folders with data: a copy of each one, and putting a copy back without emptying anything."""
import hashlib
import json
import os
import secrets
import shutil
from pathlib import Path

from .host import Failed, sync
from .journal import write_json
from .review import mounts_of, within

LONG = 3600
TAR = ["tar", "--numeric-owner", "--acls", "--xattrs"]


class Unsafe(Exception):
    """Going on could lose data, so everything stays where it is, for a person to look."""


def sum_of(path):
    with open(path, "rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def inode(path):
    return os.lstat(path).st_ino


# What this program makes next to the files of others. The name carries a random word that is
# written in the journal before the thing exists, and what it is as soon as it does.

def claim(host, op, stem, folder=True):
    """Make a new empty folder, or file, that is ours, and give its path."""
    path = f"{stem}.{secrets.token_hex(8)}.new"
    op["temps"][path] = None
    op.save()
    host.point()
    if folder:
        os.mkdir(path, 0o700)
    else:
        os.close(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600))
    host.point()
    op["temps"][path] = inode(path)
    op.save()
    return path


def drop_all(host, op, stem):
    for path in [p for p in op["temps"] if p.startswith(stem + ".")]:
        drop(host, op, path)


def drop(host, op, path):
    """Remove one of them, if it is still the one that was made. One that was going to be exchanged
    may also be the other: [its own inode, that of the other, the sum of the other]."""
    if path not in op["temps"]:
        return
    if os.path.lexists(path):
        if op["temps"][path] is not None:
            remove(host, path, op["temps"][path])
        elif os.path.isdir(path) and not os.path.islink(path) and not os.listdir(path):
            os.rmdir(path)  # cut before it was written what it is: only empty can it be ours
        elif os.path.isfile(path) and not os.path.islink(path) and not os.path.getsize(path):
            os.unlink(path)
        else:
            raise Unsafe(f"{path} is not ours to remove.")
    forget(op, path)


def forget(op, path):
    if op["temps"].pop(path, 0) != 0:
        op.save()


def exchange(host, op, temporary, path, content):
    """Put a file of ours in the place of another that says `content`, and remove the other."""
    op["temps"][temporary] = [inode(temporary), inode(path), content]
    op.save()
    host.exchange(temporary, path)
    if inode(temporary) != op["temps"][temporary][1] or sum_of(temporary) != content:
        host.exchange(temporary, path)
        raise Unsafe(f"{path} was edited during the operation.")
    drop(host, op, temporary)


def try_exchange(host, op, folder):
    """Whether files can be exchanged on that disk, and put without replacing. Not all of them can."""
    stem = f"{folder}/.oci-console-{op.id}"
    drop_all(host, op, stem)
    one, other = claim(host, op, stem, folder=False), claim(host, op, stem, folder=False)
    empty = hashlib.sha256().hexdigest()
    for a, b in ((one, other), (other, one)):
        op["temps"][a] = [inode(a), inode(b), empty]
    op.save()
    try:
        host.exchange(one, other)
        host.rename(one, other)
    except FileExistsError:
        return True
    except OSError:
        return False
    finally:
        drop_all(host, op, stem)
    return False


def move(host, old, new, again):
    try:
        host.rename(old, new)
    except FileExistsError:
        raise again from None


def remove(host, path, known):
    mine, other, content = known if isinstance(known, list) else (known, None, None)
    if ".oci-console-" not in os.path.basename(path) or inode(path) != mine and not (inode(path) == other and sum_of(path) == content):
        raise Unsafe(f"{path} is not ours to remove.")
    if any(within(m, path) for m in mounts_of(host)):
        raise Unsafe(f"{path} holds another disk now.")
    if os.path.isdir(path) and not os.path.islink(path):
        shutil.rmtree(path)
    else:
        os.unlink(path)


def make(host, op, folders, facts):
    """A tar of each folder. The manifest comes last: without it there is no save."""
    kept = []
    for n, item in enumerate(folders):
        source, tar = Path(item["source"]), op.folder / f"{n}.tar"
        inside, what = (source, ".") if source.is_dir() else (source.parent, source.name)
        host.run([*TAR, "--one-file-system", "--sparse", "-cf", str(tar), "-C", str(inside), "--", what], LONG, op.log)
        with open(tar, "rb") as file:
            os.fsync(file.fileno())
        kept.append({"source": item["source"], "target": item["target"], "file": tar.name, "folder": source.is_dir(), "size": tar.stat().st_size, "sha256": sum_of(tar)})
    sync(op.folder)
    write_json(host, op.folder / "manifest.json", {**facts, "folders": kept})
    return verify(op.folder)


def verify(folder):
    """The manifest, when every file of the save is whole."""
    try:
        manifest = json.loads((Path(folder) / "manifest.json").read_text())
        for item in manifest["folders"]:
            tar = Path(folder) / item["file"]
            if tar.stat().st_size != item["size"] or sum_of(tar) != item["sha256"]:
                raise Unsafe(f"The save of {item['source']} is damaged.")
    except (OSError, ValueError, KeyError):
        raise Unsafe("The save cannot be read.") from None
    return manifest


def look(path):
    """A mark of the names, sizes and dates in a folder, that stays the same when it is renamed."""
    seen = hashlib.sha256()
    for place, folders, files in os.walk(path):
        folders.sort()
        inside = os.path.relpath(place, path)
        for name in [".", *sorted(files), *(f for f in folders if os.path.islink(os.path.join(place, f)))]:
            status = os.lstat(os.path.join(place, name))
            top = inside == name == "."  # a rename changes its ctime; nobody can set the ones inside
            seen.update(f"{inside}\0{name}\0{status.st_size if name != '.' else 0}\0{status.st_mtime_ns}\0{0 if top else status.st_ctime_ns}\0{status.st_mode}\n".encode("utf-8", "surrogateescape"))
    if not os.path.isdir(path):
        status = os.lstat(path)
        seen.update(f"{status.st_size}\0{status.st_mtime_ns}".encode())
    return seen.hexdigest()


def restore(host, op, folder, manifest, only_ours, tail=""):
    """Put back a save that was just verified. Each folder is set aside with a rename and the saved one takes its place.
    `only_ours` fails if somebody else began to use a folder: its data would go away with the old one."""
    mounted = mounts_of(host)
    states = op["folders"].setdefault(tail or "main", {})
    there = os.path.lexists
    for item in manifest["folders"]:
        source = item["source"]
        aside = f"{source}.oci-console-{op.id}{tail}"
        again = Unsafe(f"Something made {source} again during the operation.")
        if source in mounted or any(within(m, source) for m in mounted):
            raise Unsafe(f"{source} holds another disk now.")
        state = states.setdefault(source, {"at": "unpacking", "new": None})
        if state["at"] == "unpacking":
            drop_all(host, op, aside)
            state["new"] = claim(host, op, aside)
            op.save()
            tar, new = str(Path(folder) / item["file"]), state["new"]
            host.run([*TAR, "--xattrs-include=*", "--sparse", "-xpf", tar, "-C", new], LONG, op.log)
            host.run([*TAR, "-df", tar, "-C", new], LONG, op.log)
            host.run(["sync", "-f", new], LONG)
            state.update(at="unpacked", inode=inode(new if item["folder"] else os.path.join(new, os.path.basename(source))))
            op.save()
        new = state["new"]
        ready = new if item["folder"] else os.path.join(new, os.path.basename(source))
        if state["at"] == "unpacked":
            # How it was is written before it moves: whatever is written in it later is noticed.
            if there(aside):
                raise again if there(source) else Unsafe(f"{aside} is not ours to remove.")
            only_ours(source)
            if there(source):
                now = inode(source)
                known = {(op["plan"]["origins"].get(source) or [0, 0])[1], *(s[source].get("inode") for s in op["folders"].values() if source in s)}
                # One that nobody knows is of a person, and stays.
                op["aside"].append({"path": aside, "source": source, "inode": now, "seen": look(source), **({} if now in known else {"keep": True})})
            state["at"] = "setting"
            op.save()
        if state["at"] == "setting":
            only_ours(source)
            was = next((a for a in op["aside"] if a["path"] == aside), None)
            if there(aside) and there(source):
                raise again
            if there(aside) and (not was or inode(aside) != was["inode"]):
                raise Unsafe(f"{aside} is not ours to remove.")
            if there(source):
                if not was or inode(source) != was["inode"]:
                    raise again
                move(host, source, aside, again)
                if inode(aside) != was["inode"]:
                    move(host, aside, source, again)
                    raise again
            elif was and not there(aside):
                raise Unsafe(f"{source} is missing.")
            state["at"] = "aside"
            op.save()
        if state["at"] == "aside":
            only_ours(source)
            if there(ready):
                move(host, ready, source, again)
            elif not there(source):
                raise Unsafe(f"{source} is missing.")
            elif inode(source) != state["inode"]:
                raise again
            state["at"] = "placed"
            op.save()
        forget(op, new) if item["folder"] else drop(host, op, new)
    op.line(f"{len(manifest['folders'])} folders are back as they were saved.")


def sweep(host, op, tail):
    """Copies that were unpacked for something that will not happen now."""
    for source in op["folders"].get(tail) or {}:
        drop_all(host, op, f"{source}.oci-console-{op.id}{tail}")


def watch(op, all_of_them=False, users=lambda source: ()):
    """Mark what was set aside and is not as it was, or may be in use: somebody may have written there."""
    for item in op["aside"]:
        path = item["path"]
        if not item.get("keep") and os.path.lexists(path) and (all_of_them or inode(path) != item["inode"] or look(path) != item["seen"] or users(item.get("source") or path)):
            item["keep"] = True
            if not op["outcome"]:  # after the end nothing more is told
                op.line(f"{path} is kept: it may have data that is not in the app.")
    op.save()


def clean(host, op, users):
    """Remove what was set aside, except what is kept for a person."""
    watch(op, users=users)
    for item in op["aside"]:
        if not item.get("keep") and os.path.lexists(item["path"]):
            try:
                remove(host, item["path"], item["inode"])
            except Unsafe:
                item["keep"] = True
    op.put(aside=[item for item in op["aside"] if item.get("keep")])


def listed(host, ops, name):
    """The versions of an app that a person can go back to, from the newest."""
    found = []
    for op in reversed(ops):
        if op["outcome"] and name in [s["container"] for s in (op.get("plan") or {}).get("services") or []]:
            try:
                manifest = json.loads((op.folder / "manifest.json").read_text())
                whole = all((op.folder / i["file"]).stat().st_size == i["size"] for i in manifest["folders"])
                kept = [(manifest["backup_tag"], manifest["from"]["image_id"]), *((b["backup"], b["old"]) for b in manifest.get("more") or ())]
                whole = whole and all(json.loads(host.run(["docker", "image", "inspect", tag]))[0]["Id"] == image for tag, image in kept)
            except (OSError, ValueError, KeyError, Failed):
                continue
            if whole:
                found.append({"id": op.id, "time": manifest["time"], "tag": manifest["from"]["tag"], "digest": manifest["from"].get("digest"),
                              "bytes": sum(i["size"] for i in manifest["folders"]), "manifest": manifest})
    return found


def manifests(op):
    """What says what a save has: while it is good, and while it is being thrown away."""
    return op.folder / "manifest.json", op.folder / "discarded.json"


def named(host, tag):
    try:
        return bool(json.loads(host.run(["docker", "image", "inspect", tag])))
    except Failed:
        return False


def discard(host, op, mine=None):
    """Free the room of a save. What the operation did stays written. `mine`: whether a name is still of its image.
    Gives the names that Docker did not remove: while there are, what the save had stays written too."""
    mine, left = mine or (lambda tag, image: named(host, tag)), []
    good, gone = manifests(op)
    if good.exists():
        os.replace(good, gone)  # from here on nobody can go back to it, and after a cut it is known what is left
        sync(op.folder)
    for path in op.folder.glob("*.tar"):
        path.unlink()
    shutil.rmtree(op.folder / "compose", ignore_errors=True)
    plan = op.get("plan") or {}
    try:
        first = json.loads(gone.read_text())["from"]["image_id"]
    except (OSError, ValueError, KeyError, TypeError):
        first = (plan.get("from") or {}).get("image_id")
    for tag, image in ((op.get("backup_tag"), first), *((b["backup"], b.get("old")) for b in op.get("more") or ())):
        if tag and mine(tag, image):
            try:
                host.run(["docker", "image", "rm", tag], 120, op.log)
            except Failed:
                if mine(tag, image):
                    left.append(tag)
    if not left:
        gone.unlink(missing_ok=True)
    return left
