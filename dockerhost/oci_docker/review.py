"""What an update would do, and why it cannot be done. Looking changes nothing."""
import json
import os
import re
import stat
from pathlib import Path, PurePosixPath

from . import compose
from .compose import LABEL, ByHand, Group, Project
from .host import Failed

GIB = 1 << 30
LARGE = 5 * GIB
NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}")
TAG = re.compile(r"\w[\w.-]{0,127}", re.ASCII)
DIGEST = re.compile(r"sha256:[0-9a-f]{64}")
VERSION = re.compile(r"(v?)(\d+)((?:\.\d+)*)((?:[^\d.].*)?)", re.ASCII)
UNNAMED = re.compile(r"[0-9a-f]{64}")
DATABASES = ("postgres", "pgvecto", "vectorchord", "timescaledb", "mysql", "mariadb", "percona", "mongo", "influxdb")
POSTGRES = {"ask": (("pg_isready", "-q"),), "programs": {"postgres"}, "marks": (("PG_VERSION",), ("global/pg_control",), ("pg_wal",))}
MYSQL = {"ask": (("mysqladmin", "ping"),), "programs": {"mysqld"}, "marks": (("ibdata1",), ("ib_logfile0", "#innodb_redo"))}
MARIADB = {**MYSQL, "ask": (("mariadb-admin", "ping"), ("mysqladmin", "ping")), "programs": {"mariadbd", "mysqld"}}
KNOWN = {  # the databases that can be saved with their app: what asks them whether they are ready, and what their folder has
    ("postgres", "pgvecto", "vectorchord", "timescaledb"): POSTGRES, ("mariadb",): MARIADB, ("mysql", "percona"): MYSQL}
STORES = {"redis", "valkey", "redis-stack-server"}  # each keeps only its own data, which is saved with it
PLACE = re.compile(r"(?:DB|DATABASE|POSTGRES|MYSQL|MARIADB)(?:_\w+)?_(HOST|HOSTNAME|SERVER|URL|URI)", re.ASCII)
DATABASE_NAMES = ("DB_", "POSTGRES_", "MYSQL_", "MARIADB_", "MONGO_", "DATABASE_")
NETWORK = ("nfs", "cifs", "smb", "fuse", "9p", "virtiofs", "ceph", "glusterfs", "afs")
NOT_DATA = ("/dev", "/proc", "/sys", "/run", "/var/run", "/etc/localtime", "/etc/timezone")
SYSTEM = ("/etc", "/usr", "/bin", "/sbin", "/lib", "/lib64", "/boot")
DOCKER = "/var/lib/docker/volumes"
TOO_FAR = {"large": "larger than 5 GiB", "network": "on another machine", "mount": "on a disk of its own", "system": "in a folder of the system", "shared": "shared with another container"}
PASSING = ("/tmp", "/run", "/var/run", "/var/tmp", "/var/log", "/var/cache")
PASSING_NAMES = {"__pycache__", ".cache", "_logs"}
PASSING_PLACES = ("/storage/framework/cache/",)  # of Laravel, which LibreNMS uses


class Refused(Exception):
    """Something the person who asked has to know."""


def within(path, folder):
    return path == folder or path.startswith(folder.rstrip("/") + "/")


def full(ref):
    """redis -> (docker.io/library/redis, latest, None). An image named only by its ID gives (None, None, None)."""
    name, _, digest = str(ref or "").partition("@")
    if not name or name.startswith("sha256:") or UNNAMED.fullmatch(name):
        return None, None, None
    short, tag = split(name)
    first, _, rest = short.partition("/")
    if rest and ("." in first or ":" in first or first == "localhost"):
        image = re.sub(r"^index\.docker\.io/", "docker.io/", short)
    else:
        image = f"docker.io/{short}"
    if image.startswith("docker.io/") and image.count("/") == 1:
        image = image.replace("/", "/library/")
    return image, tag or (None if digest else "latest"), digest or None


def split(name):
    colon = name.rfind(":")
    return (name[:colon], name[colon + 1:]) if colon > name.rfind("/") else (name, None)


