"""Docker Compose projects: their commands, and changing the version in their files without touching anything else."""
import hashlib
import json
import os
import re
import shutil
from dataclasses import dataclass
from pathlib import Path

import yaml

from .host import sync

LABEL = "com.docker.compose."
FOLLOWS = re.compile(r"[^\s$]+:\$(?:(\w+)|\{(\w+)(?::?-[^${}]*)?\})", re.ASCII)  # name:${VERSION} or name:${VERSION:-latest}


class ByHand(Exception):
    """The version is written in a way that a program should not edit."""


@dataclass(frozen=True)
class Project:
    name: str
    directory: str
    files: tuple
    env_files: tuple = ()

    @classmethod
    def of(cls, labels):
        """The project a container belongs to, or None when it was not made with Docker Compose."""
        name, directory, files = (labels.get(LABEL + key) for key in ("project", "project.working_dir", "project.config_files"))
        if not (name and directory and files and labels.get(LABEL + "service")):
            return None
        split = lambda text: tuple(str(Path(directory) / part) for part in text.split(",") if part)
        return cls(name, directory, split(files), split(labels.get(LABEL + "project.environment_file") or ""))

    def command(self, *words):
        args = ["docker", "compose", "--project-directory", self.directory, "-p", self.name]
        for path in self.env_files:
            args += ["--env-file", path]
        for path in self.files:
            args += ["-f", path]
        return args + list(words)

    def missing(self):
        return [path for path in (*self.files, *self.env_files) if not Path(path).is_file()]

    def config(self, host):
        return json.loads(host.run(self.command("config", "--format", "json"), 60))

    def hashes(self, host, services):
        lines = host.run(self.command("config", "--hash", ",".join(services)), 60).splitlines()
        return dict(line.split() for line in lines if len(line.split()) == 2)


@dataclass(frozen=True)
class Version:
    """A variable that is the version of some services of a project, and the file that sets it."""
    name: str
    path: str
    services: tuple


@dataclass(frozen=True)
class Group:
    """What an update changes at once: services of one project or, when others run the same image
    under the same name, of several: [(project, services)]. `versions`: {project: its variable}, as pairs."""
    parts: tuple
    versions: tuple = ()

    @property
    def name(self):
        return " and ".join(project.name for project, _ in self.parts)

    def version(self, project):
        return dict(self.versions).get(project.name)

    @property
    def files(self):
        """What an update may write in."""
        found = []
        for project, _ in self.parts:
            found += project.files
            if version := self.version(project):
                found.append(version.path)
        return found

    def marks(self):
        """What its files say now, without telling it."""
        files = self.files
        env = [path for project, _ in self.parts for path in project.env_files if path not in files]
        return {"files": [digest(Path(p).read_bytes()) for p in files], "env": [digest(Path(p).read_bytes()) for p in env]}

    def configs(self, host):
        return [project.config(host) for project, _ in self.parts]

    def fingerprint(self, configs):
        found = [fingerprint(config, services, self.version(project)) for config, (project, services) in zip(configs, self.parts)]
        return found[0] if len(found) == 1 else digest("".join(found).encode())

    def edits(self, targets):
        """`targets`: {(project, service): (image now, image after)}."""
        found = []
        for project, services in self.parts:
            changes = {s: targets[project.name, s] for s in services if len(set(targets[project.name, s])) == 2}
            version = self.version(project)
            follow = version.services if version else ()
            found += plan_edits(project, {s: change for s, change in changes.items() if s not in follow})
            tags = {tuple(ref.rpartition(":")[2] for ref in change) for s, change in changes.items() if s in follow}
            if len(tags) > 1:
                raise ByHand("one variable cannot be two versions")
            found += [plan_variable(version, *change) for change in tags]
        return found


def fingerprint(config, services, version=None):
    """A mark of a project's settings, apart from the version of these services."""
    others = {name: {k: v for k, v in item.items() if k != "image" or name not in services} for name, item in config["services"].items()}
    for name in version.services if version else ():  # a container may also be given the variables of the file
        if isinstance(given := others.get(name, {}).get("environment"), dict):
            others[name]["environment"] = {k: v for k, v in given.items() if k != version.name}
    return digest(json.dumps({**config, "services": others}, sort_keys=True).encode())


def digest(data):
    return hashlib.sha256(data).hexdigest()


def _entry(mapping, key):
    if not isinstance(mapping, yaml.MappingNode):
        return None, None
    found = [(name, value) for name, value in mapping.value if name.value == key]
    if len(found) > 1:
        raise ByHand(f"{key} is repeated")
    return found[0] if found else (None, None)


def image_span(source, service):
    """Where the image of a service is written: (start, end, quote), or None when this file does not say it."""
    try:
        root = yaml.compose(source, Loader=yaml.SafeLoader)
    except yaml.YAMLError:
        raise ByHand("the file is not plain YAML") from None
    _, services = _entry(root, "services")
    service_key, service_node = _entry(services, service)
    key, value = _entry(service_node, "image")
    if key is None:
        return None
    start, end = value.start_mark, value.end_mark
    if (not isinstance(value, yaml.ScalarNode) or value.style not in (None, "'", '"')
            or not key.start_mark.line == start.line == end.line
            or key.start_mark.index <= service_key.start_mark.index
            or key.start_mark.column <= service_key.start_mark.column):
        raise ByHand("the image is not on one line of its own service")
    raw = source[start.index:end.index]
    if raw.startswith(("&", "*", "!")) or "$" in raw or source[key.end_mark.index:start.index].strip(" :\t"):
        raise ByHand("the image is a reference to something else")
    return start.index, end.index, value.style or ""


