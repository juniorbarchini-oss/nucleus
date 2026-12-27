"""The verbs the console asks for. One JSON answer on stdout; a refusal is {"error": text}."""
import json
import re
import sys

from . import journal, saves
from .engine import Engine
from .host import Busy, Failed, Host
from .review import DIGEST, NAME, TAG, Refused, containers, look, review
from .sizes import sizes
from .unused import remove, unused

MOST = 4 << 20
NEWEST = 200
SWITCH = 330  # Docker waits for the app to end by itself, at most five minutes here
REVISION = CONTAINER = re.compile(r"[0-9a-f]{64}")


def main(args, host=None, out=sys.stdout, stdin=None):
    host = host or Host()
    say = lambda value: print(json.dumps(value), file=out, flush=True)
    verb, *rest = args or [""]
    least, most, act = VERBS.get(verb, (1, 0, None))
    try:
        if not least <= len(rest) <= most:
            raise Refused("The request is not valid.")
        act(host, say, *rest, **({"request": read(stdin or sys.stdin.buffer)} if verb in ("update", "rollback", "remove") else {}))
    except (Refused, Failed, Busy) as error:
        say({"error": str(error).rstrip(".") + "."})
    return 0


def read(stream):
    """The details of a change come on stdin, so they are never in a list of processes."""
    raw = stream.read(MOST + 1)
    try:
        value = json.loads(raw) if len(raw) <= MOST else None
    except ValueError:
        value = None
    if not isinstance(value, dict):
        raise Refused("The request is not valid.")
    return value


def load(host, op_id):
    if not journal.ID.fullmatch(op_id):
        raise Refused("The request is not valid.")
    try:
        return journal.Operation.load(host, op_id)
    except FileNotFoundError:
        raise Refused("There is no such operation.") from None
    except ValueError:
        raise Refused("What that operation did cannot be read.") from None


def chosen(host, name, save):
    found = next((s for s in saves.listed(host, journal.every(host)[0], name) if s["id"] == save), None)
    if not found:
        raise Refused("That version is no longer saved on this host.")
    return found


def begin(host, say, op_id, kind, request, words):
    """Write down what is wanted and give it to systemd. Asking twice for the same is asking once."""
    accept = request.get("accept")
    good = (journal.ID.fullmatch(op_id) and set(request) == {"name", "revision", "accept", *words} and isinstance(accept, dict) and set(accept) == {"outside", "changed"}
            and all(isinstance(paths, list) and all(isinstance(p, str) for p in paths) for paths in accept.values())
            and all(isinstance(request[key], str) and rule.fullmatch(request[key]) for key, rule in {"name": NAME, "revision": REVISION, **words}.items()))
    if not good:
        raise Refused("The request is not valid.")
    name, wanted = request["name"], {k: v for k, v in request.items() if k != "name"}
    if (host.saves / op_id / "journal.json").exists():
        tag = load(host, op_id)["tag"]
    else:
        tag = request["tag"] if kind == "update" else chosen(host, name, request["save"])["tag"]
    try:
        op = journal.Operation.create(host, op_id, kind, name, tag, wanted)
    except ValueError as error:
        raise Refused(str(error)) from None
    if not op["outcome"] and not host.working(op_id):
        try:
            host.start_work(op_id)
        except Failed as error:
            with host.locked() as mine:  # with the lock, nobody can be working
                now = load(host, op_id)
                if mine and not now["outcome"] and now["state"] == "new" and not host.working(op_id):
                    now.finish("untouched", f"The host could not begin: {error}.")
    say({"operation": op_id})


def public(host):
    found, broken = journal.every(host)
    lost = [{"id": i, "kind": "update", "name": None, "tag": None, "created": None, "outcome": "needs-attention", "step": None, "kept": [], "containers": [],
             "detail": f"What this operation did cannot be read. Look at {host.saves / i} on the host."} for i in broken]
    return [op.public() for op in found[:-NEWEST - 1:-1]] + lost


def recover(host, say):
    """Go on with what a cut left halfway. One that cannot begin does not stop the others."""
    failed = []
    for op in journal.every(host)[0]:
        try:
            if not op["outcome"] and not host.working(op.id):
                host.start_work(op.id)
        except Failed:
            failed.append(op.id)
    say({"operations": [op for op in public(host) if not op["outcome"]], "failed": failed})


def power(host, say, which, action):
    """Start or stop a container, unless an operation is changing it."""
    if not CONTAINER.fullmatch(which) or action not in ("start", "stop", "restart"):
        raise Refused("The request is not valid.")
    with host.reserved(shared=True):
        item = next((c for c in containers(host) if c.id == which), None)
        if item is None:
            raise Refused("That container is not there any more.")
        if any(not op["outcome"] and item.name in (op["name"], *op.public()["containers"]) for op in journal.every(host)[0]):
            raise Refused(f"{item.name} has an operation that did not finish.")
        host.tell(["docker", action, which], SWITCH)
    say({"ok": True})


def review_save(host, say, name, save):
    """Going back to a save, after reading it whole: one that is damaged is not offered."""
    answer = look(host, name, chosen=chosen(host, name, save)["manifest"])
    try:
        saves.verify(host.saves / save)
    except saves.Unsafe as error:
        answer["problems"].append({"code": "damaged-save", "message": f"{error} It cannot be used to go back."})
    say(reviewed(answer))


def reviewed(answer):
    return {k: v for k, v in answer.items() if k != "marks"}  # those are for the engine


def follow(host, say, op_id, start="1"):
    """Every event as it comes, until the operation ends or nobody is working on it."""
    start = number(start)
    while True:
        gone = not host.working(op_id)  # asked first, so the last events are not lost
        op = load(host, op_id)
        found = op.events()
        for event in found[start - 1:]:
            say(event)
            start = event["n"] + 1
        if op["outcome"] or gone:
            return
        host.sleep(0.5)


def number(text):
    if not text.isascii() or not text.isdigit() or not 1 <= len(text) <= 9:
        raise Refused("The request is not valid.")
    return max(1, int(text))


def of_app(host, say, name):
    """What can be gone back to, and the folders that wait for a person."""
    ops = journal.every(host)[0]
    found = [{k: v for k, v in s.items() if k != "manifest"} for s in saves.listed(host, ops, name)]
    kept = [{"operation": op.id, "path": path} for op in ops if name in op.public()["containers"] for path in op.public()["kept"]]
    say({"saves": found, "kept": kept})


VERBS = {
    "review": (3, 3, lambda host, say, name, tag, digest: say(reviewed(review(host, name, tag, digest)))),
    "review-save": (2, 2, review_save),
    "update": (1, 1, lambda host, say, op, request: begin(host, say, op, "update", request, {"tag": TAG, "digest": DIGEST})),
    "rollback": (1, 1, lambda host, say, op, request: begin(host, say, op, "rollback", request, {"save": journal.ID})),
    "work": (1, 1, lambda host, say, op: Engine(host, load(host, op)).work()),
    "recover": (0, 0, recover),
    "status": (1, 1, lambda host, say, op: say(load(host, op).public())),
    "events": (1, 2, lambda host, say, op, start="1": say({"events": load(host, op).events(number(start))})),
    "follow": (1, 2, follow),
    "operations": (0, 0, lambda host, say: say({"operations": public(host)})),
    "saves": (1, 1, of_app),
    "power": (2, 2, power),
    "sizes": (0, 0, lambda host, say: say(sizes(host))),
    "unused": (0, 0, lambda host, say: say(unused(host))),
    "remove": (0, 0, lambda host, say, request: say(remove(host, request))),
}