def is_major(old, new):
    """Whether a person has to read the notes first. The year of 2026.12 is not a major version."""
    a, b = VERSION.fullmatch(old), VERSION.fullmatch(new)
    years = a[3] and b[3] and re.fullmatch(r"20\d\d", a[2]) and re.fullmatch(r"20\d\d", b[2])
    return int(a[2]) != int(b[2]) and not years


def same_kind(old, new):
    """1.2.3-alpine and 1.2.4-alpine, but not 1.2.4: that would be another system inside."""
    a, b = VERSION.fullmatch(old or ""), VERSION.fullmatch(new)
    return bool(a and b) and (a[1], a[3].count("."), a[4]) == (b[1], b[3].count("."), b[4])


def names(items):
    return ", ".join(sorted(items))


class Container:
    def __init__(self, item):
        self.id, self.image_id = item["Id"], item["Image"]
        self.name = item["Name"].lstrip("/")
        self.config, self.host_config, self.state = item["Config"], item.get("HostConfig") or {}, item["State"]
        self.labels = self.config.get("Labels") or {}
        self.ref = self.config["Image"]
        self.mounts = item.get("Mounts") or []
        self.restarts = item.get("RestartCount") or 0
        self.bindings = (item.get("NetworkSettings") or {}).get("Ports") or {}
        self.networks = set((item.get("NetworkSettings") or {}).get("Networks") or {}) - {"none"}
        self.aliases = {alias for net in ((item.get("NetworkSettings") or {}).get("Networks") or {}).values() for alias in (net or {}).get("Aliases") or []}
        self.project, self.service = Project.of(self.labels), self.labels.get(LABEL + "service")
        self.once = self.labels.get(LABEL + "oneoff") == "True"

    @property
    def key(self):
        """Which service of which project it is. Two projects may use the same word for a service."""
        return (self.project.name, self.service) if self.project and not self.once else None

    @property
    def running(self):
        return bool(self.state.get("Running"))

    @property
    def restart(self):
        policy = self.host_config.get("RestartPolicy") or {}
        count = policy.get("MaximumRetryCount") or 0
        return (policy.get("Name") or "no") + (f":{count}" if policy.get("Name") == "on-failure" and count else "")

    def published(self):
        """[(address, port)] of what it offers over TCP."""
        return sorted({(b.get("HostIp") or "", int(b["HostPort"])) for port, found in self.bindings.items()
                       if port.endswith("/tcp") for b in found or [] if b.get("HostPort")})

    def borrows(self):
        """The containers whose network or processes this one lives in."""
        modes = (self.host_config.get(k) or "" for k in ("NetworkMode", "PidMode", "IpcMode"))
        return {m.partition(":")[2] for m in modes if m.startswith("container:")}


def containers(host):
    ids = host.run(["docker", "ps", "-aq", "--no-trunc"]).split()
    if not ids:
        return []
    try:
        return [Container(item) for item in json.loads(host.run(["docker", "container", "inspect", *ids]))]
    except Failed:  # one of them went away meanwhile
        ids = host.run(["docker", "ps", "-aq", "--no-trunc"]).split()
        return [Container(item) for item in json.loads(host.run(["docker", "container", "inspect", *ids]))] if ids else []


def mount_table(host, *of):
    """Everything mounted on the host, or as a process sees it: where, its kind, its disk and which folder of the disk it shows."""
    return json.loads(host.run(["findmnt", "-J", "-l", *of, "-o", "TARGET,FSTYPE,FSROOT,MAJ:MIN,VFS-OPTIONS"]))["filesystems"]


def mounts_of(host):
    """{folder: kind of file system} of everything mounted on the host."""
    return {m["target"]: m["fstype"] or "" for m in mount_table(host)}


def writable(container):
    """[(source, target)] of what the container may write in and stays when it ends."""
    found = {(os.path.realpath(m["Source"]), m["Destination"]) for m in container.mounts
             if m.get("Type") in ("bind", "volume") and m.get("RW") and m.get("Source")}
    return sorted((s, t) for s, t in found if not any(within(s, skip) for skip in NOT_DATA) and not special(s))


