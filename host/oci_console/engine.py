"""Change one app in place, and return it to how it was when anything fails.

The original container is never destroyed. Everything before "snapshot" can be undone by
starting the app again; from there until "commit", by returning to the snapshot; after
"commit" the new version stays and only the cleanup is retried.
"""
import json
import math
import os
import re
import time

from . import image as images
from .check import _size as size_of
from .check import healthy, preflight
from .conf import merge, parse, split_volume
from .host import ASK, identity
from .run import CommandError, StillRunning, run

SHORT, COPY, BACKUP = 120, 1800, 4 * 3600
# The lock Proxmox leaves behind if it dies in the middle of one of our steps.
LOCKS = {"backup": "backup", "snapshot": "snapshot", "sync": "mounted", "cleanup": "snapshot-delete"}
VOLATILE = ("lock", "parent", "onboot", "snaptime", "snapstate")


class Refused(Exception):
    """A reason to stop that is already written for people."""


class Unsafe(Exception):
    """The container is in a state this program must not touch."""


def exclusion(path):
    """rsync reads a backslash as an escape only when the pattern has a wildcard."""
    path = "/" + path.strip("/")
    if re.search(r"[*?\[]", path):
        path = re.sub(r"([\\*?\[])", r"\\\1", path)
    return f"--exclude={path}"


def backup_name(log):
    """What vzdump created, as the storage names it."""
    if found := re.search(r"creating Proxmox Backup Server archive '([^']+)'", log):
        return found[1]
    found = re.search(r"creating vzdump archive '(?:.*/)?([^/']+)'", log)
    return found and found[1]


def _fixed(conf, ignore=()):
    """The part of a configuration that nobody else may change while we work."""
    return sorted(item for item in conf.items if item[0] not in VOLATILE and item[0] not in ignore)


def storable(env):
    for name, value in env.items():
        if not re.fullmatch(r"\w+", name, re.ASCII) or not isinstance(value, str) or re.search(r"[\x00-\x08\x0a-\x1f\x7f]", value):
            raise Refused(f"Proxmox cannot store the variable {name}.")


