"""Pure functions over a container's configuration file. Nothing here writes one."""
import re
import shlex
import urllib.parse

ENV = "lxc.environment.runtime"
SAFE = re.compile(r"[\w!%+,\-./:=@^]+", re.ASCII)


class Conf:
    def __init__(self, items, description="", sections=None):
        self.items, self.description, self.sections = items, description, sections or {}
        self.digest = None

    def get(self, key):
        return next((value for name, value in self.items if name == key), None)

    def all(self, key):
        return [value for name, value in self.items if name == key]

    def keys(self):
        return [name for name, _ in self.items]

    def env(self):
        pairs = [p for value in self.all("env") for p in value.split("\0")] + self.all(ENV)
        return dict(p.split("=", 1) for p in pairs if "=" in p)

    def mounts(self):
        found = {}
        for name, value in self.items:
            if re.fullmatch(r"mp\d+", name):
                volume, options = split_volume(value)
                found[name] = {"volume": volume, "path": options.get("mp", ""), "backup": options.get("backup") == "1"}
        return found


def split_volume(value):
    volume, *rest = value.split(",")
    return volume.removeprefix("volume="), dict(part.split("=", 1) for part in rest if "=" in part)


def parse(text):
    current = Conf([])
    whole, notes = current, []
    for line in text.split("\n"):
        heading = re.fullmatch(r"\[(.+)\]\s*", line)
        if heading:
            current = whole.sections[heading[1]] = Conf([])
        elif line.startswith("#"):
            if current is whole:
                notes.append(urllib.parse.unquote(line[1:]))
        elif raw := re.match(r"(lxc\.[a-z0-9_\-.]+)(?::|\s*=)\s*(.*?)\s*$", line):
            current.items.append((raw[1], raw[2]))
        elif ":" in line:
            key, value = line.split(":", 1)
            current.items.append((key.strip(), value.strip(" ")))
    whole.description = "\n".join(notes).strip()
    return whole


def command_line(args):
    """Same quoting as Proxmox gives to an image's command."""
    return " ".join(a if SAFE.fullmatch(a) else "'" + a.replace("'", "'\\''") + "'" for a in args)


def same_command(text, args):
    try:
        return shlex.split(text or "") == list(args)
    except ValueError:
        return False


def merge(live, old, new):
    """Take the new image's defaults and keep whatever the user changed or removed."""
    env, changes = {}, []
    mine = live.env()
    for name, value in new["env"].items():
        if name in old["env"] and name not in mine:
            changes.append(f"{name}: stays removed")
        elif name in mine and mine[name] != old["env"].get(name):
            env[name] = mine[name]
        else:
            env[name] = value
            if name not in mine:
                changes.append(f"{name}: added by the image")
            elif mine[name] != value:
                changes.append(f"{name}: new default")
    for name, value in mine.items():
        if name not in new["env"]:
            if old["env"].get(name) == value:
                changes.append(f"{name}: removed by the image")
            else:
                env[name] = value
    entrypoint = live.get("entrypoint") or ""
    if same_command(entrypoint, old["entrypoint"]):
        if list(old["entrypoint"]) != list(new["entrypoint"]):
            entrypoint = command_line(new["entrypoint"])
            changes.append("Start command: new default")
    elif list(old["entrypoint"]) != list(new["entrypoint"]):
        changes.append("Start command: yours is kept, and the image changed its own")
    return {"entrypoint": entrypoint, "env": env}, changes


def raw_options(defaults):
    """Image settings that Proxmox keeps as raw lxc options."""
    return {name: defaults.get(name, "") for name in ("cwd", "user", "signal")}
