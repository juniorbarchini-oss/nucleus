"""Work out which image a container came from. Proxmox does not keep it, so this only proposes: nothing here writes."""
import contextlib
import json
import re
import threading
import time

from . import image, listing
from .check import answers
from .conf import same_command
from .host import NotListed
from .run import CommandError, StillRunning

# The word that gives an app away -> its image, for those whose image is not called word/word.
KNOWN = {
    "adguard": "adguard/adguardhome", "adguardhome": "adguard/adguardhome", "beszel": "henrygd/beszel",
    "caddy": "library/caddy", "couchdb": "library/couchdb", "gitea": "gitea/gitea", "grafana": "grafana/grafana",
    "homeassistant": "homeassistant/home-assistant", "jellyfin": "jellyfin/jellyfin", "jellyseerr": "fallenbagel/jellyseerr",
    "kuma": "louislam/uptime-kuma", "mariadb": "library/mariadb", "mosquitto": "library/eclipse-mosquitto",
    "nebula": "ghcr.io/lovelaze/nebula-sync", "nginx": "library/nginx", "ntfy": "binwiederhier/ntfy",
    "pihole": "pihole/pihole", "postgres": "library/postgres", "prowlarr": "linuxserver/prowlarr",
    "qbittorrent": "linuxserver/qbittorrent", "radarr": "linuxserver/radarr", "redis": "library/redis",
    "sonarr": "linuxserver/sonarr", "syncthing": "syncthing/syncthing", "tandem": "ghcr.io/serversathome/tandem", "traefik": "library/traefik",
    "vaultwarden": "vaultwarden/server"}
COMMON = {"app", "bin", "sh", "usr", "local", "docker", "entrypoint", "init", "data", "config", "start", "run", "server",
          "serve", "test", "lab", "new", "old", "node", "python", "java", "opt", "etc", "var", "lib", "exec", "main"}
VERSION = re.compile(r"v?(\d+(?:\.\d+)+)", re.ASCII)
GUESSES, LOOKS, PORTS = 3, 6, 2
QUERY, REGISTRY, HEALTH = 20, 60, 20  # seconds: each question, all of them, and the checks. The page waits 120
FAILED = (CommandError, StillRunning, image.ImageError, AttributeError, KeyError, TypeError, ValueError)
REASONS = {"toomanyrequests": "The registry says that it was asked too many times. Try again later.",
           "unauthorized": "The registry does not let this image be seen: it does not exist or it is private.",
           "denied": "The registry does not let this image be seen: it does not exist or it is private.",
           "unknown": "The registry does not have that image or version.",
           "not found": "The registry does not have that image or version."}


class Registry:
    """Asks about images, giving up in time for the page to get an answer."""

    def __init__(self):
        self.deadline = time.monotonic() + REGISTRY

    def wait(self):
        if (left := self.deadline - time.monotonic()) < 1:
            raise image.ImageError("The registry is taking too long. Try again later.")
        return min(QUERY, left)

    def tags(self, name):
        return image.tags(name, self.wait())

    def look(self, name, tag):
        digest = image.resolve(name, tag, self.wait())
        return digest, image.pinned(name, digest, self.wait() / 2)  # it asks twice


def reason(error):
    """Why it failed, in our words: those of the registry could hold a secret."""
    if isinstance(error, image.ImageError):
        return str(error)
    said = str(error).lower()
    return next((text for word, text in REASONS.items() if word in said), "The registry did not answer as expected.")


def identify(host, vmid, name=None, tag=None):
    """What a container seems to be, ready to be listed. What is given is taken as said by a person."""
    conf = host.conf(vmid)
    if conf is None or not listing.tagged(conf) or not host.allowed(vmid):
        raise NotListed(f"Container {vmid} cannot be managed by OCI Console on this host.")
    registry = Registry()  # its time starts here, because the questions to Proxmox also count
    running = host.running(vmid)
    found = {"vmid": int(vmid), "name": conf.get("hostname") or str(vmid), "running": running, "images": [], "image": name,
             "tags": [], "tag": tag, "suggested": False, "digest": None, "differences": [], "problem": None,
             "health": {"type": "running"}, **storages(host, conf)}
    try:
        if not name:
            # compare also uses the registry helpers in this module.
            from . import cached_image
            if cached := cached_image.identify(host, vmid, conf, running, registry):
                name, tag, digest, defaults, files = cached
                found.update(image=name, images=[name], tags=[tag], tag=tag, digest=digest, suggested=True,
                             suggestion_source="archive", comparison={"files": files, "changed": 0, "extra": 0,
                                                                       "names": [], "extra_names": []},
                             differences=differences(conf, defaults),
                             health=in_time(health, listing.address(conf) if running else None, defaults["ports"]))
                return found
        if name:
            found["tags"] = registry.tags(name)
        else:
            published = likely(host, conf, registry)
            found["images"] = list(published)
            found["image"], found["tags"] = next(iter(published.items()), (None, []))
        seen = None
        if tag:
            seen = tag, *registry.look(found["image"], tag)
        elif found["image"]:
            seen = version(conf, found["image"], found["tags"], registry)
        if seen:
            found["tag"], found["digest"], defaults = seen
            found.update(suggested=not tag, differences=differences(conf, defaults),
                         health=in_time(health, listing.address(conf) if running else None, defaults["ports"]))
    except FAILED as error:
        found["problem"] = reason(error)
    return found


