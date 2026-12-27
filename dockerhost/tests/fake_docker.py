"""A Docker host in memory. Compose files and folders with data are real files, in a folder of the test."""
import contextlib
import hashlib
import json
import re
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path

import yaml

from oci_docker import gate
from oci_docker.compose import LABEL
from oci_docker.host import Failed, Host
from oci_docker.review import GIB, full


def sha(letter):
    return "sha256:" + (letter * 64)[:64]


def named(ref):
    image, tag, digest = full(ref)
    return f"{image}@{digest}" if digest else f"{image}:{tag}"


class Cut(BaseException):
    """The power went, or somebody killed the program."""


class FakeHost(Host):
    def __init__(self, root):
        self.root = Path(root)
        self.saves, self.lock = self.root / "backups", self.root / "lock"
        self.images, self.registry, self.items = {}, {}, []
        self.mounted, self.sizes, self.folders, self.replaced = {"/": "ext4"}, {}, set(), set()
        self.again = {}  # what findmnt says of a folder that is mounted twice
        self.seen = [{"target": "/host", "fstype": "ext4", "fsroot": "/", "maj:min": "8:0", "vfs-options": "ro,relatime"}]  # by one that watches the host
        self.room, self.clock, self.made, self.calls, self.taken = 100 * GIB, 0.0, 0, [], False
        self.points, self.cut_at, self.on_command, self.units, self.signing, self.inside, self.program = 0, None, None, set(), None, {}, "mariadbd"

    # Cuts.
    def point(self, halfway=None):
        self.points += 1
        if self.points == self.cut_at:
            if halfway:
                halfway()
            raise Cut

    def reboot(self):
        """Docker starts again what its restart policy says, whoever stopped it."""
        was = [c for c in self.items if c["State"]["Running"]]
        for c in self.items:
            self.stop(c)
        for c in self.items:
            if not c["State"]["StartedAt"]:
                continue  # Docker leaves alone one that never ran: seen with Docker 26.1
            policy = c["HostConfig"]["RestartPolicy"]["Name"]
            if policy == "always" or policy in ("unless-stopped", "on-failure") and c in was:
                self.start(c)

    # What the machine answers.
    def free(self, path):
        return self.room

    def tell(self, args, timeout):
        self.run(args, timeout)

    @contextlib.contextmanager
    def making(self, op, book):
        self.signing = book
        try:
            yield {"DOCKER_HOST": "unix://test"}
        finally:
            self.signing = None

    def held(self):
        return self.taken

    def is_same(self, pid, target, source):
        return source not in self.replaced

    def works_in(self, container, programs):
        if self.program not in programs:
            return None
        mounts = self.by_id(container.id)["Mounts"]
        return self.inside.get(container.name, mounts[0]["Destination"] if mounts else "/")

    def is_folder(self, container, path):
        return path in self.folders

    def monotonic(self):
        return self.clock

    def sleep(self, seconds):
        self.clock += seconds

    def answers(self, address, port):
        return any(c["State"]["Running"] and port not in self.images[c["Image"]].get("deaf", ())
                   for c in self.items for found in c["NetworkSettings"]["Ports"].values() for b in found if int(b["HostPort"]) == port)

    # Building the scene.
    def image(self, letter, *refs, pulled=True, **more):
        """An image with these names. `more`: start(host, item), deaf ports, restarts, health."""
        self.images[sha(letter)] = {"tags": {named(r) for r in refs if "@" not in r}, "digests": {named(r) for r in refs if "@" in r}, **more}
        return sha(letter)

    def project(self, name, text, up=True):
        folder = self.root / "stacks" / name
        folder.mkdir(parents=True, exist_ok=True)
        (folder / "compose.yaml").write_text(text.replace("ROOT", str(self.root)))
        flags = ["--project-directory", str(folder), "-p", name, "-f", str(folder / "compose.yaml")]
        if up:
            self.up(flags, [])
        return folder / "compose.yaml"

    def named(self, name):
        return next(c for c in self.items if c["Name"] == f"/{name}")

    def alone(self, name, ref, **more):
        """A container made with `docker run`."""
        item = self.create({"image": ref}, name, {})
        item["HostConfig"].update(more)
        return item

    # Docker itself.
    def id_of(self, ref):
        if ref in self.images:
            return ref
        found = [i for i, image in self.images.items() if named(ref) in image["tags"] | image["digests"]]
        if not found:
            raise Failed(["docker", "image"], "exited with 1")
        return found[0]

    @staticmethod
    def volumes(service):
        """As `docker compose config` writes them."""
        found = []
        for text in service.get("volumes") or []:
            if ":" not in text:
                found.append({"type": "volume", "target": text})
                continue
            source, target, *mode = text.split(":")
            found.append({"type": "bind" if source.startswith("/") else "volume", "source": source, "target": target, **({"read_only": True} if mode == ["ro"] else {})})
        return found

    def create(self, service, name, labels, volumes=None, start=True):
        self.made += 1
        mounts = []
        for n, item in enumerate(self.volumes(service)):
            if "source" not in item:  # Docker makes a volume, unless it is told which one
                given = self.signing.volumes(name) if self.signing else {}
                item["source"] = given.get(item["target"]) or hashlib.sha256(f"{name} {self.made} {n}".encode()).hexdigest()
            real = (volumes or {}).get(item["source"], {}).get("name", item["source"])
            mount = {"Type": item["type"], "Source": item["source"], "Destination": item["target"], "RW": not item.get("read_only")}
            mounts.append(mount if item["type"] == "bind" else {**mount, "Name": real, "Source": str(self.root / "volumes" / real)})
            if mounts[-1]["Source"].startswith(str(self.root)) and not Path(mounts[-1]["Source"]).exists():
                Path(mounts[-1]["Source"]).mkdir(parents=True)
        ports = {}
        for text in service.get("ports") or []:
            public, private = text.split(":")
            ports[f"{private}/tcp"] = [{"HostIp": "0.0.0.0", "HostPort": public}]
        item = {
            "Id": hashlib.sha256(f"{name} {self.made}".encode()).hexdigest(), "Image": self.id_of(service["image"]), "Name": f"/{name}",
            "Config": {"Image": service["image"], "Labels": labels, "Env": [f"{k}=secret" for k in service.get("environment") or []]},
            "HostConfig": {"RestartPolicy": {"Name": service.get("restart", "no"), "MaximumRetryCount": 0}, "NetworkMode": service.get("network_mode", "default")},
            "State": {"Running": False, "Status": "created", "Pid": 0, "StartedAt": "", "FinishedAt": "0"}, "Mounts": mounts,
            "NetworkSettings": {"Ports": ports}, "RestartCount": 0, "Diff": [],
        }
        self.items.append(item)
        if start:
            self.start(item)
        return item

    def start(self, item):
        if item["State"]["Running"]:
            return
        self.clock += 1
        image = self.images[item["Image"]]
        item["State"].update({"Running": True, "Restarting": False, "Status": "running", "Pid": 100 + self.made, "StartedAt": str(self.clock)})
        item["RestartCount"] = image.get("restarts", 0)
        if image.get("health"):
            item["State"]["Health"] = {"Status": image["health"]}
        if image.get("start"):
            image["start"](self, item)

    def stop(self, item):
        if item["State"]["Running"]:
            self.clock += 1
            item["State"].update({"Running": False, "Status": "exited", "Pid": 0, "FinishedAt": str(self.clock)})

    # Commands.
    def run(self, args, timeout=60, log=None, env=None):
        self.calls.append(args)
        if self.on_command:
            self.on_command(args)
        self.point()
        out = self.answer(args)
        self.point()
        if log:
            with open(log, "a") as file:
                file.write(f"$ {' '.join(args[:4])}\n")
        return out if isinstance(out, str) else json.dumps(out)

    def answer(self, args):
        match args:
            case ["docker", "ps", "-aq", "--no-trunc"]:
                return "\n".join(c["Id"] for c in self.items)
            case ["docker", "container", "inspect", *ids]:
                found = [c for i in ids for c in self.items if i in (c["Id"], c["Name"][1:])]
                if len(found) != len(ids):
                    raise Failed(args, "exited with 1")
                return found
            case ["docker", "diff", one]:
                return "\n".join(next(c for c in self.items if c["Id"] == one)["Diff"])
            case ["docker", "compose", *rest]:
                return self.compose(rest)
            case ["findmnt", "-J", "-l", "-N", pid, *_]:
                if not int(pid):
                    raise Failed(args, "exited with 1")
                return {"filesystems": self.seen}
            case ["findmnt", *_]:
                return {"filesystems": [{"target": t, "fstype": f, "fsroot": "/", "maj:min": f"8:{n}", **self.again.get(t, {})} for n, (t, f) in enumerate(self.mounted.items())]}
            case ["du", "-sxB1", path]:
                if path in self.sizes and self.sizes[path] is None:
                    raise Failed(args, "took more than 60 s")
                files = [Path(path), *Path(path).rglob("*")]
                return f"{self.sizes.get(path, sum(f.stat().st_size for f in files if f.is_file()))}\t{path}"
            case ["docker", "tag", old, new]:
                found = self.id_of(old)
                for image in self.images.values():
                    image["tags"].discard(named(new))
                self.images[found]["tags"].add(named(new))
                return ""
            case ["docker", "pull", "--quiet", ref]:
                if named(ref) not in self.registry:
                    raise Failed(args, "exited with 1")
                self.images[self.registry[named(ref)]]["digests"].add(named(ref))
                return ref
            case ["docker", "image", "inspect", ref]:
                return [{"Id": self.id_of(ref)}]
            case ["docker", "image", "rm", tag]:
                self.images[self.id_of(tag)]["tags"].discard(named(tag))
                return ""
            case ["docker", "update", policy, *ids]:
                for one in ids:
                    name, _, count = policy.removeprefix("--restart=").partition(":")
                    self.by_id(one)["HostConfig"]["RestartPolicy"] = {"Name": name, "MaximumRetryCount": int(count or 0)}
                return ""
            case ["docker", "start", one]:
                self.start(self.by_id(one))
                return ""
            case ["docker", "restart", one]:
                self.stop(self.by_id(one))
                self.start(self.by_id(one))
                return ""
            case ["docker", "volume", "inspect", name]:
                if not (self.root / "volumes" / name).exists():
                    raise Failed(args, "exited with 1")
                return [{"Name": name, "Mountpoint": str(self.root / "volumes" / name)}]
            case ["docker", "exec", one, "redis-cli", "ping"]:
                found = self.by_id(one)
                if not found["State"]["Running"]:
                    raise Failed(args, "exited with 1")
                return self.images[found["Image"]].get("says", "PONG") + "\n"
            case ["docker", "exec", one, "pg_isready" | "mariadb-admin" | "mysqladmin" as word, *_]:
                found = self.by_id(one)
                if not found["State"]["Running"] or word not in self.images[found["Image"]].get("tools", ()):
                    raise Failed(args, "exited with 1")
                return ""
            case ["docker", "stop", *ids]:
                ids = ids[2:] if ids[0] == "-t" else ids
                self.point(lambda: self.stop(self.by_id(ids[0])))
                for one in ids:
                    self.stop(self.by_id(one))
                return ""
            case ["docker", "rm", *ids]:
                self.point(lambda: self.items.remove(self.by_id(ids[0])))
                for one in ids:
                    if self.by_id(one)["State"]["Running"]:
                        raise Failed(args, "exited with 1")
                    self.items.remove(self.by_id(one))
                return ""
            case ["tar", *_]:
                if "-xpf" in args:
                    self.point(lambda: Path(args[args.index("-C") + 1], "half").write_text("half"))
                return self.really(args)
            case ["sync", "-f", _]:
                return ""
            case ["systemd-run", *_, op_id]:
                self.units.add(op_id)
                return ""
            case ["systemctl", "show", *_, name]:
                return "active\n" if name.removeprefix("oci-console-") in self.units else "inactive\n"
        raise AssertionError(f"unexpected command: {args}")

    @staticmethod
    def really(args):
        done = subprocess.run(args, capture_output=True, check=False)
        if done.returncode:
            raise Failed(args, f"exited with {done.returncode}")
        return done.stdout.decode()

    def by_id(self, one):
        found = [c for c in self.items if c["Id"] == one]
        if not found:
            raise Failed(["docker"], "exited with 1")
        return found[0]

    def compose(self, rest):
        flags, words = [], list(rest)
        while words and words[0].startswith("-"):
            flags += [words.pop(0), words.pop(0)]
        verb, *more = words
        if verb == "config":
            services = self.services(flags)
            if more == ["--format", "json"]:
                return {"name": self.option(flags, "-p")[0], "volumes": self.named_volumes(flags),
                        "services": {name: {**s, "volumes": self.volumes(s)} for name, s in services.items()}}
            return "\n".join(f"{s} {self.hash(services[s])}" for s in more[1].split(","))
        return self.change(flags, verb, more)

    def change(self, flags, verb, more):
        project = self.option(flags, "-p")[0]
        self.services(flags)  # a file that cannot be read fails here too
        names = [w for w in more if w in self.services(flags)]
        there = {c["Config"]["Labels"][LABEL + "service"] for c in self.items if c["Config"]["Labels"].get(LABEL + "project") == project}
        if verb == "up":
            assert more[0] in ("-d", "--no-start") and more[1:6] == ["--no-deps", "--no-build", "--pull", "never", "--no-recreate"], more
            if missing := [n for n in names if n not in there]:
                self.point(lambda: self.up(flags, missing[:1], start=False, sign=self.signing))
                self.up(flags, missing, start=False, sign=self.signing)
            if more[0] == "-d":
                theirs = [c for c in self.items if c["Config"]["Labels"].get(LABEL + "project") == project and c["Config"]["Labels"][LABEL + "service"] in names]
                self.point(lambda: self.start(theirs[0]))
                for c in theirs:
                    if self.signing and not self.signing.owns(c["Id"]):
                        raise Failed(["docker", "compose", "up"], "somebody else made that container")
                    self.start(c)
        else:
            raise AssertionError(f"unexpected command: compose {verb}")
        return ""

    @staticmethod
    def option(flags, name):
        return [value for key, value in zip(flags[::2], flags[1::2]) if key == name]

    def services(self, flags):
        merged = {}
        for path in self.option(flags, "-f"):
            try:
                for name, service in (yaml.safe_load(self.filled(flags, Path(path).read_text()))["services"] or {}).items():
                    merged.setdefault(name, {}).update(service)
                    if service.get("env_file"):
                        merged[name]["environment"] = {**self.variables(flags), **(service.get("environment") or {})}
            except (OSError, yaml.YAMLError, TypeError, KeyError):
                raise Failed(["docker", "compose", "config"], "exited with 15") from None
        return merged

    def variables(self, flags):
        found = {}
        for path in self.option(flags, "--env-file") or [self.option(flags, "--project-directory")[0] + "/.env"]:
            if Path(path).exists():
                found.update(re.findall(r"^(\w+)=['\"]?([^'\"\s]*)", Path(path).read_text(), re.MULTILINE))
        return found

    def filled(self, flags, text):
        known = self.variables(flags)
        return re.sub(r"\$\{(\w+)(?::-([^}]*))?\}", lambda found: known.get(found[1]) or found[2] or "", text)

    def named_volumes(self, flags):
        found = {item["source"]: {"name": item["source"]} for s in self.services(flags).values() for item in self.volumes(s) if item["type"] == "volume" and "source" in item}
        for path in self.option(flags, "-f"):
            for key, value in (yaml.safe_load(Path(path).read_text()).get("volumes") or {}).items():
                found[key] = {"name": (value or {}).get("name", key)}
        return found

    @staticmethod
    def hash(service):
        return hashlib.sha256(json.dumps(service, sort_keys=True).encode()).hexdigest()

    def up(self, flags, only, start=True, sign=None):
        project, directory = self.option(flags, "-p")[0], self.option(flags, "--project-directory")[0]
        for name, service in self.services(flags).items():
            if only and name not in only:
                continue
            labels = {LABEL + k: v for k, v in {
                "project": project, "service": name, "project.working_dir": directory, "project.config_files": ",".join(self.option(flags, "-f")),
                "config-hash": self.hash(service), "oneoff": "False",
                "project.environment_file": ",".join(self.option(flags, "--env-file"))}.items()}
            for container in [service["container_name"]] if "container_name" in service else [f"{project}-{name}-{n + 1}" for n in range(service.get("scale", 1))]:
                self.items = [c for c in self.items if c["Name"] != f"/{container}"]
                label = sign.label() if sign else None
                item = self.create(service, container, {**labels, **({gate.LABEL: label} if sign else {})}, self.named_volumes(flags), start)
                if sign:
                    self.point()
                    sign.made(label, item["Id"])


class Scene(unittest.TestCase):
    """One app with a folder and a port, and a newer version of it in the registry."""

    TEXT = """# my notes
services:
  web:
    image: a/web:1.2.3   # the version
    container_name: web
    restart: unless-stopped
    volumes: ["ROOT/data/web:/data"]
    ports: ["8080:80"]
"""

    def setUp(self):
        self.root = Path(tempfile.mkdtemp(prefix="oci-docker-"))
        self.addCleanup(shutil.rmtree, self.root, ignore_errors=True)
        self.host = self.make()
        self.old = self.host.image("1", "a/web:1.2.3", "a/web@" + sha("a"))
        self.new = self.host.image("2")
        self.host.registry["docker.io/a/web@" + sha("b")] = self.new
        self.data = self.root / "data" / "web"
        self.data.mkdir(parents=True)
        (self.data / "file").write_text("old data")
        self.file = self.host.project("tools", self.TEXT)

    def make(self):
        return FakeHost(self.root)