def special(path):
    """Sockets and devices hold no data."""
    try:
        mode = os.stat(path).st_mode
    except OSError:
        return False
    return not (stat.S_ISDIR(mode) or stat.S_ISREG(mode))


def moved_away(host, mine):
    """A folder that is not where Docker will look for it: the app would start with an empty one."""
    for container in mine:
        for source, target in writable(container):
            if not os.path.exists(source):
                return f"{container.name} writes in {target}, but {source} is not on this host any more."
            if container.running and not host.is_same(container.state.get("Pid"), target, source):
                return f"{container.name} writes in {target}, but {source} was replaced and is not what it uses now. Restart it first."
    return None


def same_mounts(config, container):
    """Whether Compose would give the container the folders and volumes it has now. The mark that
    Compose puts on a service says nothing of the real name of its volumes."""
    wanted, unnamed = set(), set()
    for item in config["services"][container.service].get("volumes") or []:
        if item.get("type") == "bind":
            wanted.add(("bind", os.path.realpath(item["source"]), item["target"].rstrip("/")))
        elif item.get("type") == "volume" and item.get("source"):
            wanted.add(("volume", config["volumes"][item["source"]]["name"], item["target"].rstrip("/")))
        elif item.get("type") == "volume":
            unnamed.add(item["target"].rstrip("/"))
    now = set()
    for m in container.mounts:
        target = m["Destination"].rstrip("/")
        if m.get("Type") == "bind":
            now.add(("bind", os.path.realpath(m["Source"]), target, bool(m.get("RW"))))
        elif m.get("Type") == "volume" and target not in unnamed and (not UNNAMED.fullmatch(m.get("Name") or "") or ("volume", m["Name"], target) in wanted):
            now.add(("volume", m["Name"], target, bool(m.get("RW"))))
    has = {item[:3] for item in now}
    # Secrets and configs are also mounts, always read-only, and are named elsewhere in the file.
    return wanted <= has and all(item[:3] in wanted for item in now if item[3])


def mounts_kept(container):
    """What a container made again must have at the same places, apart from its volumes without a name."""
    return sorted([m["Type"], m["Name"] if m["Type"] == "volume" else os.path.realpath(m["Source"]), m["Destination"].rstrip("/"), bool(m.get("RW"))]
                  for m in container.mounts if m.get("Type") == "bind" or m.get("Type") == "volume" and not UNNAMED.fullmatch(m.get("Name") or ""))


def unnamed(container):
    """{folder: volume} of its volumes without a name. One made again gets the same ones, as Compose does."""
    return {m["Destination"]: m["Name"] for m in container.mounts if m.get("Type") == "volume" and UNNAMED.fullmatch(m.get("Name") or "")}


def places(container):
    """[(source, target)] of all that comes from the host, also what it only reads."""
    found = {(os.path.realpath(m["Source"]), m["Destination"]) for m in container.mounts if m.get("Type") in ("bind", "volume") and m.get("Source")}
    return sorted((s, t) for s, t in found if not any(within(s, skip) for skip in NOT_DATA) and not special(s))


def origins(mine):
    """{source: which folder it is}. The same name could be another one later."""
    return {source: identity(source) for c in mine for source, _ in places(c)}


def identity(path):
    try:
        status = os.stat(path)
        return [status.st_dev, status.st_ino]
    except OSError:
        return None


def folders(host, mine, others):
    """What holds data: ([{source, target, bytes}], [{source, target, reason}])."""
    mounts = mount_table(host)
    mounted = {m["target"]: m["fstype"] or "" for m in mounts}
    saved, outside = [], []
    for source, target in sorted({pair for c in mine for pair in writable(c)}):
        if not os.path.exists(source):
            continue  # told by moved_away
        if reason := left_out(source, mounted, used_by(host, others, source, mounts)):
            outside.append({"source": source, "target": target, "reason": reason})
            continue
        try:
            size = int(host.run(["du", "-sxB1", source], 60).split()[0])
        except Failed:
            size = LARGE + 1  # too many files to even count them
        if size > LARGE:
            outside.append({"source": source, "target": target, "reason": "large"})
        else:
            saved.append({"source": source, "target": target, "bytes": size})
    return saved, outside