class Work:
    """An update, its undo and its recovery. Other changes to an app are variations of it."""

    steps = ("check", "image", "stage", "stop", "backup", "snapshot", "sync", "configure", "start",
             "health", "commit", "cleanup")
    outcome = "updated"

    def __init__(self, host, op):
        self.host, self.app, self.op = host, op.data["app"], op
        self.vmid, self.data = op.vmid, op.data
        self.snapname = f"ocic-{op.id}"
        self.mark = f"oci-console {op.id}"
        live, known = host.conf(self.vmid), images.installed(host.state, self.vmid)
        defaults = (known or {}).get("defaults", {}).get("env", {})
        self.secrets = [v for k, v in (live.env() if live else {}).items() if defaults.get(k) != v and len(v) >= 4]
        self.secrets += [v for v in op.input().get("set", {}).values() if isinstance(v, str) and len(v) >= 4]

    @property
    def note(self):
        return f"before {self.data['tag']}"

    # --- tools ---
    def run(self, *args, timeout=SHORT, show=False, stdin=None):
        return run(args, timeout, self.op.line if show else None, self.secrets, stdin)

    def say(self, text):
        for secret in self.secrets:
            text = text.replace(secret, "***")
        self.op.line(text)
        return text

    def conf(self, vmid=None):
        found = self.host.conf(vmid or self.vmid)
        if found is None:
            raise Unsafe(f"Container {vmid or self.vmid} no longer exists.")
        return found

    def running(self):
        return self.host.running(self.vmid)

    def section(self):
        return self.conf().sections.get(self.snapname)

    def permitted(self):
        """Still the app that was reserved."""
        return self.host.app(self.vmid) == self.app

    # --- the way forward ---
    def forward(self, before):
        for name in self.steps:
            self.op.step(name)
            before(name)
            getattr(self, name)()

    def check(self):
        known = images.installed(self.host.state, self.vmid)
        if known and known["digest"] == self.data["digest"]:
            raise Refused("This version is already installed.")
        self.new = images.look(self.app["image"], self.data["digest"])
        self.approve(self.new)
        if self.running():
            good, detail = self.look_at_health()
            if not good:
                raise Refused(f"The app has a problem before the update, so its health check is no use: {detail}")
        self.old, self.live = known["defaults"], self.conf()
        self.remember(known)

    def remember(self, known):
        self.op.update(previous={k: known[k] for k in ("tag", "digest", "defaults")}, previous_backup=known.get("backup"))

    def approve(self, defaults, copies=()):
        problems = preflight(self.host, self.app, defaults, self.op.id, copies)
        for found in problems:
            self.say(found.message)
        if problems:
            raise Refused(problems[0].message if len(problems) == 1 else f"{len(problems)} problems prevent it.")

    @property
    def archive(self):
        return self.host.cache / f"oci-console-{self.op.id}.tar"

    def image(self):
        if images.fetch(self.app["image"], self.data["digest"], self.archive, self.op.line) != self.new:
            raise Refused("The registry described a different image than the one it sent.")
        self.archive.chmod(0o644)  # Proxmox unpacks it as the container's unprivileged user

    def stage(self):
        number = str(self.host.api("/cluster/nextid"))
        self.op.update(stage=number)
        size = max(1, math.ceil(size_of(self.live.get("rootfs")) / (1 << 30)))
        self.run("pct", "create", number, f"local:vztmpl/{self.archive.name}", "--hostname", self.snapname,
                 "--description", self.mark, "--rootfs", f"{self.app['stage_storage']}:{size}",
                 "--unprivileged", "1", "--onboot", "0", timeout=COPY, show=True)
        made = self.conf(number)
        ids = ("lxc.init.uid", "lxc.init.gid", "lxc.init.groups")
        if [made.get(k) for k in ids] != [self.live.get(k) for k in ids]:
            raise Refused("The new image runs as a different user number, so it could not read its data.")
        self.settings, changes = merge(self.live, self.old, self.new)
        storable(self.settings["env"])
        for change in changes:
            self.say(change)

    def unchanged(self, ignore=()):
        now = self.conf()
        if _fixed(now, ignore) != _fixed(self.live, ignore):
            raise Refused("Someone changed the container's configuration during the update.")
        return now

    def stop(self):
        self.unchanged()
        self.op.update(was_running=self.running(), onboot=self.live.get("onboot"), meta=self.live.get("meta"),
                       disks={k: self.live.get(k) for k in ("rootfs", *self.live.mounts())}, stopped=True)
        if self.data["was_running"]:
            self.shut_down()
        self.must_be_stopped()

    def shut_down(self):
        limit = self.app.get("stop_timeout", 60)
        try:
            self.run("pct", "shutdown", self.vmid, "--timeout", limit, timeout=limit + SHORT)
        except CommandError:  # it may have stopped by itself, or be about to
            deadline = time.monotonic() + limit
            while self.running():
                if time.monotonic() > deadline:
                    raise Refused("The app did not stop when asked.") from None
                time.sleep(0.2)

    def must_be_stopped(self):
        if self.running():
            raise Refused("The app did not stay stopped.")

    def backup(self):
        self.unchanged()
        self.run("pct", "set", self.vmid, "--onboot", "0")
        log = []

        def follow(text):
            log.append(text)
            self.op.line(text)
        storage = self.app["backup_storage"]
        run(["vzdump", self.vmid, "--mode", "stop", "--storage", storage, "--remove", "0", "--protected", "1",
             "--notification-mode", "none", "--notes-template", f"{{{{guestname}}}} {self.note}"],
            BACKUP, follow, self.secrets)
        text = "\n".join(log)
        made = backup_name(text)
        if not made:
            raise Refused("The backup did not say where it was saved.")
        self.op.update(backup=f"{storage}:backup/{made}")
        for key in ("rootfs", *self.live.mounts()):
            if f"including mount point {key} " not in text:
                raise Refused(f"The backup does not include disk {key}.")
        stored = parse(self.run("pvesm", "extractconfig", self.data["backup"]))
        if _fixed(stored) != _fixed(self.conf()):
            raise Refused("The backup has a different configuration than the container.")
        self.must_be_stopped()

    def snapshot_ready(self):
        section = self.section()
        return bool(section and not section.get("snapstate"))

    def snapshot(self):
        self.unchanged()
        self.run("pct", "snapshot", self.vmid, self.snapname, "--description", f"Before {self.data['tag']}", show=True)
        if not self.snapshot_ready() or _fixed(self.section()) != _fixed(self.conf()):
            raise Refused("The snapshot is not complete.")
        self.op.update(snapshotted=True)

    def mounted(self, path, volume):
        """path is a mount point, and what it shows is that volume."""
        source = self.run("findmnt", "-n", "-o", "SOURCE", "--mountpoint", path, timeout=ASK).strip()
        wanted = self.run("pvesm", "path", volume, timeout=ASK).strip()
        if source.startswith("/dev/loop"):
            source = self.run("losetup", "-n", "-O", "BACK-FILE", source, timeout=ASK).strip()
        if not source.startswith("/"):  # a ZFS dataset
            return source.split("/")[-1] == volume.split(":")[-1].split("/")[-1]
        return os.path.realpath(source) == os.path.realpath(wanted)

    def sync(self):
        self.unchanged()
        self.must_be_stopped()
        stage = self.data["stage"]
        if self.conf(stage).description != self.mark:
            raise Refused("The temporary container is not ours.")
        self.run("pct", "mount", self.vmid)
        self.run("pct", "mount", stage)
        source, target = (self.host.lxc / str(n) / "rootfs" for n in (stage, self.vmid))
        disks, copied = self.live.mounts(), self.conf(stage).mounts()
        expected = [(source, self.conf(stage).get("rootfs")), (target, self.live.get("rootfs")),
                    *((target / m["path"].lstrip("/"), m["volume"]) for m in disks.values()),
                    *((source / m["path"].lstrip("/"), m["volume"]) for m in copied.values())]
        for path, volume in expected:
            try:
                good = self.mounted(path, volume.split(",")[0])
            except CommandError:
                good = False
            if not good:
                raise Refused("A disk of the app is not mounted where it should be.")
        keep = sorted({m["path"] for m in disks.values()} | set(self.app["data_paths"]))
        self.copy(source, target, keep)
        for mount in copied.values():
            path = mount["path"].strip("/")
            self.copy(source / path, target / path, ["/lost+found"])
        self.run("sync", "-f", target, timeout=COPY)
        self.run("pct", "unmount", self.vmid)
        self.run("pct", "unmount", stage)

    def copy(self, source, target, keep):
        self.run("rsync", "-aHAXx", "--checksum", "--numeric-ids", "--delete", "--info=stats1", *map(exclusion, keep),
                 f"{source}/", f"{target}/", timeout=COPY, show=True)

    def configure(self):
        self.must_be_stopped()
        self.run("oci-console-set-options", stdin=json.dumps(
            {"vmid": self.vmid, "digest": self.unchanged().digest, **self.settings}))
        ours = ("entrypoint", "env", "lxc.environment.runtime")
        self.unchanged(ours)
        now = self.conf()
        if now.env() != self.settings["env"] or (now.get("entrypoint") or "") != self.settings["entrypoint"]:
            raise Refused("Proxmox did not keep the new settings.")

    def start(self):
        self.run("pct", "start", self.vmid, show=True)

    def look_at_health(self):
        limits = self.app["health"]
        good, detail = healthy(self.host, self.app, limits.get("timeout", 120), limits.get("interval", 2))
        return good, self.say(detail)

    def ask_health(self):
        good, detail = self.look_at_health()
        if not good:
            raise Refused(detail)

    def health(self):
        self.ask_health()

    def commit(self):
        if not self.data["was_running"]:
            self.shut_down()
        self.accept(self.new)

    def accept(self, defaults):
        self.op.update(committed=True, defaults=defaults)  # the point of no return
        self.settle()
        self.restore_onboot()

    def settle(self):
        images.record_backup(self.host.state, self.vmid, self.data["backup"], self.data["previous"], self.data["meta"])
        images.record(self.host.state, self.vmid, self.data["tag"], self.data["digest"], self.data["defaults"],
                      self.data["backup"], self.app["image"])

    def cleanup(self):
        left = self.clean(release=self.data.get("previous_backup"))
        self.op.finish(self.outcome, self.good_news() + left)

    def good_news(self):
        return f"{self.app['name']} is now on {self.data['tag']}."

    # --- shared pieces ---
    def restore_onboot(self):
        value = self.data.get("onboot")
        if self.conf().get("onboot") != value:
            self.run("pct", "set", self.vmid, *(("--delete", "onboot") if value is None else ("--onboot", value)))

    def clean(self, release):
        """Remove what this operation created. Returns a sentence naming whatever stayed."""
        left = []
        if self.section() is not None:
            self.attempt(left, f"snapshot {self.snapname}", self.drop_snapshot)
        left += self.clean_temporary()
        if release:
            self.attempt(left, f"protected backup {release}", lambda: self.run(
                "pvesh", "set", f"/nodes/localhost/storage/{release.split(':')[0]}/content/{release}", "--protected", "0"))
        if lock := self.conf().get("lock"):
            raise Unsafe(f"Proxmox left the container locked ({lock}) while cleaning up, so it could not start again.")
        return f" Could not remove: {', '.join(left)}." if left else ""

    def attempt(self, left, name, action):
        try:
            action()
        except (CommandError, Unsafe, Refused) as error:
            self.say(str(error))
            left.append(name)

    def clean_temporary(self):
        """The temporary container and the download. Never touches the app."""
        left, stage = [], self.data.get("stage")
        if stage and self.host.conf(stage) is not None:
            self.attempt(left, f"temporary container {stage}", self.destroy_stage)
        for file in (self.archive, self.archive.with_name(self.archive.name + ".part")):
            file.unlink(missing_ok=True)
        return left

    def drop_snapshot(self):
        try:
            self.run("pct", "delsnapshot", self.vmid, self.snapname)
        except CommandError:
            # Some of its disks were already gone. Forcing only forgets them; it never touches the live ones.
            if self.conf().get("lock") == "snapshot-delete":
                self.run("pct", "unlock", self.vmid)
            self.run("pct", "delsnapshot", self.vmid, self.snapname, "--force", "1")

    def destroy_stage(self):
        stage = self.data["stage"]
        if self.conf(stage).description != self.mark:
            raise Refused(f"Container {stage} is not ours, so it was left alone.")
        self.unmount(stage)
        self.run("pct", "destroy", stage)

    def unmount(self, vmid):
        if self.conf(vmid).get("lock") != "mounted":
            return
        try:
            self.run("pct", "unmount", vmid)
        except CommandError:
            # After a restart nothing is mounted and only the lock is left.
            root = str(self.host.lxc / str(vmid) / "rootfs")
            mounts = self.run("findmnt", "-r", "-n", "-o", "TARGET", timeout=ASK).splitlines()
            if any(m == root or m.startswith(root + "/") for m in mounts):
                raise
            self.run("pct", "unlock", vmid)

    def clear_our_lock(self, step):
        lock = self.conf().get("lock")
        if not lock:
            return
        if lock != LOCKS.get(step):
            raise Unsafe(f"Proxmox has the container locked ({lock}), and not by this operation.")
        if lock == "mounted":
            self.unmount(self.vmid)
        else:
            self.run("pct", "unlock", self.vmid)

    # --- the way back ---
    def undo(self, reason):
        reason = reason.rstrip(". ") + "."
        try:
            outcome, detail = self.back(reason)
        except (CommandError, StillRunning, Unsafe, Refused, ValueError, KeyError, OSError) as error:
            state = "The change was accepted, but" if self.data.get("committed") else "Then"
            outcome, detail = "needs-attention", f"{reason} {state} this also failed: {error}"
            self.explain()
        self.op.finish(outcome, self.say(detail))
        return outcome

    def back(self, reason):
        data, step = self.data, self.data.get("failed_step") or self.op.step_name
        self.op.update(failed_step=step)
        if data.get("stopped"):
            self.same_container()
        if data.get("committed"):
            self.clear_our_lock(step)
            self.settle()
            self.as_before()
            return self.outcome, self.good_news() + self.clean(data.get("previous_backup"))
        if data.get("rollback_started") and not data.get("rolled_back"):
            raise Unsafe("The return was interrupted, and repeating it could lose data.")
        if not data.get("stopped"):  # the app was never touched
            return "untouched", reason + self.clean(None)

        self.op.step("rollback")
        if not data.get("rolled_back"):
            self.clear_our_lock(step)
        if data.get("snapshotted"):
            self.roll_back(step)
            self.as_before()
            return "rolled-back", reason + self.clean(data.get("backup"))
        # Nothing inside the container changed yet, so a partial snapshot has no value.
        self.as_before()
        return "untouched", reason + self.clean(data.get("backup"))

    def same_container(self):
        now = self.conf()
        disks = {k: (now.get(k) or "").split(",")[0] for k in self.data["disks"]}
        if now.get("meta") != self.data["meta"] or disks != {k: v.split(",")[0] for k, v in self.data["disks"].items()}:
            raise Unsafe(f"Container {self.vmid} is no longer the one that was being updated, so it was left alone.")

    def roll_back(self, step):
        if self.data.get("rolled_back"):
            return
        if not self.snapshot_ready():
            raise Unsafe("The snapshot is missing.")
        if self.running():
            if step in ("snapshot", "sync", "configure"):
                raise Unsafe("Someone started the app during the update.")
            self.run("pct", "stop", self.vmid)
        self.op.update(rollback_started=True)
        self.run("pct", "rollback", self.vmid, self.snapname, timeout=COPY, show=True)
        if self.conf().get("lock") or _fixed(self.conf()) != _fixed(self.section()):
            raise Unsafe("Proxmox did not return the whole container.")
        self.op.update(rolled_back=True)

    def as_before(self):
        """Running and healthy if it was running, and starting at boot as it did."""
        if self.data["was_running"]:
            if not self.running():
                self.run("pct", "start", self.vmid, show=True)
            if not self.data.get("was_broken"):
                self.ask_health()
        self.restore_onboot()

    def explain(self):
        data = self.data
        self.say("The snapshot and the backup were kept. Check the app before starting it.")
        if data.get("rollback_started") and not data.get("rolled_back"):
            self.say("The return to the snapshot was cut short, so one of the app's disks may be missing.")
        self.say(f"Snapshot: {self.snapname}. Backup: {data.get('backup') or 'none from this operation'}.")
        if data.get("backup"):
            self.say("To restore the previous version from the backup, read docs/restore.md and run on this host as root:")
            commands = [f"pct restore {self.vmid} {data['backup']} --force 1 {' '.join(restore_disks(data['disks']))}"]
            if data.get("onboot") is not None:
                commands.append(f"pct set {self.vmid} --onboot {data['onboot']}")
            if data.get("was_running"):
                commands.append(f"pct start {self.vmid}")
            for command in [*commands, f"oci-console resolve {self.op.id}"]:
                self.say(command)


