"""Commands of the host program. Every answer is JSON, one value per line."""
import datetime
import json
import os
import re
import signal
import sys
import time

from . import VERSION, access, compare, debian, engine, identify, image, inside, listing, ops, runner, storage, upgrade
from .check import _size as size_of
from .check import preflight
from .host import ASK, Host, NotListed
from .run import CommandError, StillRunning, run

PROGRAM = "/usr/local/sbin/oci-console"
VOLID = r"[A-Za-z][\w.\-]*:backup/[\w./:\-]+"
IMAGE = listing.REPOSITORY.pattern
VMID, TAG, OPERATION, NUMBER = r"[1-9]\d{2,8}", r"\w[\w.\-]{0,127}", ops.ID.pattern, r"\d{1,9}"
UID = r"[\w\-]{1,64}"
DIGEST = image.DIGEST.pattern
LIMIT = 64 << 10
LAB = [("--fail-at", "|".join(engine.Work.steps)), ("--kill-at", "|".join(engine.Work.steps))]

# verb: (required arguments, optional arguments, allowed over SSH)
VERBS = {
    "apps": ([], [], True),
    "check": ([VMID], [TAG], True),
    "update": ([VMID, TAG, DIGEST], [OPERATION], True),
    "backups": ([VMID], [], True),
    "rollback": ([VMID, VOLID, OPERATION], [], True),
    "variables": ([VMID], [], True),
    "set-variables": ([VMID, OPERATION], [], True),
    "create": ([VMID, OPERATION], [], True),
    "delete": ([VMID, OPERATION], [], True),
    "tags": ([IMAGE], [], True),
    "inspect": ([IMAGE, TAG], [], True),
    "disks": ([], [], True),
    "storage": ([], [], True),
    "latest": ([], [], True),
    "status": ([OPERATION], [], True),
    "operations": ([], [], True),
    "events": ([OPERATION], [NUMBER], True),
    "follow": ([OPERATION], [NUMBER], True),
    "candidates": ([], [], True),
    "identify": ([VMID], [IMAGE, TAG], True),
    "compare": ([VMID, IMAGE, DIGEST], [], True),
    "find": ([VMID, IMAGE], [], True),
    "enroll": ([VMID], [], True),
    "unlist": ([VMID], [], True),
    "terminal": ([VMID], [], True),
    "exec": ([VMID], [], True),
    "systems": ([], [], True),
    "system-look": ([VMID, UID], ["fresh"], True),
    "system-update": ([VMID, UID, OPERATION], [], True),
    "system-status": ([VMID, UID, OPERATION, NUMBER], [], True),
    "system-restart": ([VMID, UID], [], True),
    "version": ([], [], True),
    "upgrade": ([upgrade.PATTERN], [], True),
    "leave": ([], [], True),
    "adopt": ([VMID, TAG, DIGEST], [], False),
    "resolve": ([OPERATION], [], False),
    "finish": ([OPERATION], [], False),
    "recover": ([], [OPERATION], False),
    "token": ([], [], False),
    "run": ([OPERATION], [], False),
}


class Usage(Exception):
    pass


def say(value):
    print(json.dumps(value), flush=True)


def understand(args, remote):
    """Return the verb, its arguments and the laboratory options, or refuse."""
    args, lab = list(args), {}
    if not remote and os.environ.get("OCI_CONSOLE_LAB") == "1":
        for name, values in LAB:
            if name in args[:-1]:
                at = args.index(name)
                if not re.fullmatch(values, args[at + 1]):
                    raise Usage
                lab[name] = args[at + 1]
                del args[at:at + 2]
    if not args or args[0] not in VERBS:
        raise Usage
    required, optional, over_ssh = VERBS[args[0]]
    values, patterns = args[1:], required + optional
    if remote and not over_ssh or not len(required) <= len(values) <= len(patterns):
        raise Usage
    if not all(re.fullmatch(p, v, re.ASCII) for p, v in zip(patterns, values)):
        raise Usage
    return args[0], values, lab


def apps(host):
    found = []
    pending = {op.vmid: op for op in ops.unfinished(host.state)}
    listed = sorted((host.etc / "apps").glob("*.json"))
    try:
        running = host.all_running() if listed else {}
    except CommandError:
        running = {}  # not known
    for file in listed:
        try:
            app = host.app(file.stem)
        except (NotListed, ValueError):
            continue
        known, op = app["image"] and image.installed(host.state, app["vmid"]) or {}, pending.get(app["vmid"])
        found.append({"vmid": app["vmid"], "uid": app.get("uid"), "name": app["name"], "image": app["image"], "running": running.get(app["vmid"]),
                      "tag": known.get("tag"), "digest": known.get("digest"),
                      "health": app["health"], "ephemeral": app.get("ephemeral", []),
                      "backup_storage": app["backup_storage"],
                      "operation": op and {"id": op.id, "kind": op.kind, "outcome": op.outcome, "step": op.step_name}})
    say({"apps": found, "only": host.only()})


