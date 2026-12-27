"""An update from start to end, its way back, and what to do after a cut."""
import json
import re
import secrets
import shutil
import threading
import traceback
from pathlib import Path

from . import compose, journal, saves
from .compose import ByHand, Group, Project, Version
from .gate import LABEL
from .host import Busy, Failed, sync
from .review import Refused, all_there, asking, changed_files, containers, folders, full, identity, is_store, look, mounts_kept, moved_away, names, one_each, origins, places, review, unnamed, users
from .saves import Unsafe

PATIENCE, STEADY = 180, 10  # seconds for the new version to be well
LONGER = 600  # the same, for one that may have to change a database first
STOP, UP, PULL, SWITCH = 400, 600, 3600, 330
WRITING = 120  # seconds for Redis or a database to write its data down before it ends
KILLED = 137


class Changed(Exception):
    """Somebody else moved the containers, so the operation steps aside."""


class Unwell(Exception):
    """The version that was put does not work as it should."""


class Book:
    """What the operation makes. Each container gets a label of its own, written down before it
    exists, so that after a cut the one that was being made can still be told."""

    def __init__(self, op):
        self.op, self.lock = op, threading.Lock()

    def label(self):
        label = f"{self.op.id}.{secrets.token_hex(8)}"
        with self.lock:
            self.op.put(making=[*self.op["making"], label])
        return label

    def made(self, label, container):
        with self.lock:
            self.op.put(made=[*self.op["made"], container], making=[x for x in self.op["making"] if x != label])

    def none(self, label):
        with self.lock:
            self.op.put(making=[x for x in self.op["making"] if x != label])

    def owns(self, container):
        return container in self.op["made"]

    def volumes(self, name):
        return self.op["plan"].get("unnamed", {}).get(name, {})