def version_of(project, service):
    """The variable that is the version of a service, with all the services that follow it, or None when
    the Compose file says the version itself. It may not be used for anything else."""
    roots = []
    for path in project.files:
        try:
            roots.append(yaml.compose(Path(path).read_text("utf-8"), Loader=yaml.SafeLoader))
        except (yaml.YAMLError, UnicodeDecodeError):
            raise ByHand("the file is not plain YAML") from None
    images = {}
    for root in roots:  # the last file that names it wins
        _, services = _entry(root, "services")
        for key, node in services.value if isinstance(services, yaml.MappingNode) else ():
            if (image := _entry(node, "image")[1]) is not None:
                images[key.value] = image
    named = {name: found[1] or found[2] for name, node in images.items() if isinstance(node, yaml.ScalarNode) and (found := FOLLOWS.fullmatch(node.value))}
    if not (variable := named.get(service)):
        return None
    follow = tuple(sorted(name for name, its in named.items() if its == variable))
    if variable.startswith("COMPOSE_") or any(_entry(root, "include")[0] for root in roots):
        raise ByHand("the variable may be used elsewhere")
    allowed, used = {id(images[name]) for name in follow}, _uses(variable)
    if any(id(node) not in allowed and (used.search(node.value) or node.value == "extends") for root in roots for node in _scalars(root)):
        raise ByHand("the variable is used for something else")
    setting = re.compile(rf"^\s*(?:export\s+)?{variable}\s*[=:]", re.ASCII | re.MULTILINE)
    places = []
    for path in project.env_files or (str(Path(project.directory) / ".env"),):
        try:
            text = Path(path).read_bytes().decode("utf-8")
        except (FileNotFoundError, UnicodeDecodeError):
            raise ByHand("the file of variables cannot be read") from None
        if used.search(text):
            raise ByHand("another variable depends on it")
        places += [path] * len(setting.findall(text))
    if len(places) != 1 or os.path.islink(places[0]):
        raise ByHand("the variable is not set once")
    return Version(variable, places[0], follow)


def _uses(variable):
    return re.compile(rf"\$\{{?{variable}(?!\w)", re.ASCII)


def _scalars(root):
    """Every word of a YAML file, once."""
    seen, left = set(), [root]
    while left:
        node = left.pop()
        if node is None or id(node) in seen:
            continue
        seen.add(id(node))
        if isinstance(node, yaml.ScalarNode):
            yield node
        else:
            left += [part for item in node.value for part in (item if isinstance(item, tuple) else (item,))]


def plan_variable(version, old, new):
    """(path, text now, text after) to change a variable, leaving the rest of its file as it is."""
    text = Path(version.path).read_bytes().decode("utf-8")
    line = re.compile(rf"^({version.name}=(['\"]?)){re.escape(old)}(?=\2[ \t]*(?:[ \t]#[^\n]*)?\r?$)", re.ASCII | re.MULTILINE)
    if os.path.islink(version.path) or len(line.findall(text)) != 1:
        raise ByHand("the version is not written as it runs")
    return version.path, text, line.sub(lambda found: found[1] + new, text)


def plan_edits(project, changes):
    """[(path, text now, text after)] to give each service its new image, in the last file that names it."""
    files = {}
    for path in project.files if changes else ():
        if os.path.islink(path):
            raise ByHand("the file is a link")
        try:
            files[path] = Path(path).read_bytes().decode("utf-8")
        except UnicodeDecodeError:
            raise ByHand("the file is not UTF-8") from None
    regions = {}
    for service, (old, new) in changes.items():
        for path, source in reversed(files.items()):
            if span := image_span(source, service):
                start, end, quote = span
                if source[start:end] != f"{quote}{old}{quote}":
                    raise ByHand("the image is not written as it runs")
                regions.setdefault(path, []).append((start, end, f"{quote}{new}{quote}"))
                break
        else:
            raise ByHand("no file names the image")
    edits = []
    for path, places in regions.items():
        text = files[path]
        for start, end, new in sorted(places, reverse=True):
            text = text[:start] + new + text[end:]
        edits.append((path, files[path], text))
    return edits


def fill(path, before, after, temporary):
    """Prepare the new text of a file that is still as it was read, in an empty file next to it."""
    path = Path(path)
    if path.is_symlink() or path.read_bytes() != before:
        raise ByHand("the file changed")
    status = path.stat()
    with os.fdopen(os.open(temporary, os.O_WRONLY | os.O_NOFOLLOW), "wb") as file:
        shutil.copystat(path, temporary)
        os.fchown(file.fileno(), status.st_uid, status.st_gid)
        file.write(after)
        file.flush()
        os.fsync(file.fileno())

