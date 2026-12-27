"""What an operation did and was about to do. It is written, and is on the disk, before each step begins."""
import datetime
import json
import os
import re
import secrets
from pathlib import Path

from .host import sync

ID = re.compile(r"[a-z2-7]{10}")


def now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")


def write_json(host, path, value):
    write(host, path, json.dumps(value, indent=1).encode())


def write(host, path, data):
    """Only for the folder of an operation. A cut leaves either the old file or the new one."""
    host.point()
    temporary = path.with_name(f".{path.name}.{secrets.token_hex(4)}.tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    with os.fdopen(descriptor, "wb") as file:
        file.write(data)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, path)
    sync(path.parent)
    host.point()


class Operation:
    def __init__(self, host, op_id, data):
        self.host, self.id, self.data = host, op_id, data
        self.folder = Path(host.saves) / op_id
        self.log = str(self.folder / "output.log")

    @classmethod
    def create(cls, host, op_id, kind, name, tag, request):
        """The same ID with the same request gives back the operation that exists."""
        folder = Path(host.saves) / op_id
        with host.reserved():
            if (folder / "journal.json").exists():
                op = cls.load(host, op_id)
                if (op["kind"], op["name"], op["request"]) != (kind, name, request):
                    raise ValueError("That operation ID was already used for something else.")
                return op
            folder.mkdir(exist_ok=True, mode=0o700)
            sync(folder.parent)
            op = cls(host, op_id, {"id": op_id, "kind": kind, "name": name, "tag": tag, "created": now(), "state": "new", "outcome": None, "detail": "",
                                   "request": request, "folders": {}, "aside": [], "temps": {}, "made": [], "making": []})
            op.save()
            return op

    @classmethod
    def load(cls, host, op_id):
        return cls(host, op_id, json.loads((Path(host.saves) / op_id / "journal.json").read_text()))

    def __getitem__(self, key):
        return self.data[key]

    def get(self, key, default=None):
        return self.data.get(key, default)

    def save(self):
        write_json(self.host, self.folder / "journal.json", self.data)

    def put(self, **data):
        self.data.update(data)
        self.save()

    def step(self, state, text, **data):
        self.put(state=state, **data)
        self.event("step", text)

    def line(self, text):
        self.event("line", text)

    def finish(self, outcome, detail):
        self.put(outcome=outcome, detail=detail, ended=now())
        self.event(**self.ending())

    def ending(self):
        return {"kind": "end", "text": f"{self['outcome']}: {self['detail']}", "t": self.get("ended", "")}

    def events(self, start=1):
        try:
            lines = (self.folder / "events.jsonl").read_bytes().split(b"\n")[:-1]
        except FileNotFoundError:
            lines = []
        found = []
        for n, line in enumerate(lines, 1):
            try:
                event = json.loads(line)
            except ValueError:  # cut while it was being written
                event = {"t": "", "step": "", "kind": "line", "text": "[unreadable event]"}
            found.append({**event, "n": n})
        if self["outcome"] and not any(e["kind"] == "end" for e in found):  # cut before it was told
            found.append({"step": self["state"], **self.ending(), "n": len(found) + 1})
        return found[start - 1:]

    def event(self, kind, text, t=None):
        path = self.folder / "events.jsonl"
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(descriptor, "r+b") as file:
            if file.seek(0, os.SEEK_END):
                file.seek(-1, os.SEEK_END)
                if file.read(1) != b"\n":
                    file.write(b"\n")
            file.write(json.dumps({"t": t or now(), "step": self["state"], "kind": kind, "text": text}).encode() + b"\n")

    def public(self):
        """What the console may show."""
        plan = self.get("plan") or {}
        kept = [item["path"] for item in self["aside"] if item.get("keep") and os.path.lexists(item["path"])]
        return {**{k: self[k] for k in ("id", "kind", "name", "tag", "created", "outcome", "detail")}, "step": self["state"], "kept": kept,
                "from": (plan.get("from") or {}).get("tag"), "containers": [s["container"] for s in (*(plan.get("services") or []), *(plan.get("helpers") or []))]}


def every(host):
    """(operations from the oldest, IDs of the ones that cannot be read)."""
    found, broken = [], []
    for folder in sorted(Path(host.saves).iterdir()) if Path(host.saves).is_dir() else []:
        if not ID.fullmatch(folder.name) or not folder.is_dir():
            continue
        try:
            op = Operation.load(host, folder.name)
            op["created"], op["state"], op["outcome"]
            found.append(op)
        except FileNotFoundError:
            pass  # cut before its first word: nothing was done
        except (ValueError, KeyError, TypeError):
            broken.append(folder.name)
    return sorted(found, key=lambda op: op["created"]), broken