def words(conf):
    """What the container calls itself: its name, its command and its data folders, in that order."""
    texts = [conf.get("hostname") or "", conf.get("entrypoint") or "", *listing.data_paths(conf)]
    parts = [part.rstrip("0123456789") for text in texts for part in re.split(r"[^a-z0-9]+", text.lower())]
    return list(dict.fromkeys(p for p in parts if len(p) > 2 and p not in COMMON))


def listed(host):
    """Images of the apps that are already managed."""
    names = []
    for file in sorted((host.etc / "apps").glob("*.json")):
        with contextlib.suppress(ValueError, KeyError, OSError):
            names.append(json.loads(file.read_text())["image"])
    return [name for name in names if name]


def likely(host, conf, registry):
    """Images that could be this container's, the best first, each with its published versions."""
    said, mine = words(conf), listed(host)
    names = [name for word in said for name in mine if word in re.split(r"[^a-z0-9]+", name.split("/", 1)[1])]
    names += [known if known.startswith("ghcr.io/") else f"docker.io/{known}" for word in said if (known := KNOWN.get(word))]
    names = list(dict.fromkeys(names))
    found, errors = {}, []
    for name in names[:GUESSES]:
        try:
            found[name] = registry.tags(name)
        except FAILED as error:
            errors.append(error)
    if errors and not found:
        raise errors[0]
    return found


def version(conf, name, tags, registry):
    """The published version that the container's own variables name, with its digest and defaults, or None.

    It is a good sign and not a proof: they stay as they were if somebody changed the files by hand. A person confirms it."""
    mine = conf.env()
    said = {key: found[1] for key, value in mine.items() if (found := VERSION.fullmatch(value))}
    # Any tag that mentions the number counts against the others, such as 1.4.0-slim or beta-1.4.0.
    named = sorted((tag for tag in tags if mentions(tag, said.values())), key=lambda tag: (not VERSION.match(tag), len(tag), tag))
    fits = {}
    for tag in named[:LOOKS]:
        digest, defaults = registry.look(name, tag)
        if digest not in fits and not differences(conf, defaults) and all(mine[k] == v for k, v in defaults["env"].items()):
            fits[digest] = tag, digest, defaults  # the shortest name of each image
    if len(fits) != 1 or len(named) > LOOKS:
        return None
    tag, digest, defaults = next(iter(fits.values()))
    number = VERSION.match(tag)
    telling = [key for key, value in said.items() if number and value == number[1] and key in defaults["env"]]
    return (tag, digest, defaults) if telling and follows(name, tags, tag, telling, registry) else None


def mentions(tag, numbers):
    return any(re.search(rf"(?<![\d.]){re.escape(number)}(?![\d]|\.\d)", tag, re.ASCII) for number in numbers)


def follows(name, tags, tag, keys, registry):
    """Whether a variable says the version of the image: the next version and the newest one must say their own."""
    mine = numbers(tag)
    others = sorted((numbers(t), t) for t in tags if VERSION.fullmatch(t) and len(numbers(t)) == len(mine) and numbers(t) != mine)
    if not others:
        return False
    after = [t for number, t in others if number > mine]
    chosen = {after[0], after[-1]} if after else {others[-1][1]}
    said = [(other, registry.look(name, other)[1]["env"]) for other in sorted(chosen)]
    return any(all(env.get(key, "").removeprefix("v") == other.removeprefix("v") for other, env in said) for key in keys)


def numbers(tag):
    return tuple(int(part) for part in VERSION.match(tag)[1].split("."))


def differences(conf, defaults):
    """What the image brings and the container does not have. Only names: values can be secrets."""
    found = []
    if not same_command(conf.get("entrypoint"), defaults["entrypoint"]):
        found.append("The start command is another one.")
    if missing := sorted(set(defaults["env"]) - set(conf.env())):
        found.append(f"Variables of the image that the container does not have: {', '.join(missing)}.")
    return found


def in_time(ask, *details):
    """A container could answer forever, a little at a time."""
    found = [{"type": "running"}]
    asking = threading.Thread(target=lambda: found.append(ask(*details)), daemon=True)
    asking.start()
    asking.join(HEALTH)
    return found[-1]


def health(address, ports):
    """The first check that passes right now, or only that the container is running."""
    numbers = [int(port.split("/")[0]) for port in ports if re.fullmatch(r"\d{1,5}(/tcp)?", port)] if address else []
    opened = [port for n in numbers[:PORTS] if answers(port := {"type": "tcp", "host": address, "port": n}) is None]
    pages = [{"type": "http", "url": f"http://{address}{'' if p['port'] == 80 else ':' + str(p['port'])}/"} for p in opened]
    return next((page for page in pages if answers(page) is None), next(iter(opened), {"type": "running"}))


def storages(host, conf):
    """Backups go where those of the other apps go; the image is unpacked beside the container."""
    used = []
    for file in sorted((host.etc / "apps").glob("*.json")):
        with contextlib.suppress(ValueError, KeyError, OSError):
            used.append(json.loads(file.read_text())["backup_storage"])
    active = [s for s in host.api("/nodes/localhost/storage") if s.get("active")]
    backups = [s for s in active if "backup" in (s.get("content") or "").split(",")]
    backups.sort(key=lambda s: (-used.count(s["storage"]), s["type"] != "pbs", s["storage"]))
    beside = (conf.get("rootfs") or "").split(":")[0]
    apps = [s["storage"] for s in active if "rootdir" in (s.get("content") or "").split(",")]
    return {"backup_storage": backups[0]["storage"] if backups else None,
            "stage_storage": beside if beside in apps else next(iter(apps), None)}