def left_out(source, mounted, elsewhere):
    holder = max((m for m in mounted if within(source, m)), key=len, default="/")
    if mounted.get(holder, "").startswith(NETWORK):
        return "network"
    if source in mounted or any(within(m, source) for m in mounted):
        return "mount"
    if len(PurePosixPath(source).parts) <= 2 or any(within(source, s) for s in SYSTEM) or within(DOCKER, source):
        return "system"
    return "shared" if shares(source, elsewhere) else None


def used_by(host, others, source, mounts):
    """All that other containers mount, except the disk of the system by one that only watches it."""
    return {os.path.realpath(m["Source"]) for c in others for m in c.mounts
            if m.get("Source") and not (watches(m) and only_on_the_system_disk(source, mounts) and cannot_write(host, c, source, mounts))}


def watches(mount):
    """The whole host, only to read, as those that measure it do."""
    return mount.get("Type") == "bind" and mount.get("Source") == "/" and mount.get("RW") is False


def only_on_the_system_disk(source, mounts):
    """Whether "/" is the only way to a folder. What else is mounted may come along with it and be writable."""
    root = root_of(mounts)
    return bool(root) and known(mounts) and not any(
        within(source, m["target"]) or within(m["target"], source) or leads(m, source, root) for m in mounts if m is not root)


def cannot_write(host, container, source, mounts):
    """Whether one that is on sees a folder only to read. It may keep what the host had mounted when it started."""
    if not container.running:
        return True  # it will start with what the host has now
    try:
        seen = mount_table(host, "-N", str(container.state.get("Pid") or ""))
    except (Failed, ValueError, KeyError):
        return False
    ways = [m for m in seen if leads(m, source, root_of(mounts))] if known(seen) else []
    return bool(ways) and all("ro" in (m.get("vfs-options") or "").split(",") for m in ways)


def root_of(mounts):
    return next((m for m in mounts if m["target"] == "/"), None)


def known(mounts):
    return bool(mounts) and all(m.get("fsroot") and m.get("maj:min") for m in mounts)


def leads(mount, source, root):
    """Whether a mount shows a folder of the system disk, a part of it or what holds it."""
    there = root["fsroot"].rstrip("/") + source  # its place in the disk
    same_disk = mount["maj:min"] == root["maj:min"] or mount.get("fstype") == root.get("fstype") == "btrfs"
    return same_disk and (within(there, mount["fsroot"]) or within(mount["fsroot"], there))


def shares(source, elsewhere):
    # A container that sees all of Docker's volumes, such as Portainer's agent, is not another user of one of them.
    inventory = (DOCKER, "/var/lib/docker") if within(source, DOCKER) else ()
    return any(within(other, source) or (within(source, other) and other not in inventory) for other in elsewhere)


def users(host, source, others):
    """The names of the containers, on or off, that use a folder or a part of it."""
    mounts = []
    if any(watches(m) for c in others for m in c.mounts):
        try:
            mounts = mount_table(host)
        except (Failed, ValueError, KeyError):
            pass  # not known: then they count too
    return [c.name for c in others if shares(source, used_by(host, [c], source, mounts))]


def changed_files(host, mine):
    """Files the containers changed in themselves: any update loses them."""
    found = set()
    for container in mine:
        lines = [line.split(" ", 1) for line in host.run(["docker", "diff", container.id], 120).splitlines() if " " in line]
        paths = [path for _, path in lines]
        targets = [m["Destination"] for m in container.mounts]
        parents = {str(parent) for path in (*paths, *targets) for parent in PurePosixPath(path).parents}
        for kind, path in lines:
            if (kind != "D" and path in parents) or any(within(path, t) for t in (*targets, *PASSING)) or PASSING_NAMES & set(PurePosixPath(path).parts) or any(place in path for place in PASSING_PLACES):
                continue
            if kind == "C" and host.is_folder(container.id, path):
                continue  # only its owner or its date
            found.add(path)
    return sorted(found)


