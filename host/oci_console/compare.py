"""Compare the files of a container with those of a published version.

It only reads, in a mount namespace of its own: what it mounts is seen by nobody else and goes away with this process,
however it ends, so there is nothing to undo and Proxmox never finds the container locked."""
import bisect
import collections
import contextlib
import ctypes
import errno
import functools
import hashlib
import itertools
import json
import os
import shutil
import signal
import stat
import tarfile
import time
from pathlib import Path

from . import identify, image, listing, ops
from .conf import split_volume
from .host import ASK, NotListed
from .run import CommandError, StillRunning, run

# What Proxmox or the app itself write while it runs says nothing about the version.
SKIPPED = ("dev", "etc", "fastboot", "proc", "root", "run", "sys", "tmp", *(f"var/{name}" for name in (
    "backups", "cache", "lib", "lock", "log", "mail", "run", "spool", "tmp")))
TOTAL, DOWNLOAD, TURN, TICK = 95, 75, 15, 0.5  # seconds: all but waiting, the download, waiting for another to end, and between looks. The page waits 120
SPACE, SPARE = 6 << 30, 4 << 30  # bytes: the most that a version takes once unpacked, and what has to stay free
ENTRIES, NAMES, LENGTH, HOPS = 500_000, 20, 200, 40
ATTEMPTS, ENOUGH, OLD_LINES = 8, 4, 8  # versions to compare, the same when one is very close, and older lines to look at
FEW, GAP = 5, 3600  # files that somebody could have changed, and seconds between two builds
# Proxmox has no command for this. It prints a device, a file or, in ZFS, a folder.
VOLUME = ("my $c = PVE::Storage::config(); PVE::Storage::activate_volumes($c, [$ARGV[0]]); "
          "print scalar(PVE::Storage::path($c, $ARGV[0]));")


class NotCompared(Exception):
    pass


def compare(host, vmid, name, digest):
    """How many program files of a container are not those of image@digest, how many it has besides, and the first of each."""
    with ready(host, vmid) as (root, place, skipped):
        return {"vmid": int(vmid), "image": name, "digest": digest, **contrast(root, name, digest, place, skipped)}