class Engine:
    def __init__(self, host, op):
        self.host, self.op = host, op

    # The words of Docker.

    def docker(self, *words, timeout=120):
        return self.host.run(["docker", *words], timeout, self.op.log)

    @property
    def plan(self):
        plan = self.op["plan"]
        if plan and "project" in plan:  # begun by the version before, which changed one project at a time
            plan["projects"] = [plan.pop("project")]
            for service in plan["services"]:
                service["project"] = plan["projects"][0]["name"]
        return plan

    @property
    def group(self):
        return Group(tuple((Project(p["name"], p["directory"], tuple(p["files"]), tuple(p["env_files"])),
                            tuple(sorted({s["service"] for s in self.plan["services"] if s["project"] == p["name"]}))) for p in self.plan["projects"]),
                     tuple((p["name"], Version(v["name"], v["path"], tuple(v["services"]))) for p in self.plan["projects"] if (v := p.get("version"))))

    @property
    def builds(self):
        """The images that change, each with what it was and what it will be. The first is the one of the app."""
        plan = self.plan
        return [{"ref": plan["from"]["ref"], "to": plan["to"]["ref"], "old": plan["from"]["image_id"], "backup": self.op.get("backup_tag"), "new": self.op.get("new_image")},
                *(self.op.get("more") or ())]

    def target(self, service):
        return service.get("to") or self.plan["to"]["ref"]

    def images(self, which):
        """{(project, service): the image it must run}, the old ones or the new ones."""
        found = {b["ref"]: b[which] for b in self.builds}
        return {(s["project"], s["service"]): found.get(s["ref"], self.builds[0][which]) for s in self.plan["services"]}

    @property
    def keys(self):
        return {(s["project"], s["service"]) for s in self.plan["services"]}

    def there(self):
        """The containers of the services, on or off, whoever made them."""
        return [c for c in containers(self.host) if c.key in self.keys]

    def helpers(self):
        """The database of the app and what else its project has. They keep their containers."""
        known = [h["id"] for h in self.plan.get("helpers", ())]
        found = {c.id: c for c in containers(self.host)} if known else {}
        if any(i not in found for i in known):
            raise Unsafe(f"Something removed what {self.op['name']} has beside it, such as its database, during the operation.")
        return [found[i] for i in known]

    def speaks(self, container):
        """Whether Redis or a database answers, which it does only once all its data is read."""
        if is_store(container.ref):
            try:
                return self.docker("exec", container.id, "redis-cli", "ping", timeout=20).strip() == "PONG"
            except Failed:
                return False
        for words in asking(container.ref):
            try:
                self.docker("exec", container.id, *words, timeout=20)
                return True
            except Failed:
                pass
        return False

    @property
    def reviewed(self):
        return {s["id"] for s in self.plan["services"]}

    def is_ours(self, container):
        """Whether this operation may stop and remove it: those reviewed and those it made. After a cut
        the one that was being made has a label that nobody else had yet, and it never ran. A label
        that already had its container says nothing: Portainer copies it when it makes one again."""
        return (container.id in self.reviewed or container.id in self.op["made"]
                or container.labels.get(LABEL) in self.op["making"] and container.state.get("Status") == "created")

    def others(self):
        return [c for c in self.there() if not self.is_ours(c)]

    def alone(self):
        """A container that somebody else made is never touched."""
        if found := self.others():
            raise Unsafe(f"Something made {names(c.name for c in found)} again during the operation.")

    def users(self, source):
        """Who else uses a folder of the app. Nobody did when it was reviewed."""
        known = {h["id"] for h in self.plan.get("helpers", ())}
        return users(self.host, source, [c for c in containers(self.host) if not self.is_ours(c) and c.key not in self.keys and c.id not in known])

    def only_ours(self, source):
        if found := self.users(source):
            raise Unsafe(f"{names(found)} began to use {source} during the operation, so its data was left as it is.")

    def idle(self, source):
        """The same, and nothing beside the app is on: a database would go on writing in the folder that goes away."""
        self.only_ours(source)
        if on := [c.name for c in self.helpers() if c.running]:
            raise Unsafe(f"Something started {names(on)} during the operation, so its data was left as it is.")

    # The whole.

    def work(self):
        """Do the operation, or finish or undo what a cut left halfway."""
        if self.op["outcome"]:
            return
        with self.host.locked() as mine:
            if not mine:
                if self.op["state"] == "new":
                    self.op.finish("untouched", "Another update is running on this host.")
                return  # after a cut it is tried again later
            for left in self.op.folder.glob(".*.tmp"):
                left.unlink()  # of a cut
            try:
                self.forward() if self.op["state"] == "new" else self.recover()
            except Exception:  # a mistake of this program is not a reason to leave the app down
                self.note()
                self.back_out("Something unexpected happened.")

    def note(self):
        with open(self.op.log, "a") as file:
            traceback.print_exc(file=file)

    def forward(self):
        try:
            self.check()
            self.pull()
            self.stop()
            self.save()
            self.write()
            if self.going_back:
                self.bring()
            self.up()
            self.health()
        except (Refused, Changed, Unwell, Unsafe, Failed, Busy, ByHand, OSError) as error:
            if isinstance(error, (Failed, OSError)):
                self.note()
            self.back_out(self.words(error))
            return
        self.tidy()

    @staticmethod
    def words(error):
        text = {ByHand: "The Compose file changed meanwhile."}.get(type(error)) or ("A file could not be read or written." if isinstance(error, OSError) else str(error))
        return text if text.endswith(".") else f"{text}."

    def back_out(self, reason):
        """Leave the app as it was, by the shortest way from where the operation is."""
        state = self.op["state"]
        try:
            if state in ("new", "checking", "pulling"):
                self.untouched(reason)
            elif state in ("stopping", "saving", "saved"):
                self.give_back(reason)
            elif state == "tidying":
                self.op.finish(self.good, self.done_words())
            else:
                self.undo(reason)
        except Exception as error:
            self.note()
            known = isinstance(error, (Unsafe, Unwell, Changed, Failed))
            why = self.words(error) if known else "Something unexpected happened."
            saves.watch(self.op, all_of_them=True)
            self.op.finish("needs-attention", f"{reason} Going back did not end well: {why} {self.how_it_is()} None of its data was deleted. What was saved and the output of Docker are in {self.op.folder} on the host.")

    def how_it_is(self):
        try:
            found = self.there()
        except Exception:
            return f"Look at {self.op['name']}: Docker does not say how it is."
        if not found:
            return f"{self.op['name']} is off, and its containers have to be made again."
        off = [c.name for c in found if not c.running]
        return f"Off now: {names(off)}." if off else f"{self.op['name']} is on."

    @property
    def going_back(self):
        return self.op["kind"] == "rollback"

    @property
    def good(self):
        return "restored" if self.going_back else "updated"

    def done_words(self):
        back = " again, with the data it had then" if self.going_back else ""
        return f"{self.op['name']} runs {self.plan['to']['tag']}{back}."

    def chosen(self):
        """The save that the person chose, as it is now."""
        save = self.op["request"]["save"]
        found = next((s for s in saves.listed(self.host, journal.every(self.host)[0], self.op["name"]) if s["id"] == save), None)
        if not found:
            raise Refused("That version is no longer saved on this host.")
        return found["manifest"]

    # Forward, step by step.

    def check(self):
        request = self.op["request"]
        self.op.step("checking", "Checking that nothing changed since the review")
        others = lambda: any(o.id != self.op.id and not o["outcome"] for o in journal.every(self.host)[0])
        if self.going_back:
            saves.verify(Path(self.host.saves) / request["save"])
            seen = look(self.host, self.op["name"], others, chosen=self.chosen())
        else:
            seen = review(self.host, self.op["name"], request["tag"], request["digest"], busy=others)
        if seen["problems"]:
            raise Refused(seen["problems"][0]["message"])
        accepted = {"outside": [i["source"] for i in seen["outside"]], "changed": seen["changed"]}
        if seen["revision"] != request["revision"]:
            raise Refused(f"{self.op['name']} changed since you reviewed it. Review it again.")
        if {k: sorted(v) for k, v in request["accept"].items()} != {k: sorted(set(v)) for k, v in accepted.items()}:
            raise Refused("What will not be saved was not confirmed as it is now. Review it again.")
        with self.host.reserved(patience=SWITCH):  # from here on nobody switches them from the console
            everyone = {c.id: c for c in containers(self.host)}
            if any(s["id"] not in everyone for s in (*seen["services"], *seen["helpers"])):
                raise Refused(f"{self.op['name']} changed since you reviewed it. Review it again.")
            mine = [everyone[s["id"]] for s in seen["services"]]
            helpers = [everyone[h["id"]] for h in seen["helpers"]]
            projects = {c.project.name: c.project for c in mine}
            if away := moved_away(self.host, [*mine, *helpers]):
                raise Refused(away)
            speak = [c.name for c in (*mine, *helpers) if c.running and (is_store(c.ref) or asking(c.ref)) and self.speaks(c)]
            if silent := [c.name for c in helpers if asking(c.ref) and c.name not in speak]:
                raise Refused(f"{names(silent)} does not answer, so its data cannot be saved safely. Look at it first.")
            self.op.put(plan={
                "services": [{**s, "running": c.running, "mounts": mounts_kept(c)} for s, c in zip(seen["services"], mine)],
                "from": seen["from"], "to": seen["to"], "saved": seen["saved"], "ports": seen["ports"], "marks": seen["marks"],
                "helpers": [{**h, "running": c.running, "base": bool(asking(c.ref))} for h, c in zip(seen["helpers"], helpers)],
                "origins": origins([*mine, *helpers]), "unnamed": {c.name: unnamed(c) for c in mine if unnamed(c)},
                "speak": speak,
                "projects": [{"name": p.name, "directory": p.directory, "files": p.files, "env_files": p.env_files, **({"version": seen["version"]} if seen["version"] and p.name == seen["version"]["project"] else {})} for _, p in sorted(projects.items())],
            })

    def pull(self):
        to, old = self.plan["to"], self.plan["from"]["image_id"]
        tag = f"oci-console/{re.sub('[^a-z0-9]+', '-', self.op['name'].lower()).strip('-') or 'app'}:{self.op.id}"
        text = f"Finding {to['ref']} on this host" if self.going_back else f"Downloading {to['ref']} while the app keeps running"
        others = {s["ref"]: s for s in self.plan["services"] if s["ref"] != self.plan["from"]["ref"]}
        self.op.step("pulling", text, backup_tag=tag, more=[{"ref": ref, "to": self.target(s), "old": s["image_id"], "backup": f"{tag}-{n + 1}", "new": None} for n, (ref, s) in enumerate(sorted(others.items()))])
        for build in self.builds:
            self.docker("tag", build["old"], build["backup"])
        for folder in sorted({str(Path(p).parent) for p in (*self.group.files, *(i["source"] for i in self.plan["saved"]))}):
            if not saves.try_exchange(self.host, self.op, folder):
                raise Refused(f"The disk of {folder} cannot change files safely, so the app cannot be updated from here.")
        if self.going_back:
            save = self.chosen()
            had = {s["ref"]: s["image_id"] for s in save["services"]}
            self.op.put(new_image=had.get(to["ref"], save["from"]["image_id"]), more=[{**b, "new": had[b["to"]]} for b in self.op["more"]])
            return
        ref = f"{full(to['ref'])[0]}@{to['digest']}"
        self.docker("pull", "--quiet", ref, timeout=PULL)
        new = json.loads(self.docker("image", "inspect", ref))[0]["Id"]
        if new == old:
            raise Refused(f"{self.op['name']} already runs that version.")
        more = []
        for build in self.op["more"]:  # the same version of what goes with it
            self.op.line(f"Downloading {build['to']}")
            self.docker("pull", "--quiet", build["to"], timeout=PULL)
            more.append({**build, "new": json.loads(self.docker("image", "inspect", build["to"]))[0]["Id"]})
        self.op.put(new_image=new, more=more)

    def unchanged(self):
        """The Compose files have to say what was reviewed: they decide which data the app gets."""
        marks, group = self.plan["marks"], self.group
        if group.marks() != {k: marks[k] for k in ("files", "env")} or group.fingerprint(group.configs(self.host)) != marks["fingerprint"]:
            raise Changed(f"The Compose file of {group.name} was edited during the operation.")

    def intact(self, folders_too=False):
        """The app still is what was reviewed: the same folders, and nothing new that would be lost."""
        for source, known in self.plan["origins"].items():
            if identity(source) != known:
                raise Changed(f"{source} was replaced by something else during the operation.")
        everyone, accept = containers(self.host), self.op["request"]["accept"]
        mine = [c for c in everyone if c.id in self.reviewed]
        again = f"{self.op['name']} has things that were not there when you reviewed it. Review it again."
        late = self.op.get("late") or {}
        if any(set(changed_files(self.host, [c])) - set(accept["changed"]) - set(late.get(c.name, ())) for c in mine):
            raise Changed(again)
        if folders_too:
            whole = {*self.reviewed, *(h["id"] for h in self.plan["helpers"])}
            saved, outside = folders(self.host, [c for c in everyone if c.id in whole], [c for c in everyone if c.id not in whole])
            saved = one_each(saved) if self.plan["helpers"] else saved
            if [i["source"] for i in saved] != [i["source"] for i in self.plan["saved"]] or {i["source"] for i in outside} - set(accept["outside"]):
                raise Changed(again)

    def stop(self):
        self.unchanged()
        self.intact()
        ids = [s["id"] for s in self.plan["services"]]
        self.op.step("stopping", "Stopping the app and its database" if self.plan["helpers"] else "Stopping the app")
        try:
            self.docker("update", "--restart=no", *ids)
            self.end(ids)
            self.last_words()
            self.quiet()
        except Failed:
            if {c.id for c in self.there()} != set(ids):
                raise Changed(f"Something else made {self.op['name']} again during the update.") from None
            raise

    def last_words(self):
        """What the app wrote in itself while it ended could not be reviewed: it is told, and is known from here on."""
        known = set(self.op["request"]["accept"]["changed"])
        late = {c.name: new for c in self.there() if (new := sorted(set(changed_files(self.host, [c])) - known))}
        self.op.put(late=late)
        for name, new in late.items():
            self.op.line(f"{name} wrote in itself while it stopped, and the new one does not have it: {names(new[:5])}{' and more' if len(new) > 5 else ''}.")

    def quiet(self):
        """Stop what the app has beside it, once nothing of the app runs: its database is the last one."""
        helpers = self.plan.get("helpers", ())
        if helpers:  # also those that are off: Docker may start them by itself
            self.docker("update", "--restart=no", *(h["id"] for h in helpers))
        on = [h for h in helpers if self.by_id(h["id"]).running]
        for some in ([h["id"] for h in on if not h["base"]], [h["id"] for h in on if h["base"]]):
            if some:
                self.docker("stop", "-t", str(WRITING), *some, timeout=STOP)

    def by_id(self, which):
        return next(c for c in self.helpers() if c.id == which)

    def accompany(self):
        """Start what the app needs beside it, its database first, and wait until it answers."""
        helpers, wrong = self.plan.get("helpers", ()), None
        for some in ([h for h in helpers if h["base"]], [h for h in helpers if not h["base"]]):
            for h in some:
                self.docker("update", f"--restart={h['restart']}", h["id"])
                if h["running"]:
                    self.docker("start", h["id"])
            end = self.host.monotonic() + PATIENCE
            while silent := [h["container"] for h in some if h["base"] and h["container"] in self.plan["speak"] and not self.speaks(self.by_id(h["id"]))]:
                if self.host.monotonic() >= end:
                    wrong = Unwell(f"After {PATIENCE} seconds {names(silent)} does not answer.")
                    break
                self.host.sleep(2)
        if wrong:  # only now, so that nothing is left off for it
            raise wrong

    def end(self, ids):
        longer = ("-t", str(WRITING)) if any(is_store(s["ref"]) for s in self.plan["services"]) else ()
        self.docker("stop", *longer, *ids, timeout=STOP)

    def finished(self):
        """{id: when it ended} of the containers, which must be the same ones and off."""
        found = {c.id: c for c in self.there()}
        if set(found) != {s["id"] for s in self.plan["services"]} or any(c.running for c in found.values()):
            raise Changed(f"{self.op['name']} was started by something else during the update.")
        helpers = self.helpers()
        if on := [c.name for c in helpers if c.running]:
            raise Changed(f"{names(on)} was started by something else during the update.")
        if cut := [c.name for c in helpers if asking(c.ref) and c.state.get("ExitCode") == KILLED]:
            raise Changed(f"{names(cut)} did not finish writing its data in {WRITING} seconds.")
        return {c.id: c.state.get("FinishedAt") for c in (*found.values(), *helpers)}

    def still(self):
        if self.finished() != self.op["finished"]:
            raise Changed(f"{self.op['name']} was started by something else during the update.")

    def save(self):
        self.op.step("saving", "Saving its data", finished=self.finished())
        self.intact(folders_too=True)
        kept = self.op.folder / "compose"
        shutil.rmtree(kept, ignore_errors=True)
        kept.mkdir(mode=0o700)
        sync(self.op.folder)
        edits = {path: after for path, _, after in self.group.edits({(s["project"], s["service"]): (s["ref"], self.target(s)) for s in self.plan["services"]})}
        copies, files = {}, self.group.files
        for n, path in enumerate(files):
            text = Path(path).read_bytes()
            for name, content in ((f"{n}.before", text), (f"{n}.after", edits[path].encode() if path in edits else text)):
                journal.write(self.host, kept / name, content)
                copies[name] = compose.digest(content)
        if [copies[f"{n}.before"] for n in range(len(files))] != self.plan["marks"]["files"]:
            raise Changed(f"The Compose file of {self.group.name} was edited during the operation.")
        self.op.put(copies=copies)
        if moved := [h["container"] for h in self.plan["helpers"] if h["base"] and not all_there(self.host, h["ref"], h["data"])]:
            raise Changed(f"It cannot be told any more where all the data of {names(moved)} is.")
        saves.make(self.host, self.op, self.plan["saved"], self.facts())
        self.still()
        self.intact()
        size = sum((self.op.folder / f"{n}.tar").stat().st_size for n in range(len(self.plan["saved"])))
        self.op.step("saved", f"Saved and checked: {size / (1 << 20):.1f} MiB")

    def facts(self):
        """What a later way back needs to know of how the project was."""
        return {"id": self.op.id, "name": self.op["name"], "time": journal.now(), "projects": self.plan["projects"], "services": self.plan["services"], "helpers": self.plan["helpers"],
                "from": self.plan["from"], "backup_tag": self.op["backup_tag"], "more": [{"backup": b["backup"], "old": b["old"]} for b in self.op.get("more") or ()], "ports": self.plan["ports"], "fingerprint": self.plan["marks"]["fingerprint"],
                "saved": [[i["source"], i["target"]] for i in self.plan["saved"]]}

    def move_tag(self, image_id, ref):
        """Give a name to an image, unless a container of somebody else would follow it."""
        used = [c.name for c in containers(self.host) if full(c.ref)[:2] == full(ref)[:2] and c.key not in self.keys]
        if used:
            raise Unsafe(f"{names(used)} began to use {ref} meanwhile.")
        self.docker("tag", image_id, ref)

    def write(self):
        self.still()
        self.unchanged()
        self.op.step("writing", f"Setting the version to {self.plan['to']['tag']}")
        for build in self.builds:
            self.move_tag(build["new"], build["to"])
        self.swap("before", "after")
        group = self.group
        configs = group.configs(self.host)
        says = {project.name: config["services"] for config, (project, _) in zip(configs, group.parts)}
        if any(says[s["project"]][s["service"]]["image"] != self.target(s) for s in self.plan["services"]):
            raise Unwell("Docker Compose does not read the new version in the file.")
        if group.fingerprint(configs) != self.plan["marks"]["fingerprint"]:
            raise Unwell(f"The settings of {group.name} changed during the operation.")
        self.still()  # the last look before the old containers are removed
        self.intact()

    def copy(self, n, name):
        """One of the two texts of a Compose file, if it is whole."""
        try:
            text = (self.op.folder / "compose" / f"{n}.{name}").read_bytes()
        except OSError:
            text = b""
        if compose.digest(text) != self.op["copies"][f"{n}.{name}"]:
            raise Unsafe(f"The saved copy of {self.group.files[n]} is damaged.")
        return text

    def known_text(self, n):
        """What a Compose file says now, which must be one of its two texts: any other is of a person."""
        path = self.group.files[n]
        text = Path(path).read_bytes()
        if text not in (self.copy(n, "before"), self.copy(n, "after")):
            raise Unsafe(f"{path} was edited during the operation.")
        return text

    def swap(self, now, then):
        """Change every Compose file from one text to the other."""
        for n, path in enumerate(self.group.files):
            stem = f"{Path(path).parent}/.{Path(path).name}.oci-console-{self.op.id}"
            saves.drop_all(self.host, self.op, stem)  # of a cut
            text, other = self.known_text(n), self.copy(n, then)
            if text != other:
                temporary = saves.claim(self.host, self.op, stem, folder=False)
                compose.fill(path, self.copy(n, now), other, temporary)
                saves.exchange(self.host, self.op, temporary, path, self.op["copies"][f"{n}.{now}"])

    def bring(self):
        self.op.step("restoring", "Putting back the data of that version")
        folder = Path(self.host.saves) / self.op["request"]["save"]
        manifest = saves.verify(folder)
        for item in manifest["folders"]:
            self.only_ours(item["source"])
        self.remove()
        saves.restore(self.host, self.op, folder, manifest, self.idle, "-back")
        self.nobody()

    def up(self):
        self.op.step("starting", "Starting the new version")
        self.remove()
        self.create()

    def create(self):
        """Make the containers from the files, where there are none, and start only those."""
        self.nobody()
        there = self.volumes()
        with self.host.making(self.op, Book(self.op)) as env:
            for how in ("--no-start", "-d"):
                for project, services in self.group.parts:
                    self.host.run(project.command("up", how, "--no-deps", "--no-build", "--pull", "never", "--no-recreate", *services), UP, self.op.log, env)
                self.alone()
                if self.volumes() != there:  # looked at again before anything starts: Docker makes an empty one with that name
                    raise Unsafe("A volume of the app was replaced by something else during the operation.")
                if how == "--no-start":
                    self.accompany()

    def volumes(self):
        """{folder: which one it is} of the volumes without a name, which nothing holds while there is no container."""
        found = {}
        for volume in sorted({v for some in self.plan.get("unnamed", {}).values() for v in some.values()}):
            try:
                folder = json.loads(self.docker("volume", "inspect", volume))[0]["Mountpoint"]
            except Failed:
                folder = None
            if not folder or not identity(folder):
                raise Unsafe(f"The volume {volume[:12]} was removed by something else during the operation.")
            found[folder] = identity(folder)
        return found

    def health(self, back=False):
        images = self.images("old" if back else "new")
        if self.op["state"] == "starting":
            self.op.step("testing", "Checking that it works")
        # What was off before is not asked to be well, unless all of it was off.
        plan = {s["container"]: s for s in self.plan["services"]}
        awake = {name for name, s in plan.items() if s["running"]} or set(plan)
        patience = LONGER if self.plan.get("helpers") else PATIENCE
        end, steady = self.host.monotonic() + patience, {}
        while True:
            self.alone()
            found = self.there()
            waiting = sorted(set(plan) - {c.name for c in found})
            for c in found:
                if c.image_id != images[c.key]:
                    raise Unwell(f"{c.name} does not run the version that was put.")
                if c.name not in plan or mounts_kept(c) != plan[c.name]["mounts"] or not self.plan.get("unnamed", {}).get(c.name, {}).items() <= unnamed(c).items():
                    raise Unwell(f"{c.name} did not get the same folders as before.")
                if c.name not in awake:
                    continue
                if c.restarts:
                    raise Unwell(f"{c.name} stopped and started again by itself.")
                health = (c.state.get("Health") or {}).get("Status")
                if not c.running or c.state.get("Restarting") or health not in (None, "", "none", "healthy"):
                    waiting.append(c.name)
                    steady.pop(c.id, None)
                elif health != "healthy" and self.host.monotonic() - steady.setdefault(c.id, self.host.monotonic()) < STEADY:
                    waiting.append(c.name)
                elif c.name in self.plan.get("speak", ()) and not self.speaks(c):
                    waiting.append(c.name)
            helpers = [c for c, h in zip(self.helpers(), self.plan.get("helpers", ())) if h["running"]]
            for c in helpers:
                health = (c.state.get("Health") or {}).get("Status")
                if not c.running or c.state.get("Restarting") or health not in (None, "", "none", "healthy") or c.name in self.plan["speak"] and not self.speaks(c):
                    waiting.append(c.name)
            offered = [pair for c in found for pair in c.published()]
            silent = [p for p in self.plan["ports"] if not any(port == p and self.host.answers(address, port) for address, port in offered)]
            if not waiting and not silent:
                self.same_folders([*(c for c in found if c.name in awake), *helpers], new=not back)
                break
            if self.host.monotonic() >= end:
                what = f"{names(waiting)} did not get well" if waiting else f"nothing answers on port {silent[0]}"
                raise Unwell(f"After {patience} seconds {what}.")
            self.host.sleep(2)
        asleep = {name for name, s in plan.items() if not s["running"]}
        if asleep:
            self.end([c.id for c in found if c.name in asleep])
            if wrong := [c.name for c in self.there() if c.running == (c.name in asleep)]:
                raise Unwell(f"{names(wrong)} did not stay as before.")
            self.op.line(f"{names(asleep)} was off before, so it is off again.")

    def same_folders(self, found, new):
        """What the containers see is what the host has there and, in a new version, what was reviewed."""
        for c in found:
            for source, target in places(c):
                same = self.host.is_same(c.state.get("Pid"), target, source)
                known = self.plan["origins"].get(source)
                if not same or new and not self.going_back and known and identity(source)[1] != known[1]:
                    raise Unwell(f"{source} was replaced by something else during the operation.")

    def tidy(self):
        self.op.step("tidying", "It works. Removing saves that are too old")
        try:
            older = [o for o in reversed(journal.every(self.host)[0]) if o.id != self.op.id and o["outcome"] and o["outcome"] != "needs-attention"
                     and {s["container"] for s in (o.get("plan") or {}).get("services") or []} & {s["container"] for s in self.plan["services"]}]
            for n, old in enumerate(o for o in older if (o.folder / "manifest.json").exists()):
                if n >= 1:  # this one and the one before are kept
                    saves.discard(self.host, old)
            for old in older:
                saves.clean(self.host, old, self.users)
        except Exception:
            self.note()
            self.op.line("Some old files could not be removed. The next update tries again.")
        self.op.finish(self.good, self.done_words())

    # Back.

    def untouched(self, reason):
        try:
            for path in list(self.op["temps"]):  # of a cut
                saves.drop(self.host, self.op, path)
        except (Unsafe, OSError):
            self.note()
        saves.discard(self.host, self.op)
        self.op.finish("untouched", reason)

    def give_back(self, reason):
        """Nothing changed yet: the same containers start again, unless somebody put others in their place."""
        self.wake()
        self.untouched(reason)

    def same_place(self, but=()):
        """The old version may not start over folders that are not the ones it had."""
        for source, known in self.plan["origins"].items():
            if source not in but and known and (identity(source) or [0, 0])[1] != known[1]:
                raise Unsafe(f"{source} was replaced by something else, so the app was not started over it.")

    def wake(self):
        self.same_place()
        wrong = None
        try:
            self.accompany()
        except Unwell as error:  # the app is not left off for this, but it is told
            wrong = error
        there, replaced = {c.id: c for c in containers(self.host)}, {c.key for c in self.others()}
        for s in self.plan["services"]:
            if s["id"] in there and (s["project"], s["service"]) not in replaced:
                self.docker("update", f"--restart={s['restart']}", s["id"])
                if s["running"]:
                    self.docker("start", s["id"])
        if wrong:
            raise wrong

    def undo(self, reason):
        """Old image, old files and, if the new version ever ran, old data."""
        old = {c.id for c in self.there()} == self.reviewed
        # With the old containers still there and no folder moved, nothing else ever ran over the data.
        back = bool(not (old and not self.op["folders"]) and (self.op.get("data_back") or self.op["state"] in ("starting", "testing", "restoring")))
        self.op.step("undoing", f"{reason} Going back to {self.plan['from']['tag']}", data_back=back, reason=reason)
        same = old and not back
        try:
            manifest = self.way_back(back)
            if not same:
                self.same_place(but={i["source"] for i in self.plan["saved"]} if back else ())
                self.remove()
            self.swap("after", "before")
            for build in self.builds:
                self.move_tag(build["backup"], build["ref"])
        finally:
            if same:  # they were never removed, so they only have to start again, whatever the rest
                self.wake()
        if back:
            self.op.step("undo-restoring", "Putting its data back")
            saves.sweep(self.host, self.op, "-back")
            saves.restore(self.host, self.op, self.op.folder, manifest, self.idle)
            self.nobody()
        if not same:
            self.create()
        self.health(back=True)
        saves.watch(self.op, users=self.users)
        self.op.finish("rolled-back", f"{reason} {self.op['name']} runs {self.plan['from']['tag']} again, with its data as it was.")

    def way_back(self, back):
        """Everything needed to go back is there and whole. Until this is known, nothing is removed."""
        self.alone()
        for build in self.builds:
            try:
                image = json.loads(self.docker("image", "inspect", build["backup"]))[0]["Id"]
            except Failed:
                image = None
            if image != build["old"]:
                raise Unsafe("The image of the version before is not on this host any more.")
        for n in range(len(self.group.files)):
            self.known_text(n)
        if self.group.marks()["env"] != self.plan["marks"]["env"]:
            raise Unsafe(f"The variables of {self.group.name} were edited during the operation.")
        if not back:
            return None
        manifest = saves.verify(self.op.folder)
        for item in manifest["folders"]:
            if self.op["folders"].get("main", {}).get(item["source"], {}).get("at") != "placed":
                self.only_ours(item["source"])
        return manifest

    def remove(self):
        """Only by ID, and without force: one that somebody starts again is not removed."""
        self.alone()
        if ids := [c.id for c in self.there()]:
            self.docker("update", "--restart=no", *ids)
            self.end(ids)
        self.quiet()
        if ids:
            self.docker("rm", *ids)
        self.nobody()

    def nobody(self):
        """Nothing may be running over the folders while they are changed."""
        if found := self.there():
            raise Unsafe(f"Something made {names(c.name for c in found)} again during the operation.")
        if on := [c.name for c in self.helpers() if c.running]:
            raise Unsafe(f"Something started {names(on)} during the operation.")

    # After a cut.

    def recover(self):
        state = self.op["state"]
        self.op.line("The operation was cut and goes on from here.")
        cut = "The operation was cut."
        if state in ("starting", "testing"):
            found, images = self.there(), self.images("new")
            if found and not self.others() and all(c.image_id == images[c.key] for c in found) and {c.name for c in found} == {s["container"] for s in self.plan["services"]} and all(
                    c.running for c, h in zip(self.helpers(), self.plan.get("helpers", ())) if h["running"]):
                try:
                    self.op.put(state="starting")
                    self.health()
                except (Unwell, Failed) as error:
                    return self.back_out(self.words(error))
                return self.tidy()
        self.back_out(self.op.get("reason") or cut)
