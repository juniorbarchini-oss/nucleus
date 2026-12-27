"""Which containers the console manages: find them, list them and forget them."""
import contextlib
import json
import re
import time
import urllib.parse

from . import image, ops
from .host import ASK, NotListed, identity
from .run import CommandError, run

REPOSITORY = re.compile(r"[a-z0-9][a-z0-9.\-]*(?::\d+)?(?:/[a-z0-9]+(?:[._\-]+[a-z0-9]+)*)+", re.ASCII)
TAG = re.compile(r"\w[\w.\-]{0,127}", re.ASCII)
STORAGE = re.compile(r"[A-Za-z][A-Za-z0-9.\-_]*[A-Za-z0-9]", re.ASCII)
LIMITS = {"timeout", "interval"}
HEALTH = {"http": ({"url"}, {"expect", *LIMITS}), "tcp": ({"host", "port"}, LIMITS), "running": (set(), LIMITS)}
OURS = re.compile(r"oci-console [a-z2-7]{10}")


class Invalid(Exception):
    pass


def tagged(conf):
    return "oci" in re.split(r"[;, ]+", conf.get("tags") or "")


def address(conf):
    """The container's own IPv4 address, or None when it is not fixed."""
    found = re.search(r"(?:^|,)ip=(\d+(?:\.\d+){3})/", conf.get("net0") or "")
    return found and found[1]


def data_paths(conf):
    return [mount["path"] for mount in conf.mounts().values()]


def candidates(host):
    """Containers tagged as OCI that nobody listed yet."""
    found = []
    for file in sorted((host.pve / "lxc").glob("*.conf"), key=lambda f: f.stem.zfill(9)):
        conf = host.conf(file.stem)
        if conf is None or not tagged(conf) or OURS.search(conf.description):
            continue
        with contextlib.suppress(NotListed, ValueError):
            host.app(file.stem)
            continue
        found.append({"vmid": int(file.stem), "name": conf.get("hostname") or file.stem, "ip": address(conf),
                      "data_paths": data_paths(conf), "allowed": host.allowed(file.stem)})
    return found


def check_health(health, own):
    """Refuse a check that is malformed or that asks a machine other than the container."""
    if not isinstance(health, dict) or health.get("type") not in HEALTH:
        raise Invalid("The health check must be http, tcp or running.")
    required, optional = HEALTH[health["type"]]
    given = set(health) - {"type"}
    if not required <= given or given - required - optional:
        raise Invalid("The health check has missing or unknown fields.")
    if type(health.get("timeout", 1)) is not int or not 1 <= health.get("timeout", 1) <= 900:
        raise Invalid("The health check's timeout must be between 1 and 900 seconds.")
    if type(health.get("interval", 1)) not in (int, float) or not 0 < health.get("interval", 1) <= 60:
        raise Invalid("The health check's interval must be at most 60 seconds.")
    target = None
    try:
        if health["type"] == "http":
            url = urllib.parse.urlsplit(health["url"])
            if url.scheme not in ("http", "https") or url.username or re.search(r"\s", health["url"]):
                raise ValueError
            target, _ = url.hostname, url.port
            re.compile(health.get("expect") or "")
        elif health["type"] == "tcp":
            target = health["host"]
            if type(health["port"]) is not int or not 1 <= health["port"] <= 65535:
                raise ValueError
    except (ValueError, TypeError, AttributeError, re.error):
        raise Invalid("The health check has a value that is not valid.") from None
    if health["type"] != "running" and (own is None or target != own):
        raise Invalid(f"The health check must ask the container's own address ({own or 'it has no fixed one'}).")


def matching(wanted, rules):
    """Exactly these fields, each one a text of the expected shape."""
    if set(wanted) != set(rules):
        raise Invalid("Some details are missing or unknown.")
    for name, rule in rules.items():
        if rule and not (isinstance(wanted[name], str) and rule.fullmatch(wanted[name])):
            raise Invalid(f"The value of '{name}' is not valid.")


