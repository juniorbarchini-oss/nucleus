"""Durable record of each operation: a journal for decisions, events for people."""
import base64
import contextlib
import datetime
import fcntl
import json
import os
import re
import secrets
from pathlib import Path

ID = re.compile(r"[a-z2-7]{10}")
OUTCOMES = ("updated", "restored", "changed", "created", "removed", "deleted", "untouched", "rolled-back", "needs-attention")


class Busy(Exception):
    pass


class NotFound(Exception):
    pass


def private_folder(path):
    path = Path(path)
    path.mkdir(parents=True, exist_ok=True)
    path.chmod(0o700)
    return path


def write_json(path, value):
    """Replace path so that a crash leaves either the old file or the new one."""
    temporary = path.with_name(path.name + ".tmp")
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(descriptor, "w") as file:
        json.dump(value, file, indent=1)
        file.flush()
        os.fsync(file.fileno())
    os.replace(temporary, path)
    folder = os.open(path.parent, os.O_RDONLY)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)


@contextlib.contextmanager
def lock(root, name="lock"):
    """One holder at a time on the whole host."""
    descriptor = os.open(private_folder(root) / name, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        try:
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Busy("Another operation is running on this host.") from None
        yield
    finally:
        os.close(descriptor)


class Operation:
    def __init__(self, folder, record):
        self.folder = folder
        self.id, self.vmid, self.kind = record["id"], record["vmid"], record["kind"]
        self.created = record["created"]
        self.step_name, self.data = record["step"], record["data"]
        self.outcome, self.detail = record["outcome"], record["detail"]
        self._next = 1 + max((e["n"] for e in self.events()), default=0)

    @classmethod
    def create(cls, root, vmid, kind, data, new=None):
        """Start an operation. The same ID with the same request gives back the one that exists."""
        if new:
            with contextlib.suppress(NotFound):
                op = cls.load(root, new)
                if (op.vmid, op.kind) != (vmid, kind) or any(op.data.get(k) != v for k, v in data.items() if k != "app"):
                    raise Busy("That operation ID was already used for something else.")
                return op
        new = new or base64.b32encode(secrets.token_bytes(7)).decode().lower()[:10]
        if not ID.fullmatch(new):
            raise NotFound("That is not an operation ID.")
        folder = private_folder(private_folder(private_folder(root) / "ops") / new)
        op = cls(folder, {"id": new, "vmid": vmid, "kind": kind, "created": _now(), "step": "",
                          "data": dict(data), "outcome": None, "detail": ""})
        op._save()
        return op

    @classmethod
    def load(cls, root, op_id):
        folder = Path(root) / "ops" / op_id
        if not ID.fullmatch(op_id) or not (folder / "journal.json").is_file():
            raise NotFound("No such operation.")
        return cls(folder, json.loads((folder / "journal.json").read_text()))

    def _save(self):
        write_json(self.folder / "journal.json", {
            "id": self.id, "vmid": self.vmid, "kind": self.kind, "created": self.created,
            "step": self.step_name, "data": self.data, "outcome": self.outcome, "detail": self.detail})

    def _event(self, kind, text):
        path = self.folder / "events.jsonl"
        descriptor = os.open(path, os.O_RDWR | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(descriptor, "r+b") as file:
            size = file.seek(0, os.SEEK_END)
            if size:
                file.seek(size - 1)
                if file.read(1) != b"\n":
                    file.write(b"\n")
            event = {"n": self._next, "t": _now(), "step": self.step_name, "kind": kind, "text": text}
            file.write(json.dumps(event).encode() + b"\n")
        self._next += 1

    def step(self, name, detail=""):
        self.step_name = name
        self._save()
        self._event("step", detail)

    def line(self, text):
        self._event("line", text)

    def update(self, **data):
        self.data.update(data)
        self._save()

    def finish(self, outcome, detail):
        if outcome not in OUTCOMES:
            raise ValueError(outcome)
        (self.folder / "input.json").unlink(missing_ok=True)
        self.outcome, self.detail = outcome, detail
        self._save()
        self._event("end", f"{outcome}: {detail}" if detail else outcome)

    def keep_input(self, value):
        """Secret values the operation needs. Only root can read them, and only until it ends."""
        if (kept := self.input()) and kept != value:
            raise Busy("That operation ID was already used for something else.")
        write_json(self.folder / "input.json", value)

    def input(self):
        try:
            return json.loads((self.folder / "input.json").read_text())
        except FileNotFoundError:
            return {}

    def events(self, start=1):
        try:
            raw = (self.folder / "events.jsonl").read_bytes()
        except FileNotFoundError:
            return []
        out = []
        for position, line in enumerate(raw.split(b"\n")[:-1], 1):
            try:
                event = json.loads(line)
            except ValueError:
                event = {"n": position, "t": "", "step": "", "kind": "line", "text": "[unreadable event]"}
            if event["n"] >= start:
                out.append(event)
        return out


def _now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec="milliseconds")


def every(root):
    folder = Path(root) / "ops"
    names = sorted(p.name for p in folder.iterdir()) if folder.is_dir() else []
    found = []
    for name in names:
        with contextlib.suppress(NotFound):
            found.append(Operation.load(root, name))
    return sorted(found, key=lambda op: op.created)


def unfinished(root):
    return [op for op in every(root) if op.outcome is None
            or op.outcome == "needs-attention" and not op.data.get("resolved")]