def check(host, vmid, tag=None):
    app = listing.with_image(host.app(vmid))
    known = image.installed(host.state, app["vmid"]) or {}
    tag = tag or known.get("tag") or "latest"
    digest = image.resolve(app["image"], tag)
    problems = preflight(host, app, image.look(app["image"], digest))
    say({"vmid": app["vmid"], "tag": tag, "digest": digest, "update": digest != known.get("digest"),
         "problems": [p._asdict() for p in problems]})


def update(host, vmid, tag, digest, op_id=None, lab=None):
    host.app(vmid)
    launch(host, lambda: runner.reserve(host, vmid, tag, digest, op_id), op_id, lab,
           lambda op: (op.kind, op.vmid, op.data.get("digest")) == ("update", int(vmid), digest))


def launch(host, reserve, op_id=None, lab=None, same=lambda op: False):
    """Reserve an operation and start it in its own unit. Asking twice for the same one starts it once."""
    lab = lab or {}
    with ops.lock(host.state, "reserve"):
        for op in ops.every(host.state):
            if op.outcome is None:
                if op.id != op_id and same(op):
                    return say({"operation": op.id})
                if op.id == op_id:  # the same request again; reserve() refuses it if it is another one
                    if op.step_name or runner.alive(op):
                        return say({"operation": reserve().id})
                    continue  # it was cut before it started
                raise ops.Busy("Another operation is running on this host.")
        op = reserve()
        if op.outcome:
            return say({"operation": op.id})
        options = [part for pair in lab.items() for part in pair]
        try:
            run(["systemd-run", f"--unit={runner.unit(op.id)}", "--collect", "--quiet",
                 f"--description=OCI Console: {op.kind} {op.data['name']}",
                 f"--property=ExecStopPost={PROGRAM} recover {op.id}", "--property=TimeoutStopSec=10min",
                 *(["--setenv=OCI_CONSOLE_LAB=1"] if lab else []), PROGRAM, "run", op.id, *options], ASK)
        except CommandError as error:
            if not started(host, op, error):
                raise
    say({"operation": op.id})


def rollback(host, vmid, volid, op_id):
    launch(host, lambda: runner.reserve_rollback(host, vmid, volid, op_id), op_id)


def set_variables(host, vmid, op_id):
    wanted = details()
    launch(host, lambda: runner.reserve_variables(host, vmid, wanted, op_id), op_id)


def create(host, vmid, op_id):
    wanted = details()
    launch(host, lambda: runner.reserve_create(host, vmid, wanted, op_id), op_id)


def delete(host, vmid, op_id):
    wanted = details()
    launch(host, lambda: runner.reserve_delete(host, vmid, wanted, op_id), op_id)


def backups(host, vmid):
    app = host.app(vmid)
    if not app["image"]:
        return say({"backups": []})
    there = stored(app)
    say({"backups": sorted(({"volid": b["volid"], "time": taken(b["volid"]), "tag": b["tag"], "digest": b["digest"]}
                            for b in image.backups(host.state, app["vmid"]) if b["volid"] in there),
                           key=lambda b: b["time"] or "", reverse=True)})


def stored(app):
    listed = run(["pvesm", "list", app["backup_storage"], "--vmid", app["vmid"]], ASK).splitlines()[1:]
    return [line.split()[0] for line in listed if line.strip()]