def restore_disks(disks):
    """Proxmox would otherwise put every disk on one storage, and not necessarily a valid one."""
    parts = []
    for key, value in disks.items():
        volume, options = split_volume(value)
        options.pop("size", None)
        size = max(1, math.ceil(size_of(value) / (1 << 30)))
        parts += [f"--{key}", ",".join([f"{volume.split(':')[0]}:{size}", *(f"{k}={v}" for k, v in options.items())])]
    return parts


class Repair(Work):
    """A change that also makes sense when the app is not working."""

    def note_health(self):
        if self.running():
            good, _ = self.look_at_health()
            self.op.update(was_broken=not good)


class Rollback(Repair):
    """Return system, data and settings to an earlier backup.

    The backup becomes a temporary container and its files are copied over, so the
    original is never destroyed and the snapshot still protects it.
    """

    steps = tuple(step for step in Work.steps if step != "image")
    outcome = "restored"

    def check(self):
        entry = next((b for b in images.backups(self.host.state, self.vmid) if b["volid"] == self.data["from"]), None)
        if entry is None:
            raise Refused("OCI Console did not make that backup, so it cannot tell what is in it.")
        known, self.live = images.installed(self.host.state, self.vmid), self.conf()
        self.new = entry["defaults"]
        self.op.update(tag=entry["tag"], digest=entry["digest"])
        self.stored = parse(self.run("pvesm", "extractconfig", self.data["from"]))
        self.secrets += [v for v in self.stored.env().values() if len(v) >= 4 and v not in self.new["env"].values()]
        if identity(self.stored) != identity(self.live):
            raise Refused("That backup is of a different container.")
        if self.disks(self.stored) != self.disks(self.live):
            raise Refused("The container's disks are not the ones it had in that backup.")
        if self.fixed_options(self.stored) != self.fixed_options(self.live):
            raise Refused("The container's user or low-level options are not the ones it had in that backup.")
        self.approve(self.new, [self.live.get(key) for key in self.live.mounts()])
        self.settings = {"env": self.stored.env(), "entrypoint": self.stored.get("entrypoint") or ""}
        storable(self.settings["env"])
        self.note_health()
        self.remember(known)

    @staticmethod
    def disks(conf):
        return {key: (mount["path"], mount["backup"]) for key, mount in conf.mounts().items()}

    @staticmethod
    def fixed_options(conf):
        raw = sorted(i for i in conf.items if i[0].startswith("lxc.") and i[0] != "lxc.environment.runtime")
        return raw, conf.get("unprivileged")

    def stage(self):
        number = str(self.host.api("/cluster/nextid"))
        self.op.update(stage=number)
        disks = {key: self.live.get(key) for key in ("rootfs", *self.live.mounts())}
        self.run("pct", "restore", number, self.data["from"], "--hostname", self.snapname, "--description", self.mark,
                 "--onboot", "0", *restore_disks(disks), timeout=COPY, show=True)
        if self.disks(self.conf(number)) != self.disks(self.live):
            raise Refused("The backup did not come back whole.")

    def commit(self):  # someone who goes back wants the app running, even if it had crashed
        self.op.update(was_running=True)
        self.accept(self.new)

    def good_news(self):
        return f"{self.app['name']} is back on {self.data['tag']}, with its data of that moment."


class Variables(Repair):
    """Change the app's variables. The image stays as it is."""

    steps = tuple(step for step in Work.steps if step not in ("image", "stage", "sync"))
    outcome = "changed"

    def check(self):
        wanted, known, self.live = self.op.input(), images.installed(self.host.state, self.vmid), self.conf()
        if known is None:
            raise Refused("The installed image is not recorded. Adopt the app first.")
        if wanted["revision"] != self.live.digest:
            raise Refused("The container changed since its variables were read. Open them again.")
        env = self.live.env()
        for name in wanted["remove"]:
            if env.pop(name, None) is None:
                raise Refused("A variable to remove does not exist.")
        storable(wanted["set"])
        env.update(wanted["set"])
        if env == self.live.env():
            raise Refused("There is nothing to change.")
        self.new, self.settings = known["defaults"], {"env": env, "entrypoint": self.live.get("entrypoint") or ""}
        self.op.update(tag=known["tag"], digest=known["digest"])
        for name in sorted(wanted["set"]):
            self.say(f"{name}: new value")
        for name in sorted(wanted["remove"]):
            self.say(f"{name}: removed")
        self.approve(self.new)
        self.note_health()
        self.remember(known)

    def good_news(self):
        return f"The variables of {self.app['name']} were changed."