def find(host, vmid, name):
    """The published version whose files are those of a container, or the closest one. tag is None if none is close.

    A version is published right after its files are made, so their dates say which ones are worth comparing."""
    with ready(host, vmid) as (root, place, skipped):
        best = None
        try:
            for count, found in enumerate(attempts(root, name, place, skipped), 1):
                if best is None or apart(found) < apart(best):
                    best = found
                if not apart(best) or apart(best) <= FEW and count >= ENOUGH:
                    break
        except (*identify.FAILED, NotCompared) as error:  # without time for more, the closest one still helps
            if best is None:
                raise error if isinstance(error, NotCompared) else NotCompared(identify.reason(error)) from None
    close = best and best["files"] and apart(best) <= max(FEW if best["files"] > 10 * FEW else 0, best["files"] // 10)
    return {"vmid": int(vmid), "image": name, **(best if close else {"tag": None, "digest": None})}


def attempts(root, name, place, skipped):
    """Compare one version after the other, the likeliest first."""
    tags = versions(image.tags(name, identify.QUERY))
    made = functools.cache(lambda at: image.created(name, tags[at], identify.QUERY))
    dates = [entry.stat(follow_symlinks=False).st_mtime for _, entry in walk(root, skipped) if entry.is_file(follow_symlinks=False)]
    tried = set()
    for at in worth(dates, [identify.numbers(tag) for tag in tags], made):
        if at in tried:
            continue
        if len(tried) == ATTEMPTS:
            return
        tried.add(at)
        digest = image.resolve(name, tags[at], identify.QUERY)
        yield {"tag": tags[at], "digest": digest, **contrast(root, name, digest, place, skipped)}


def apart(found):
    return found["changed"] + found["extra"]


def versions(tags):
    """Those that name one version each, the oldest first: with 1.2.3, 1.2 is only the last of its line."""
    named = {identify.numbers(tag): tag for tag in tags if identify.VERSION.fullmatch(tag)}
    parts = collections.Counter(map(len, named)).most_common(1)
    return [named[number] for number in sorted(named) if len(number) >= parts[0][0]]


def worth(dates, numbers, made):
    """Which versions to compare, the likeliest first. For each date of the files, the newest first: those made right after it.

    A fix of an old line can be made after a newer line began, so only the versions of one line (1.2.x) are in order of date."""
    lines = [list(line) for _, line in itertools.groupby(range(len(numbers)), key=lambda at: numbers[at][:2])]
    before = float("inf")

    def after(some):
        found = [line[bisect.bisect_left(line, date, key=made)] for line in some if made(line[-1]) >= date]
        return sorted(found, key=made)
    for date in sorted(dates, reverse=True):
        if date > before - GAP:
            continue
        before = date
        begun = bisect.bisect_left(lines, date, key=lambda line: made(line[0]))
        near = after(lines[max(begun - 1, 0):begun + 1])
        yield from near
        yield from (at for at in (*(n - 1 for n in near[:1]), *(n + 1 for n in near[:1])) if 0 <= at < len(numbers))
        yield from after(lines[max(begun - 1 - OLD_LINES, 0):max(begun - 1, 0)])
    if numbers:
        yield len(numbers) - 1


@contextlib.contextmanager
def ready(host, vmid):
    """The container's root, a place for the versions and what does not count, for as long as a comparison can take."""
    conf = host.conf(vmid)
    if conf is None or not listing.tagged(conf) or not host.allowed(vmid) or (host.etc / "apps" / f"{vmid}.json").exists():
        raise NotListed(f"Container {vmid} is not waiting to be imported on this host.")
    skipped = (*SKIPPED, *(path.strip("/") for path in listing.data_paths(conf)))
    with turn(host) as asked, limited(TOTAL, asked):
        alone()
        folder = ops.private_folder(host.state / "compare")
        place = box(folder)
        with opened(host, vmid, conf, folder) as root:
            yield root, place, skipped


def contrast(root, name, digest, place, skipped):
    shutil.rmtree(place, ignore_errors=True)
    place.mkdir()
    wanted = {path: seen for path, seen in published(name, digest, place).items() if counts(path, skipped)}
    changed = [path for path in sorted(wanted) if not same(root, path, wanted[path])]
    extra = sorted(path for path, _ in walk(root, skipped) if path not in wanted)
    return {"files": len(wanted), "changed": len(changed), "extra": len(extra), "names": shown(changed), "extra_names": shown(extra)}


def shown(paths):
    return [f"/{path}"[:LENGTH] for path in paths[:NAMES]]


def counts(path, skipped):
    return not any(path == s or path.startswith(s + "/") for s in skipped)


@contextlib.contextmanager
def limited(seconds, asked=lambda: False):
    """End whatever is being done, also in the middle of a big file: when it takes too long or another comparison is asked for."""
    end = time.monotonic() + seconds

    def look(*_):
        late = time.monotonic() > end
        if late or asked():
            signal.setitimer(signal.ITIMER_REAL, 0)
            raise NotCompared("It takes too long to compare the files." if late else "Another comparison was asked for.")
    before = signal.signal(signal.SIGALRM, look)
    tick = min(TICK, seconds)
    signal.setitimer(signal.ITIMER_REAL, tick, tick)
    try:
        yield
    finally:
        signal.setitimer(signal.ITIMER_REAL, 0)
        signal.signal(signal.SIGALRM, before)


@contextlib.contextmanager
def turn(host):
    """One comparison at a time, and the last one asked for is the one that matters: the other ends when it sees the mark."""
    until, mark = time.monotonic() + TURN, host.state / "comparing.next"
    while True:
        held = ops.lock(host.state, "comparing")
        try:
            held.__enter__()
            break
        except ops.Busy:
            mark.touch()
            if time.monotonic() > until:
                raise NotCompared("Another comparison is running. Try again when it ends.") from None
            time.sleep(0.2)
    try:
        mark.unlink(missing_ok=True)
        yield mark.exists
    finally:
        held.__exit__(None, None, None)


def ask(*args):
    return run(args, ASK)


def alone():
    os.unshare(os.CLONE_NEWNS)
    ask("mount", "--make-rprivate", "/")


# --- the published version ---
def published(name, digest, place):
    try:
        return merged(download(name, digest, place))
    except StillRunning:
        raise
    except OSError as error:
        raise NotCompared(f"The version could not be unpacked ({error.strerror}).") from None
    except (*identify.FAILED, tarfile.TarError) as error:
        raise NotCompared(identify.reason(error)) from None


def download(name, digest, place):
    got, manifest = image._raw(f"{name}@{digest}", identify.QUERY)
    if got != digest or "layers" not in manifest:
        raise image.ImageError("That digest is not the one of a linux/amd64 image.")
    if sum(layer["size"] for layer in manifest["layers"]) > SPACE:
        raise image.ImageError("This version is too big to compare its files.")
    try:
        # If this process is killed, the download goes on alone and keeps the mount, so it has an end of its own.
        run(["timeout", "-k", "5", DOWNLOAD + 5, "skopeo", "copy", "--quiet", "--dest-decompress", f"docker://{name}@{digest}", f"dir:{place}"], DOWNLOAD)
    except CommandError:
        if shutil.disk_usage(place).free < SPACE // 20:
            raise image.ImageError("This version is too big to compare its files.") from None
        raise
    return [place / layer["digest"].split(":")[1] for layer in json.loads((place / "manifest.json").read_text())["layers"]]


def box(folder):
    """A folder that cannot grow beyond SPACE. Its file has no name once mounted, so the disk gets it back at the end."""
    if shutil.disk_usage(folder).free < SPACE + SPARE:
        raise NotCompared("There is not enough free space on this host to compare the files.")
    file, place = folder / "box", folder / "version"
    place.mkdir(exist_ok=True)
    file.unlink(missing_ok=True)  # of one that was killed before mounting it
    try:
        with open(file, "wb") as empty:
            empty.truncate(SPACE)
        ask("mkfs.ext4", "-q", "-m", "0", "-O", "^has_journal", file)
        ask("mount", "-o", "loop,nodev,nosuid,noexec", file, place)
    finally:
        file.unlink(missing_ok=True)
    inner = place / "image"  # skopeo wants it empty, and a new disk has its lost+found
    return inner


def merged(layers, *, archive_layers=False):
    """What a container of these layers starts with: {path: (size, sha256)}, or the target if it is a symbolic link."""
    tree, entries = {}, 0
    for layer in layers:
        new, gone, emptied = {}, set(), set()
        with (tarfile.open(fileobj=layer, mode="r:*") if archive_layers else tarfile.open(layer, "r:")) as tar:
            for entry in tar:
                entries += 1
                if entries > ENTRIES:
                    raise image.ImageError("This version has too many files to compare them.")
                path = real(entry.name, new, tree)
                folder, _, base = path.rpartition("/")
                if base == ".wh..wh..opq":
                    emptied.add(folder)
                elif base.startswith(".wh."):
                    gone.add(f"{folder}/{base[4:]}".lstrip("/"))
                elif entry.issym():
                    new[path] = entry.linkname
                elif entry.islnk():
                    target = real(entry.linkname, new, tree)
                    if (found := new.get(target, tree.get(target))) is None:
                        raise image.ImageError("The downloaded image is damaged.")
                    new[path] = found
                elif entry.isreg():
                    new[path] = entry.size, hashlib.file_digest(tar.extractfile(entry), "sha256").digest()
                else:  # a folder takes the place of a file or a link, and joins another folder
                    new.pop(path, None)
                    tree.pop(path, None)
                tar.members.clear()  # it keeps every entry otherwise
        covered = gone | new.keys()
        tree = {path: seen for path, seen in tree.items()
                if path not in gone and not any(up in covered or up in emptied for up in above(path))}
        tree.update(new)
    return tree


def above(path):
    """Every folder that holds path, up to the root."""
    while path:
        path = path.rpartition("/")[0]
        yield path


def real(name, *trees):
    """The path without the links that its folders go through."""
    done, left, hops = [], name.split("/")[::-1], 0
    while left:
        part = left.pop()
        if part == "..":
            del done[-1:]
        elif part not in ("", "."):
            done.append(part)
            here = "/".join(done)
            target = next((tree[here] for tree in trees if here in tree), None)
            if isinstance(target, str) and any(p not in ("", ".") for p in left):
                hops += 1
                if hops > HOPS:
                    raise image.ImageError("The downloaded image is damaged.")
                done = [] if target.startswith("/") else done[:-1]
                left += target.split("/")[::-1]
    return "/".join(done)


# --- the container ---
@contextlib.contextmanager
def opened(host, vmid, conf, folder):
    """Its root folder, to read."""
    if host.running(vmid):
        pid = ask("lxc-info", "-n", vmid, "-pH").strip()
        if not pid.isdigit():
            raise NotCompared("The container has just stopped. Try again.")
        root = host.proc / pid / "root"
    else:
        root = Path(ask("perl", "-MPVE::Storage", "-e", VOLUME, split_volume(conf.get("rootfs"))[0]).strip())
        if not root.is_dir():
            place = folder / "container"
            place.mkdir(exist_ok=True)
            # Through a loop device of its own, the container can still start meanwhile.
            ask("mount", "-t", "ext4", "-o", "ro,noload,loop,nodev,nosuid,noexec", root, place)
            root = place
    try:
        descriptor = os.open(root, os.O_RDONLY | os.O_DIRECTORY)
    except OSError:
        raise NotCompared("The files of the container could not be opened. Try again.") from None
    try:
        yield descriptor
    finally:
        os.close(descriptor)


class How(ctypes.Structure):
    _fields_ = [("flags", ctypes.c_uint64), ("mode", ctypes.c_uint64), ("resolve", ctypes.c_uint64)]


OPENAT2, CONFINED = 437, 0x01 | 0x02 | 0x04 | 0x08  # never to another mount, through a link, or out of the root
ELSEWHERE = (errno.ENOENT, errno.ENOTDIR, errno.ELOOP, errno.EXDEV)
LIBC = ctypes.CDLL(None, use_errno=True)


@contextlib.contextmanager
def inside(root, path, flags):
    """Open something of the container without ever leaving it, or None if it is not there."""
    how = How(flags | os.O_CLOEXEC, 0, CONFINED)
    found = LIBC.syscall(OPENAT2, root, os.fsencode(path), ctypes.byref(how), ctypes.sizeof(how))
    if found < 0:
        code = ctypes.get_errno()
        if code not in ELSEWHERE:
            raise NotCompared(f"The files of the container could not be read ({os.strerror(code)}).")
        yield None
        return
    try:
        yield found
    finally:
        os.close(found)


def same(root, path, seen):
    """Whether the container has that there. It is looked at before opening it, as a device could do anything."""
    with inside(root, path, os.O_PATH | os.O_NOFOLLOW) as found:
        if found is None:
            return False
        kind = os.fstat(found)
        if isinstance(seen, str):
            return stat.S_ISLNK(kind.st_mode) and os.readlink("", dir_fd=found) == seen
        size, digest = seen
        if not stat.S_ISREG(kind.st_mode) or kind.st_size != size:
            return False
        with open(os.open(f"/proc/self/fd/{found}", os.O_RDONLY | os.O_NOATIME), "rb") as file:
            return matches(file, size, digest)


def matches(file, size, digest):
    """It reads what the version has and no more, although the file grows meanwhile."""
    seen = hashlib.sha256()
    while size > 0 and (part := file.read(min(size, 1 << 20))):
        seen.update(part)
        size -= len(part)
    return size == 0 and seen.digest() == digest


def walk(root, skipped):
    """Everything that the container has and is not a folder, with its path."""
    left, seen = ["."], 0
    while left:
        folder = left.pop()
        with inside(root, folder, os.O_RDONLY | os.O_DIRECTORY) as found:
            if found is None:
                continue
            with os.scandir(found) as entries:
                for entry in entries:
                    seen += 1
                    if seen > ENTRIES:
                        raise NotCompared("The container has too many files to compare them.")
                    path = entry.name if folder == "." else f"{folder}/{entry.name}"
                    if not counts(path, skipped):
                        continue
                    if entry.is_dir(follow_symlinks=False):
                        left.append(path)
                    else:
                        yield path, entry