def taken(volid):
    """When a backup was made. Backup Server names it in UTC, vzdump in the host's own time."""
    if found := re.search(r"/(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$", volid):
        return found[1]
    if found := re.search(r"-(\d{4}_\d\d_\d\d-\d\d_\d\d_\d\d)\.", volid):
        local = datetime.datetime.strptime(found[1], "%Y_%m_%d-%H_%M_%S")
        return local.astimezone(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    return None


def latest(host):
    """The newest backup of each listed app, whoever made it."""
    found = {}
    for file in sorted((host.etc / "apps").glob("*.json")):
        try:
            app = host.app(file.stem)
            times = [time for volid in stored(app) if (time := taken(volid))]
        except (NotListed, ValueError, CommandError, StillRunning):
            continue
        if times:
            found[app["vmid"]] = max(times)
    say({"latest": found})


def variables(host, vmid):
    app = listing.with_image(host.app(vmid))
    conf, known = host.conf(app["vmid"]), image.installed(host.state, app["vmid"]) or {}
    if conf is None:
        raise NotListed(f"Container {vmid} does not exist on this host.")
    say({"revision": conf.digest, "env": conf.env(), "image": sorted(known.get("defaults", {}).get("env", {}))})


def tags(_host, name):
    say({"image": name, "tags": image.tags(name)})


def inspect(_host, name, tag):
    digest = image.resolve(name, tag)
    say({"image": name, "tag": tag, "digest": digest, **image.pinned(name, digest)})


def size(text):
    number, unit = re.fullmatch(r"([\d.]+)([KMGTP]?)B?", text).groups()
    return int(float(number) * 1024 ** " KMGTP".index(unit or " "))


def disks(host):
    """Space of each disk of the listed apps. An app that is off or being changed is not measured."""
    found = {}
    busy = {op.vmid for op in ops.every(host.state) if op.outcome is None}
    for file in sorted((host.etc / "apps").glob("*.json")):
        try:
            vmid = host.app(file.stem)["vmid"]
        except (NotListed, ValueError):
            continue
        if (conf := host.conf(vmid)) is None:
            continue
        used = {}
        if vmid not in busy:
            try:
                if host.running(vmid):
                    for line in run(["pct", "df", vmid], ASK).splitlines()[1:]:
                        key, _, total, taken, *_ = line.split()
                        used[key] = size(taken), size(total)
            except (CommandError, ValueError, AttributeError):
                used = {}
        rows = [("rootfs", "/", conf.get("rootfs") or "", True),
                *((key, m["path"], conf.get(key), m["backup"]) for key, m in conf.mounts().items())]
        found[vmid] = [{"key": key, "path": path, "volume": value.split(",")[0], "used": used.get(key, (None,))[0],
                        "total": used[key][1] if key in used else size_of(value), "backup": backup}
                       for key, path, value, backup in rows]
    say({"disks": found})


def storages(host):
    say(storage.measure(host))


def shown(op):
    return {"id": op.id, "kind": op.kind, "vmid": op.vmid, "name": op.data.get("name"), "tag": op.data.get("tag"),
         "created": op.created, "step": op.step_name, "outcome": op.outcome, "detail": op.detail,
         "resolved": bool(op.data.get("resolved"))}


def status(host, op_id):
    say(shown(ops.Operation.load(host.state, op_id)))


def operations(host):
    say({"operations": [shown(op) for op in ops.every(host.state)[:-201:-1]]})


def events(host, op_id, start=1):
    say({"events": list(ops.Operation.load(host.state, op_id).events(int(start)))})


def started(host, op, error):
    """systemd may accept a unit and still answer late. Holding the lock proves nobody is working."""
    try:
        with ops.lock(host.state):
            now = ops.Operation.load(host.state, op.id)
            if now.outcome is None and not runner.alive(op):
                now.finish("untouched", str(error))
                return False
    except ops.Busy:
        pass
    return True


def work(host, op_id, lab):
    op = ops.Operation.load(host.state, op_id)
    if op.outcome:
        raise ops.Busy("This operation already ended.")

    def before(step):
        if step == lab.get("--fail-at"):
            raise RuntimeError(f"planned failure at {step}")
        if step == lab.get("--kill-at"):
            os.kill(os.getpid(), signal.SIGKILL)
    try:
        runner.perform(host, op, before)
    except (ops.Busy, NotListed) as error:
        op.finish("untouched", str(error))
    say({"operation": op.id, "outcome": op.outcome, "detail": op.detail})


def follow(host, op_id, start=1):
    """Print events until the operation ends or nobody is working on it."""
    start = int(start)
    while True:
        gone = runner.state(op_id) in ("inactive", "failed")  # asked first, so the last events are not lost
        op = ops.Operation.load(host.state, op_id)
        for event in op.events(start):
            say(event)
            start = event["n"] + 1
        if op.outcome and not any(event["kind"] == "end" for event in op.events()):
            say({"n": start, "t": "", "step": op.step_name, "kind": "end", "text": f"{op.outcome}: {op.detail}"})
        if op.outcome or gone:
            return
        time.sleep(0.5)


def details():
    """Details of a request, on stdin so that they never appear in a command line."""
    raw = sys.stdin.buffer.read(LIMIT + 1)
    try:
        value = json.loads(raw) if len(raw) <= LIMIT else None
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise listing.Invalid("The details of the request are not valid.")
    return value


def candidates(host):
    say({"candidates": listing.candidates(host)})


def recognise(host, vmid, name=None, tag=None):
    say(identify.identify(host, vmid, name, tag))


def contrast(host, vmid, name, digest):
    say(compare.compare(host, vmid, name, digest))


def find(host, vmid, name):
    say(compare.find(host, vmid, name))


def enroll(host, vmid):
    say(listing.enroll(host, vmid, details()))


def unlist(host, vmid):
    listing.unlist(host, vmid)
    say({"vmid": int(vmid), "listed": False})


def terminal(host, vmid):
    listing.terminal(host, vmid)
    say({"vmid": int(vmid), "shell": True})


def execute(host, vmid):
    say(inside.execute(host, vmid, details()))


def systems(host):
    say({"systems": debian.systems(host)})


def system_look(host, vmid, uid, fresh=None):
    say({"text": debian.look(host, vmid, uid, bool(fresh))})


def system_update(host, vmid, uid, op_id):
    say({"snapshot": debian.update(host, vmid, uid, op_id)})


def system_status(host, vmid, uid, op_id, start):
    say({"text": debian.status(host, vmid, uid, op_id, start)})


def system_restart(host, vmid, uid):
    debian.restart(host, vmid, uid)
    say({"vmid": int(vmid), "restarted": True})


def version(_host):
    say({"version": VERSION})


def renew(_host, wanted):
    say({"version": upgrade.upgrade(wanted)})


def token(host):
    say({"token": access.token(host)})


def leave(host):
    access.leave(host)
    say({"left": True})


def adopt(host, vmid, tag, digest):
    app = listing.with_image(host.app(vmid))
    image.record(host.state, app["vmid"], tag, digest, image.pinned(app["image"], digest),
                 name=app["image"])
    say({"vmid": app["vmid"], "tag": tag, "digest": digest})


def resolve(host, op_id):
    op = ops.Operation.load(host.state, op_id)
    if op.outcome != "needs-attention" or op.data.get("resolved"):
        raise ops.Busy("This operation does not need attention.")
    with ops.lock(host.state):
        left = runner.work(host, op).clean_temporary()
        op.update(resolved=True)
    say({"operation": op.id, "resolved": True, "left": left})


def finish(host, op_id):
    """End a deletion that was cut and could not end by itself. It checks again that it is the same container."""
    with ops.lock(host.state):
        op = ops.Operation.load(host.state, op_id)
        if op.kind != "delete" or not op.data.get("destroying") or op.outcome != "needs-attention" or op.data.get("resolved"):
            raise ops.Busy("This operation is not a deletion to finish.")
        runner.work(host, op).undo("A person asked to finish it.")
    say({"operation": op.id, "outcome": op.outcome, "detail": op.detail})


def main(args=None, host=None):
    args, host = sys.argv[1:] if args is None else args, host or Host()
    try:
        remote = args == ["remote"]
        if remote:
            wanted = os.environ.get("SSH_ORIGINAL_COMMAND", "")
            args = wanted.split(" ")  # data, never a shell line
        verb, values, lab = understand(args, remote)
        if verb == "update":
            update(host, *values, lab=lab)
        elif verb == "run":
            work(host, *values, lab)
        elif verb == "recover":
            say({"recovered": [{"operation": o.id, "outcome": o.outcome} for o in runner.recover(host, *values)]})
        else:
            {"apps": apps, "check": check, "follow": follow, "candidates": candidates, "identify": recognise, "compare": contrast, "find": find,
             "enroll": enroll, "unlist": unlist, "terminal": terminal, "exec": execute, "adopt": adopt, "resolve": resolve, "finish": finish, "backups": backups, "rollback": rollback,
             "variables": variables, "set-variables": set_variables, "create": create, "delete": delete, "tags": tags,
             "inspect": inspect, "disks": disks, "storage": storages, "status": status, "token": token, "latest": latest,
             "operations": operations, "events": events, "systems": systems, "system-look": system_look,
             "system-update": system_update, "system-status": system_status, "system-restart": system_restart, "version": version, "upgrade": renew, "leave": leave}[verb](host, *values)
        return 0
    except Usage:
        say({"error": f"Unknown request. Commands: {', '.join(VERBS)}."})
        return 2
    except (NotListed, listing.Invalid, ops.Busy, ops.NotFound, image.ImageError, compare.NotCompared, upgrade.UpgradeError, CommandError, StillRunning) as error:
        say({"error": str(error)})
        return 1
    except BrokenPipeError:
        return 1