def together(everyone, me):
    """The containers that an update of this one changes: those that run the same build under the
    same name, also in other projects, because Docker keeps one build for each name."""
    same = [c for c in everyone if c.key and c.ref == me.ref and c.image_id == me.image_id]
    real = lambda project: {os.path.realpath(path) for path in project.files}
    taken, found = real(me.project), [c for c in same if c.project.name == me.project.name]
    for name in sorted({c.project.name for c in same} - {me.project.name}):
        theirs = [c for c in same if c.project.name == name]
        files = {path for c in theirs for path in real(c.project)}
        if not files & taken and not any(c.project.missing() for c in theirs):
            taken |= files
            found += theirs
    return sorted(found, key=lambda c: (c.project.name, c.service, c.name))


def is_store(ref):
    return (full(ref)[0] or "").rsplit("/", 1)[-1] in STORES


def short(ref):
    return (full(ref)[0] or "").rsplit("/", 1)[-1]


def engine_of(ref):
    return next((engine for kinds, engine in KNOWN.items() if short(ref).startswith(kinds)), {})


def asking(ref):
    """The commands that ask a database whether it is ready, or nothing if this is not one that can be saved."""
    return engine_of(ref).get("ask", ())


def database(project_images, mine):
    """Whether an update could change a database: its own or the one it uses."""
    variables = [entry.partition("=")[0] for c in mine for entry in c.config.get("Env") or []]
    return any(short(ref).startswith(DATABASES) for ref in project_images) or any(v.startswith(DATABASE_NAMES) for v in variables)


def elsewhere(mine, rest):
    """Whether the variables of an app name a database that is not beside it."""
    known = {word for c in rest for word in (c.service, c.name, *c.aliases)}
    for entry in (entry for c in mine for entry in c.config.get("Env") or []):
        name, _, value = entry.partition("=")
        if value and (found := PLACE.fullmatch(name)):
            if found[1] in ("URL", "URI"):
                value = value.partition("://")[2].partition("/")[0].rpartition("@")[2]
            if value.partition(":")[0] not in known:
                return True
    return False


def data_of(host, base):
    """Where the data of a running database is on the host, or None if it cannot be told."""
    inside = host.works_in(base, engine_of(base.ref)["programs"])
    if not inside:
        return None
    holders = [m for m in base.mounts if m.get("Destination") and within(inside, m["Destination"].rstrip("/") or "/")]
    mount = max(holders, key=lambda m: len(m["Destination"]), default=None)
    if not mount or mount.get("Type") not in ("bind", "volume") or not mount.get("RW") or not mount.get("Source"):
        return None
    if any(m is not mount and within(m.get("Destination") or "/", inside) for m in base.mounts):
        return None  # a part of it, such as its log, is mounted from elsewhere: the folder of the host does not show it
    return os.path.normpath(os.path.join(os.path.realpath(mount["Source"]), os.path.relpath(inside, mount["Destination"])))


def all_there(host, base_ref, where):
    """Whether a folder is the one of the data of a database, and has all of it."""
    return all(any(os.path.exists(os.path.join(where, name)) for name in one) for one in engine_of(base_ref)["marks"]) and not host.leads_away(where)


def one_each(saved):
    """A folder that is inside another one, or that is seen at two places, is saved once."""
    found = []
    for item in sorted(saved, key=lambda i: (len(PurePosixPath(i["source"]).parts), i["source"], i["target"])):
        if not any(within(item["source"], other["source"]) for other in found):
            found.append(item)
    return sorted(found, key=lambda i: (i["source"], i["target"]))