def enroll(host, vmid, wanted):
    """Start managing an existing container. The container itself is not touched."""
    conf = host.conf(vmid)
    if conf is None or not tagged(conf) or not host.allowed(vmid):
        raise NotListed(f"Container {vmid} cannot be managed by OCI Console on this host.")
    plain = "image" in wanted and wanted["image"] is None  # its image is in no registry: managed, never updated
    matching(wanted, {"image": None, "backup_storage": STORAGE, "health": None} if plain else
             {"image": REPOSITORY, "tag": TAG, "digest": image.DIGEST, "backup_storage": STORAGE,
              "stage_storage": STORAGE, "health": None})
    check_health(wanted["health"], address(conf))
    defaults = None if plain else image.pinned(wanted["image"], wanted["digest"])
    app = {"vmid": int(vmid), "name": conf.get("hostname") or str(vmid), "data_paths": data_paths(conf),
           "uid": identity(conf), **{key: wanted[key] for key in wanted if key not in ("tag", "digest")}}
    with ops.lock(host.state):
        must_be_idle(host, vmid)
        grant(host, vmid)  # first: if it fails, nothing changed
        if not plain:
            if was(host, vmid) != wanted["image"]:
                image.forget_backups(host.state, int(vmid))
            image.record(host.state, int(vmid), wanted["tag"], wanted["digest"], defaults, name=wanted["image"])
        write(host, app)
    return {**app, "tag": wanted.get("tag"), "digest": wanted.get("digest")}


def was(host, vmid):
    """The image this app had when it last had one, or None when that is not known."""
    if name := (image.installed(host.state, int(vmid)) or {}).get("image"):
        return name
    with contextlib.suppress(NotListed, ValueError):  # recorded before records had the name
        return host.app(vmid)["image"]


def with_image(app):
    """The app, if what is asked of it can be done: some changes need to know its image."""
    if not app["image"]:
        raise Invalid(f"{app['name']} was added without an image, so it can only be watched, switched and opened.")
    return app


def unlist(host, vmid):
    """Stop managing a container. It keeps running as it is."""
    app = host.app(vmid)
    with ops.lock(host.state):
        must_be_idle(host, vmid)
        revoke(host, vmid)
        (host.etc / "apps" / f"{app['vmid']}.json").unlink()


def terminal(host, vmid):
    """Make the container's console a shell. Images come with one that only shows what the app writes."""
    app = host.app(vmid)
    must_be_idle(host, vmid)
    if not host.running(app["vmid"]):
        raise ops.Busy("The container is off. Start it to open its terminal.")
    try:
        run(["pct", "exec", app["vmid"], "--", "/bin/sh", "-c", ":"], ASK)
    except CommandError as error:
        if error.code != 127:
            raise
        raise Invalid("This image has no shell, so there is no terminal to open.") from None
    if host.conf(vmid).get("cmode") == "shell":
        return
    with ops.lock(host.state):
        host.app(vmid)  # it may have been unlisted meanwhile
        must_be_idle(host, vmid)
        run(["oci-console-set-options"], ASK, stdin=json.dumps(
            {"vmid": app["vmid"], "digest": host.conf(vmid).digest, "terminal": True}))
        leave_console(app["vmid"])


def leave_console(vmid):
    """Proxmox keeps a console open after its page is gone and would go back to it, not to the shell."""
    with contextlib.suppress(CommandError):  # none is left
        for _ in range(30):
            run(["pkill", "-f", f"^/usr/bin/dtach -A /var/run/dtach/vzctlconsole{int(vmid)} "], ASK)
            time.sleep(0.1)


def write(host, app):
    ops.write_json(ops.private_folder(host.etc / "apps") / f"{app['vmid']}.json", app)


def grant(host, vmid):
    """Let the console's token switch this container and open its console, and no other."""
    _permission(host, vmid, "modify")


def revoke(host, vmid):
    _permission(host, vmid, "delete")


def _permission(host, vmid, verb):
    try:
        token = (host.etc / "token").read_text().strip()  # only its name
    except FileNotFoundError:
        return
    run(["pveum", "acl", verb, f"/vms/{int(vmid)}", "--roles", "OCIConsoleApp",
         "--users", token.split("!")[0], "--tokens", token], ASK)


def must_be_idle(host, vmid):
    """Refuse while the app has an operation that did not end well."""
    if any(op.vmid == int(vmid) for op in ops.unfinished(host.state)):
        raise ops.Busy("This app has an operation that did not finish.")
