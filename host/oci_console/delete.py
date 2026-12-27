"""Delete an app that is off: its container and its disks. A verified backup stays behind.

Until "destroy" the app is untouched. From there on there is no way back except the backup,
so an interruption is finished, not undone: Proxmox erases the disks before the settings.
"""
import hashlib
import json
import re

from . import image as images
from . import listing, ops
from .conf import split_volume
from .engine import COPY, Refused, Unsafe, Work, _fixed, restore_disks
from .host import ASK, identity
from .run import CommandError


def fingerprint(conf):
    """Changes when anything of the container does, disks and snapshots included. No value reaches the journal."""
    return hashlib.sha256(json.dumps([_fixed(conf), sorted(conf.sections)]).encode()).hexdigest()


def shell(conf):
    """What Proxmox leaves once the disks are gone and until the settings go too: nothing but a lock.
    Taking the lock off gives it an identity, a new one."""
    return not conf.sections and not set(conf.keys()) - {"lock", "meta"} and conf.get("lock") in (None, "destroyed")


class Delete(Work):
    steps = ("check", "backup", "destroy", "cleanup")
    outcome = "deleted"
    note = "before deleting it"

    def check(self):
        self.live = self.conf()
        if any(op.vmid == self.vmid and op.id != self.op.id for op in ops.unfinished(self.host.state)):
            raise Refused("An earlier operation on this app did not finish. Resolve it first.")
        self.must_be_off()
        self.nothing_would_be_lost()
        storages = {s["storage"]: s for s in self.host.api("/nodes/localhost/storage")}
        if not storages.get(self.app["backup_storage"], {}).get("active"):
            raise Refused(f"Backup storage '{self.app['backup_storage']}' is not available.")

    def must_be_off(self):
        if self.running():
            raise Refused("The app is on. Turn it off before deleting it.")

    must_be_stopped = must_be_off

    def nothing_would_be_lost(self):
        """Refuse whatever the backup would not hold, and whatever others still count on."""
        live = self.live
        if live.get("lock"):
            raise Refused(f"Proxmox has the container locked ({live.get('lock')}).")
        if live.get("protection") == "1":
            raise Refused("The container is protected in Proxmox. Remove its protection first.")
        if live.get("template") == "1":
            raise Refused("The container is a template.")
        if "pve:pending" in live.sections:
            raise Refused("The container has pending changes. Start it once or revert them.")
        if any(re.fullmatch(r"unused\d+", key) for key in live.keys()):
            raise Refused("The container has a detached disk, which backups do not include. Attach it or remove it.")
        for key, mount in live.mounts().items():
            if not mount["backup"] or mount["volume"].startswith("/"):
                raise Refused(f"Disk {key} ({mount['path']}) is not included in backups, so it would be lost.")
        if any(r.get("sid") == f"ct:{self.vmid}" for r in self.host.api("/cluster/ha/resources")):
            raise Refused("The container is managed by Proxmox high availability.")
        if any(str(r.get("guest")) == str(self.vmid) for r in self.host.api("/cluster/replication")):
            raise Refused("The container has a replication job. Remove it first.")
        if snapshots := [name for name in live.sections if not name.startswith("pve:")]:
            raise Refused(f"The container has snapshots, which backups do not include: {', '.join(snapshots)}. Delete them first.")
        if not identity(live) or identity(live) != self.app.get("uid"):  # apps listed long ago do not have it
            raise Refused("The console did not record which container this is. Stop managing it and adopt it again first.")

    def backup(self):
        self.unchanged()
        self.op.update(was_running=False, onboot=self.live.get("onboot"), meta=self.live.get("meta"),
                       disks={k: self.live.get(k) for k in ("rootfs", *self.live.mounts())}, stopped=True)
        super().backup()

    def destroy(self):
        self.op.update(fingerprint=fingerprint(self.live))
        if fingerprint(self.conf()) != self.data["fingerprint"]:
            raise Refused("Someone changed the container after its backup.")
        self.must_be_off()
        self.op.update(destroying=True)
        self.remove()

    def remove(self):
        self.run("pct", "destroy", self.vmid, "--purge", "1", timeout=COPY, show=True)  # also out of the backup jobs
        if self.host.conf(self.vmid) is not None:
            raise Unsafe(f"Proxmox did not remove container {self.vmid}.")

    def cleanup(self):
        self.op.finish(self.outcome, self.settle())

    def settle(self):
        """Forget an app whose container is gone. Every step can be repeated."""
        if self.host.conf(self.vmid) is not None:
            raise Unsafe(f"Container {self.vmid} exists again, so it was left alone.")
        self.forget()
        left = self.disks_left()
        return (f"{self.app['name']} was deleted. Its last backup is {self.data['backup']}."
                + (f" Remove by hand: {', '.join(left)}." if left else ""))

    def forget(self):
        listing.revoke(self.host, self.vmid)
        images.forget(self.host.state, self.vmid)
        (self.host.etc / "apps" / f"{self.vmid}.json").unlink(missing_ok=True)

    def disks_left(self):
        """Proxmox only warns when it cannot erase a disk."""
        left = []
        for value in self.data["disks"].values():
            volume = value.split(",")[0]
            try:
                if self.exists(volume):
                    left.append(volume)
            except CommandError:
                left.append(f"{volume} (could not be checked)")
        return left

    def exists(self, volume):
        listed = self.run("pvesm", "list", volume.split(":")[0], "--vmid", self.vmid, timeout=ASK).splitlines()[1:]
        return volume in [line.split()[0] for line in listed if line.strip()]

    def back(self, reason):
        if not self.data.get("stopped"):
            return "untouched", reason
        if not self.data.get("destroying"):
            return super().back(reason)
        conf = self.host.conf(self.vmid)
        if conf is None:
            return self.outcome, self.settle()
        if shell(conf):  # it holds nothing, whoever left it
            if conf.get("lock"):
                self.run("pct", "unlock", self.vmid)
        else:
            self.same_container()
            if self.whole(conf):
                if lock := conf.get("lock"):
                    raise Unsafe(f"nothing was deleted, but Proxmox has the container locked ({lock}).")
                self.restore_onboot()
                return "untouched", f"{reason} Nothing was deleted. The backup {self.data['backup']} was kept."
            if fingerprint(conf) != self.data["fingerprint"]:
                raise Unsafe(f"Container {self.vmid} changed after its backup, so it was left alone.")
            self.must_be_off()
        self.remove()
        return self.outcome, self.settle()

    def whole(self, conf):
        """With every disk it had, wherever a restore put them."""
        def paths(values):
            return {key: split_volume(value)[1].get("mp") for key, value in values.items()}
        now = {key: conf.get(key) for key in ("rootfs", *conf.mounts()) if conf.get(key)}
        return paths(now) == paths(self.data["disks"]) and all(self.exists(split_volume(value)[0]) for value in now.values())

    def ours(self, conf):
        return conf.get("meta") == self.data["meta"]

    def clean_temporary(self):
        """Nothing here is temporary. A person ended the deletion by hand: forget the app, or keep it if it is back."""
        if self.data.get("destroying"):
            conf = self.host.conf(self.vmid)
            if conf is not None and (shell(conf) or self.ours(conf) and not self.whole(conf)):
                raise ops.Busy(f"Container {self.vmid} is still half deleted. Finish deleting it or restore it first.")
            if conf is None or not self.ours(conf):
                self.forget()
            elif conf.get("lock"):
                raise ops.Busy(f"Proxmox still has container {self.vmid} locked ({conf.get('lock')}).")
            else:
                self.restore_onboot()
        return []

    def explain(self):
        """The page offers the lines after "as root:" to copy, and someone may paste them much later."""
        if not self.data.get("destroying"):
            return super().explain()
        conf, backup, resolve = self.host.conf(self.vmid), self.data["backup"], f"oci-console resolve {self.op.id}"
        self.say(f"The deletion of {self.app['name']} was cut short. Its backup is complete: {backup}.")
        if conf is not None and (shell(conf) or not conf.get("lock") and fingerprint(conf) == self.data["fingerprint"]):
            self.say(f"To have the app back instead, do not run what follows: restore that backup over number {self.vmid} "
                     f"with: {' '.join(restore_disks(self.data['disks']))}")
            self.say(f"To finish deleting it, look at what is left (pct config {self.vmid}) and run on this host as root:")
            return self.say(f"oci-console finish {self.op.id}")  # by then the number may belong to another one, and it looks
        if conf is None:
            self.say("The container and its settings are gone.")
        elif not self.ours(conf):
            self.say(f"Number {self.vmid} now belongs to another container. Do not delete or restore over it.")
        elif conf.get("lock"):
            self.say(f"When whatever locked it ends, look at it: pct config {self.vmid}")
        else:
            self.say(f"Someone changed container {self.vmid} after that backup, so it may hold something the backup does not. "
                     f"Save that first; deleting or restoring over it would lose it: pct config {self.vmid}")
        self.say(f"When it is solved, run on this host as root: {resolve}")