def company(name, everyone, mine, images):
    """(the rest of the projects that have a database, what stops the update). They are stopped, saved and
    started again with the app, and keep their version. `images`: {project: those its files name}."""
    if all(is_store(c.ref) for c in mine):
        return [], None
    if own := [c.name for c in mine if short(c.ref).startswith(DATABASES)]:
        return [], f"{names(own)} is a database. Its version is changed by hand."
    found = []
    for project in sorted({c.project.name for c in mine}):
        rest = [c for c in everyone if c.key and c.project.name == project and c not in mine]
        if not database([*images.get(project, ()), *(c.ref for c in rest)], [c for c in mine if c.project.name == project]):
            continue
        bases = [c for c in rest if short(c.ref).startswith(DATABASES)]
        if not bases:
            return [], f"{name} uses a database that is not one of the services of {project}, so it cannot be saved with it. Update it by hand."
        if other := [c.name for c in bases if not asking(c.ref)]:
            return [], f"{names(other)} is a kind of database that cannot be saved from here yet. Update {name} by hand."
        if off := [c.name for c in bases if not c.running]:
            return [], f"{names(off)} is off. {name} uses it, so turn it on first."
        if open_ones := [c.name for c in bases if "host" in c.networks or c.bindings and any(c.bindings.values()) or c.borrows()]:
            return [], f"{names(open_ones)} can be used from outside {project}, and going back would change it for others too. Update {name} by hand."
        if elsewhere([c for c in mine if c.project.name == project], rest):
            return [], f"{name} uses a database that is not the one of {project}, so it cannot be saved with it. Update it by hand."
        if near := [c.name for c in everyone if c not in mine and c not in rest and any(c.networks & b.networks for b in bases)]:
            return [], f"{names(near)} can also use the database of {name}, and going back would change it for them too. Update it by hand."
        found += rest
    return sorted(found, key=lambda c: (c.project.name, c.service, c.name)), None


def review(host, name, tag, digest, busy=None):
    """What an update to a version would do, and what stops it."""
    if not TAG.fullmatch(tag) or not DIGEST.fullmatch(digest):
        raise Refused("The request is not valid.")
    return look(host, name, busy, tag, digest)


def look(host, name, busy=None, tag=None, digest=None, chosen=None):
    """With `chosen`, the manifest of a save, it is about going back to it."""
    if not NAME.fullmatch(name):
        raise Refused("The request is not valid.")
    everyone = containers(host)
    me = next((c for c in everyone if c.name == name), None)
    if me is None:
        raise Refused(f"There is no container {name}.")
    problems = []
    problem = lambda code, message: problems.append({"code": code, "message": message})
    image, old_tag, pinned = full(me.ref)
    short = split(me.ref.partition("@")[0])[0]
    if chosen:
        # A save may have several images: what this one ran then, which is not always what the save was made from.
        ref = next((s["ref"] for s in chosen["services"] if me.key == (s.get("project", me.key and me.key[0]), s["service"])), chosen["from"]["ref"])
        to = {"ref": ref, "tag": chosen["from"]["tag"], "digest": None, "save": chosen["id"]}
    else:
        to = {"ref": me.ref if tag == old_tag else f"{short}:{tag}", "tag": tag, "digest": digest}
    answer = {"name": name, "services": [], "from": {"ref": me.ref, "tag": old_tag, "image_id": me.image_id}, "to": to,
              "helpers": [], "saved": [], "outside": [], "changed": [], "needs": 0, "free": host.free(host.saves), "ports": [], "problems": problems, "version": None}

    if busy() if busy else host.held():
        problem("busy", "Another update is running on this host.")
    project = me.project
    if project is None or me.once:
        problem("no-compose", f"{name} was not made with Docker Compose, so it cannot be updated from here yet.")
        return sealed(answer, [me], "", "")
    if project.missing():
        problem("compose-away", f"The Compose file of {project.name} is not on this host. It was probably created in Portainer.")
        return sealed(answer, [me], "", "")

    mine = together(everyone, me)
    try:
        version = compose.version_of(project, me.service)
    except (ByHand, OSError):
        version = None  # told below, if the version has to change
    if version and {c.project.name for c in mine} == {project.name} and not lent(version, project, everyone):  # one variable, one version: all that follow it go together
        mine = sorted({c.id: c for c in (*mine, *(c for c in everyone if c.key and c.project.name == project.name and c.service in version.services))}.values(),
                      key=lambda c: (c.project.name, c.service, c.name))
    else:
        version = None
    projects = {c.project.name: c.project for c in mine} | {project.name: project}
    family = [c for c in everyone if c.key and c.project.name in projects]
    others = [c for c in everyone if c not in mine]
    group = Group(tuple((projects[name], tuple(sorted({c.service for c in mine if c.project.name == name}))) for name in sorted(projects)),
                  ((project.name, version),) if version else ())
    if version:
        answer["version"] = {"project": project.name, "name": version.name, "path": version.path, "services": version.services}
    then = {(s.get("project", project.name), s["service"]): s["ref"] for s in chosen["services"]} if chosen else {}
    after = {c.key: then.get(c.key, to["ref"]) if chosen else to["ref"] if c.ref == me.ref else c.ref if tag == old_tag else f"{split(c.ref)[0]}:{tag}" for c in mine}
    answer["services"] = [{"project": c.project.name, "service": c.service, "container": c.name, "id": c.id, "ref": c.ref, "to": after[c.key], "image_id": c.image_id, "restart": c.restart} for c in mine]
    who = names(c.name for c in mine)

    kinds = {full(c.ref)[0] for c in mine} - {None}
    mixed = [c for c in family if c not in mine and full(c.ref)[0] in kinds]
    if mixed or any(c.project != projects[c.project.name] for c in mine) or len({(c.ref, c.image_id) for c in mine}) != len({c.ref for c in mine}):
        problem("mixed", f"{names(c.name for c in (*mine, *mixed))} run different builds of {names(kinds)}. Bring them to the same one first.")
    moved = {full(ref)[:2] for c in mine for ref in (c.ref, after[c.key])}
    if sharing := [c.name for c in others if c not in mixed and full(c.ref)[:2] in moved]:
        problem("shared-tag", f"{names(sharing)} also use {short}:{old_tag}, and an update here would move it for them too. Give one of them a fixed version first.")

    by_hand = f"The version of {me.service} is set in a way that must be changed by hand."
    if pinned or not image or (not chosen and tag != old_tag and not same_kind(old_tag, tag)):
        problem("by-hand", by_hand)
    elif not chosen and tag == old_tag and len({c.ref for c in mine}) > 1:
        problem("by-hand", f"{who} have one version and several images, and this is a new build of the same version. Update them by hand.")
    elif not chosen and tag != old_tag and is_major(old_tag, tag):
        problem("major", f"{tag} is a major version. Read its notes and update it by hand.")

    config, print_now, marks, images, reading = "", None, group.marks(), {}, project
    try:
        configs = []
        for reading, services in group.parts:
            wanted = reading.config(host)
            configs.append(wanted)
            hashes = reading.hashes(host, services)
            if version and any(version.name in (item.get("environment") or {}) for name, item in wanted["services"].items() if name not in version.services) or version and set(version.services) - set(services):
                raise ByHand("others would change too")
            images[reading.name] = [item["image"] for item in wanted["services"].values() if item.get("image")]
            if any(wanted["services"].get(c.service, {}).get("image") != c.ref or hashes.get(c.service) != c.labels.get(LABEL + "config-hash") or not same_mounts(wanted, c)
                   for c in mine if c.project.name == reading.name):
                problem("compose-differs", f"The Compose file of {reading.name} has changes that are not running yet. Apply them first.")
        config = json.dumps(configs, sort_keys=True)
        print_now = group.fingerprint(configs)
        if any(p["code"] == "compose-differs" for p in problems):
            pass
        elif any(after[c.key] != c.ref for c in mine):
            group.edits({c.key: (c.ref, after[c.key]) for c in mine})
        elif any(os.path.islink(path) for path in group.files):
            raise ByHand("the file is a link")
    except ByHand:
        if not any(p["code"] == "by-hand" for p in problems):
            problem("by-hand", by_hand)
    except (Failed, ValueError, KeyError):
        problem("compose-differs", f"Docker Compose cannot read the file of {reading.name}. Correct it first.")

    helpers, why = company(name, everyone, mine, images)
    if why:
        problem("database", why)
    answer["helpers"] = [{"project": c.project.name, "service": c.service, "container": c.name, "id": c.id, "ref": c.ref, "image_id": c.image_id, "restart": c.restart} for c in helpers]
    if chosen and [(h["container"], h["image_id"]) for h in answer["helpers"]] != [(h["container"], h["image_id"]) for h in chosen.get("helpers") or []]:
        problem("settings", f"What {group.name} has beside {name}, such as its database, changed version since then. Go back to it by hand.")
    whole = [*mine, *helpers]
    owners = {key for c in mine for key in (c.id, c.name)}
    if borrowing := [c.name for c in others if c.borrows() & owners]:
        problem("lends-network", f"{names(borrowing)} use the network of {who} and would lose it.")

    if away := moved_away(host, whole):
        problem("folder-away", away)
    answer["saved"], answer["outside"] = folders(host, whole, [c for c in others if c not in helpers])
    if helpers:
        answer["saved"] = one_each(answer["saved"])
    for base in (c for c in helpers if asking(c.ref)):
        where = data_of(host, base)
        if reason := next((i["reason"] for i in answer["outside"] if where and within(where, i["source"])), None):
            problem("database", f"The data of {base.name} is {TOO_FAR[reason]}, so it cannot be saved first. Update {name} by hand.")
        elif not where or not any(within(where, i["source"]) for i in answer["saved"]) or not all_there(host, base.ref, where):
            problem("database", f"It cannot be told where all the data of {base.name} is, so it cannot be saved first. Update {name} by hand.")
        next(h for h in answer["helpers"] if h["id"] == base.id)["data"] = where
    if chosen and not (print_now == chosen["fingerprint"] and [[i["source"], i["target"]] for i in answer["saved"]] == chosen["saved"]
                       and placed(answer["services"]) == placed(chosen["services"], project.name)):
        problem("settings", f"The settings of {group.name} changed since that version. Go back to it by hand.")
    answer["changed"] = changed_files(host, mine)
    total = sum(item["bytes"] for item in answer["saved"])
    # Besides the save, the data is unpacked next to itself to go back: once more when a person chose to.
    copies = 2 if chosen else 1
    beside = sum(item["bytes"] for item in answer["saved"] if host.same_disk(item["source"], host.saves))
    answer["needs"] = total * 6 // 5 + GIB + beside * copies
    room = min([host.free(item["source"]) for item in answer["saved"]], default=answer["free"])
    if answer["free"] < answer["needs"] or room < total * copies:
        problem("space", f"This host needs {gib(answer['needs'])} free to save the data first, and has {gib(min(answer['free'], room))}.")
    answer["ports"] = sorted({port for c in mine for address, port in c.published() if host.answers(address, port)})
    if group.marks() != marks:
        raise Refused(f"The Compose file of {group.name} was edited just now. Try again.")
    answer["marks"] = {**marks, "fingerprint": print_now}
    return sealed(answer, whole, marks, config)


def lent(version, project, everyone):
    """Whether another project reads its variables from the same file: its version would change without it."""
    theirs = {path for c in everyone if c.project and c.project.name != project.name for path in (*c.project.env_files, os.path.join(c.project.directory, ".env"))}
    return identity(version.path) in [identity(path) for path in theirs if os.path.exists(path)]


def placed(services, project=None):
    """Older saves do not name the project: it was always that of the app."""
    return sorted((s.get("project", project), s["service"], s["container"]) for s in services)


def sealed(answer, mine, contents, config):
    """Adds the mark of all that was seen: the update goes on only while it stays the same."""
    seen = [sorted((c.id, c.image_id) for c in mine), contents, config, answer["to"], [i["source"] for i in answer["saved"]],
            [(i["source"], i["reason"]) for i in answer["outside"]], answer["changed"]]
    return {"revision": compose.digest(json.dumps(seen, sort_keys=True).encode()), **answer}


def gib(size):
    return f"{size / GIB:.1f} GiB"
