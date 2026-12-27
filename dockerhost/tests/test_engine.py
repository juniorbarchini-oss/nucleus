import json
import os

from oci_docker import saves
from oci_docker.engine import Engine
from oci_docker.gate import LABEL
from oci_docker.host import Busy
from oci_docker.journal import Operation
from oci_docker.journal import every
from oci_docker.review import containers, look, review

from .fake_docker import Cut, Scene, sha

OP = "aaaaaaaaaa"


class Updating(Scene):
    """The new version changes its data as soon as it starts, like many do."""
    files_there = ["compose.yaml"]

    def setUp(self):
        super().setUp()
        (self.data / "gone").write_text("only the old one needs this")
        self.spoilt, self.old_ref = [], "a/web:1.2.3"
        self.host.images[self.new]["start"] = self.newer
        self.host.images[self.old]["start"] = self.older
        self.before = self.picture()
        self.text = self.file.read_text()

    def newer(self, host, item):
        (self.data / "file").write_text("new data")
        (self.data / "gone").unlink(missing_ok=True)
        (self.data / "extra").write_text("made by the new one")

    def older(self, host, item):
        if self.data.exists() and (self.data / "file").read_text() != "old data":
            self.spoilt.append("the old version ran over new data")

    def picture(self):
        return {str(p.relative_to(self.data)): p.read_text() for p in sorted(self.data.rglob("*")) if p.is_file()}

    def ask(self, tag="1.2.4", op=OP, name="web", digest=sha("b"), **changes):
        seen = review(self.host, name, tag, digest)
        request = {"tag": tag, "digest": digest, "revision": seen["revision"], "accept": {"outside": [i["source"] for i in seen["outside"]], "changed": seen["changed"]}, **changes}
        return Operation.create(self.host, op, "update", name, tag, request)

    def ask_back(self, op="b" * 10, save=OP, name="web", **changes):
        chosen = next(s["manifest"] for s in saves.listed(self.host, every(self.host)[0], name) if s["id"] == save)
        seen = look(self.host, name, chosen=chosen)
        request = {"save": save, "revision": seen["revision"], "accept": {"outside": [i["source"] for i in seen["outside"]], "changed": seen["changed"]}, **changes}
        return Operation.create(self.host, op, "rollback", name, seen["to"]["tag"], request)

    def back(self, **more):
        op = self.ask_back(**more)
        Engine(self.host, op).work()
        return Operation.load(self.host, op.id)

    def do(self, **more):
        op = self.ask(**more)
        self.host.calls.clear()
        Engine(self.host, op).work()
        return Operation.load(self.host, op.id)

    def is_new(self):
        web = self.host.named("web")
        self.assertEqual((web["Image"], web["State"]["Running"], self.file.read_text()), (self.new, True, self.text.replace("1.2.3", "1.2.4")))
        self.assertEqual(self.picture(), {"file": "new data", "extra": "made by the new one"})
        self.whole(web)

    def is_old(self):
        web = self.host.named("web")
        self.assertEqual((web["Image"], web["State"]["Running"], self.file.read_text(), self.picture()), (self.old, True, self.text, self.before))
        self.assertEqual(self.host.id_of(self.old_ref), self.old)
        self.whole(web)

    def whole(self, web):
        self.assertEqual(web["HostConfig"]["RestartPolicy"]["Name"], "unless-stopped")
        self.assertEqual(self.spoilt, [])
        self.assertEqual([p.name for p in self.data.parent.iterdir() if p.name.endswith(".new")], [])
        self.assertEqual(sorted(p.name for p in self.file.parent.iterdir()), self.files_there)


class Redis(Updating):
    """Its data is in a volume without a name, beside a database that nobody touches."""
    REDIS = Updating.TEXT.replace(" a/web", " redis").replace('"ROOT/data/web:/data"', "/data") + "  db:\n    image: postgres:14\n    container_name: db\n    restart: always\n"

    def setUp(self):
        Scene.setUp(self)
        self.host.items.clear()
        self.old = self.host.image("1", "redis:1.2.3", "redis@" + sha("a"), start=self.older)
        self.host.registry["docker.io/library/redis@" + sha("b")] = self.new
        self.host.images[self.new]["start"] = self.newer
        self.host.image("6", "postgres:14")
        self.spoilt, self.old_ref = [], "redis:1.2.3"
        self.host.images[self.old]["start"] = None
        self.file = self.host.project("tools", self.REDIS)
        self.host.images[self.old]["start"] = self.older
        self.text = self.file.read_text()
        self.volume = self.host.named("web")["Mounts"][0]["Name"]
        self.data = self.root / "volumes" / self.volume
        for name in ("file", "gone"):
            (self.data / name).write_text("old data")
        self.before = self.picture()
        self.db = self.host.named("db")["Id"]

    def whole(self, web):
        super().whole(web)
        self.assertEqual(web["Mounts"][0]["Name"], self.volume)
        self.assertEqual((self.host.named("db")["Id"], self.host.named("db")["State"]["Running"]), (self.db, True))


class Store(Redis):
    def test_its_data_goes_along_and_comes_back(self):
        op = self.do()
        self.assertEqual(op["outcome"], "updated", op["detail"])
        self.is_new()
        self.assertIn(["docker", "stop", "-t", "120"], [c[:4] for c in self.host.calls])
        op = self.back()
        self.assertEqual(op["outcome"], "restored", op["detail"])
        self.is_old()

    def test_a_version_that_does_not_read_its_data(self):
        self.host.images[self.new]["says"] = "LOADING Redis is loading the dataset in memory"
        op = self.do()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("web did not get well", op["detail"])
        self.is_old()

    def test_a_volume_removed_meanwhile_is_not_made_again_empty(self):
        op = self.ask()
        def prune(args):
            if args[:2] == ["docker", "rm"]:
                self.host.on_command = lambda args: self.data.exists() and self.data.rename(self.root / "pruned")
        self.host.on_command = prune
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "needs-attention")
        self.assertIn("None of its data was deleted", op["detail"])
        self.assertEqual([c["Name"] for c in self.host.items], ["/db"], "nothing started over an empty volume")

    def test_a_volume_replaced_while_the_container_is_made(self):
        op, looked = self.ask(), []
        def prune(args):
            if args[:3] == ["docker", "volume", "inspect"]:
                looked.append(args)
            if looked and "--no-start" in args:
                self.host.on_command = None
                self.data.rename(self.root / "pruned")
        self.host.on_command = prune
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("A volume of the app was replaced", op["detail"])
        self.is_old()  # from the save

    def test_one_with_a_password_is_not_asked(self):
        for image in (self.old, self.new):
            self.host.images[image]["says"] = "NOAUTH Authentication required."
        self.assertEqual(self.do()["outcome"], "updated")


class Pair(Updating):
    """The same image also runs in another project, whose service has the same name."""
    OTHER = "services:\n  web:\n    image: a/web:1.2.3\n    container_name: stats\n    restart: unless-stopped\n    volumes: [\"ROOT/data/stats:/data\"]\n"

    def setUp(self):
        super().setUp()
        self.also = self.root / "data" / "stats"
        self.also.mkdir()
        for name in ("file", "gone"):
            (self.also / name).write_text((self.data / name).read_text())
        self.other = self.host.project("stats", self.OTHER)
        self.other_text = self.other.read_text()

    def newer(self, host, item):
        self.each(item, super().newer)

    def older(self, host, item):
        self.each(item, super().older)

    def each(self, item, what):
        web, self.data = self.data, self.root / "data" / item["Name"][1:]
        try:
            what(self.host, item)
        finally:
            self.data = web

    def both(self, check, image, text):
        check()
        stats, web = self.host.named("stats"), self.data
        self.assertEqual((stats["Image"], stats["State"]["Running"], self.other.read_text()), (image, True, text))
        mine, self.data = self.picture(), self.also
        try:
            self.assertEqual(self.picture(), mine)
        finally:
            self.data = web
        self.assertEqual(len(self.host.items), 2)

    def is_new(self):
        self.both(super().is_new, self.new, self.other_text.replace("1.2.3", "1.2.4"))

    def is_old(self):
        self.both(super().is_old, self.old, self.other_text)


class Together(Pair):
    def test_both_are_updated_and_go_back(self):
        op = self.do()
        self.assertEqual((op["outcome"], op.public()["containers"]), ("updated", ["stats", "web"]), op["detail"])
        self.is_new()
        op = self.back()
        self.assertEqual(op["outcome"], "restored", op["detail"])
        self.is_old()

    def test_when_only_the_other_fails_both_go_back(self):
        def newer(host, item):
            self.newer(host, item)
            item["RestartCount"] = 1 if item["Name"] == "/stats" else 0
        self.host.images[self.new]["start"] = newer
        op = self.do()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("stats stopped and started again by itself.", op["detail"])
        self.is_old()

    def test_the_other_file_edited_after_the_review(self):
        op = self.ask()
        self.other.write_text(self.other_text + "# a note\n")
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched")
        self.assertIn("changed since you reviewed it", op["detail"])

    def test_an_operation_begun_by_the_version_before(self):
        self.other.unlink()
        self.host.items = [c for c in self.host.items if c["Name"] != "/stats"]
        op = self.ask()
        def cut(args):
            if args[0] == "tar":
                raise Cut
        self.host.on_command = cut
        with self.assertRaises(Cut):
            Engine(self.host, op).work()
        self.host.on_command = None
        plan = op["plan"]
        plan["project"] = plan.pop("projects")[0]
        for service in plan["services"]:
            del service["project"]
        del plan["helpers"]
        op.save()
        op = Operation.load(self.host, OP)
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.assertTrue(self.host.named("web")["State"]["Running"])

    def test_a_save_made_before_projects_were_named(self):
        self.other.unlink()
        self.host.items = [c for c in self.host.items if c["Name"] != "/stats"]
        op = self.do()
        self.assertEqual(op["outcome"], "updated", op["detail"])
        path = op.folder / "manifest.json"
        manifest = json.loads(path.read_text())
        manifest["project"] = manifest.pop("projects")[0]
        for service in manifest["services"]:
            del service["project"]
        path.write_text(json.dumps(manifest))
        op = self.back()
        self.assertEqual(op["outcome"], "restored", op["detail"])


class Based(Updating):
    """An app with its database and a cache in the same project. The new version changes the database too."""
    BASED = Updating.TEXT + """  db:
    image: mariadb:12
    container_name: db
    restart: always
    volumes: ["ROOT/data/db:/var/lib/mysql"]
  cache:
    image: redis:7
    container_name: cache
    restart: unless-stopped
    volumes: ["ROOT/data/cache:/data"]
"""

    def setUp(self):
        Scene.setUp(self)
        self.host.items.clear()
        self.host.image("6", "mariadb:12", tools=("mariadb-admin",))
        self.host.image("7", "redis:7")
        self.file = self.host.project("tools", self.BASED)
        self.base, self.cache = self.root / "data" / "db", self.root / "data" / "cache"
        for name in ("table", "ibdata1", "ib_logfile0"):
            (self.base / name).write_text("old table")
        (self.cache / "dump").write_text("old dump")
        (self.data / "gone").write_text("only the old one needs this")
        self.spoilt, self.old_ref, self.text = [], "a/web:1.2.3", self.file.read_text()
        self.before = self.picture()
        self.ids = {name: self.host.named(name)["Id"] for name in ("db", "cache")}
        self.host.images[self.new]["start"], self.host.images[self.old]["start"] = self.newer, self.older

    def newer(self, host, item):
        super().newer(host, item)
        if not host.named("db")["State"]["Running"]:
            self.spoilt.append("the app started before its database")
        (self.base / "table").write_text("new table")
        (self.cache / "dump").write_text("new dump")

    def older(self, host, item):
        super().older(host, item)
        if (self.base / "table").read_text() != "old table":
            self.spoilt.append("the old version ran over a new database")

    def whole(self, web):
        super().whole(web)
        kind = "new" if web["Image"] == self.new else "old"
        self.assertEqual(((self.base / "table").read_text(), (self.cache / "dump").read_text()), (f"{kind} table", f"{kind} dump"))
        for name, policy in (("db", "always"), ("cache", "unless-stopped")):
            item = self.host.named(name)
            self.assertEqual((item["Id"], item["State"]["Running"], item["HostConfig"]["RestartPolicy"]["Name"]), (self.ids[name], True, policy))


class Followed(Based):
    """The version is in the file of variables, and another image of the same project follows it, like Immich."""
    BASED = Based.BASED.replace("a/web:1.2.3 ", "a/web:${V:-release} ").replace("    restart: unless-stopped\n    volumes: [\"ROOT/data/web", "    env_file: [.env]\n    restart: unless-stopped\n    volumes: [\"ROOT/data/web") + """  brain:
    image: b/brain:${V:-release}
    container_name: brain
    env_file: [.env]
    restart: always
"""
    files_there = [".env", "compose.yaml"]
    ENV = "# mine\nPASSWORD=secret\nV=1.2.3\nZ='a b'\n"

    def setUp(self):
        self.scenery, self.BASED = type(self).BASED, Based.BASED  # first without it, only to have the data
        super().setUp()
        self.host.items.clear()
        self.brain = self.host.image("8", "b/brain:1.2.3")
        self.brainier = self.host.image("9")
        self.host.registry["docker.io/b/brain:1.2.4"] = self.brainier
        self.env = self.file.parent / ".env"
        self.env.write_text(self.ENV)
        self.env.chmod(0o600)
        images = self.host.images
        starts = {i: images[i].pop("start", None) for i in (self.old, self.new)}
        self.host.project("tools", self.scenery)
        for i, start in starts.items():
            images[i]["start"] = start
        self.text = self.file.read_text()
        self.ids = {name: self.host.named(name)["Id"] for name in ("db", "cache")}

    def whole(self, web):
        super().whole(web)
        new = web["Image"] == self.new
        brain = self.host.named("brain")
        self.assertEqual((brain["Image"], brain["State"]["Running"], brain["HostConfig"]["RestartPolicy"]["Name"]), (self.brainier if new else self.brain, True, "always"))
        self.assertEqual(self.env.read_text(), self.ENV.replace("1.2.3", "1.2.4") if new else self.ENV)
        self.assertEqual(self.env.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.host.id_of("b/brain:1.2.3"), self.brain)
        self.assertEqual([c["Config"]["Image"] for c in (web, brain)], [f"{x}:1.2.{4 if new else 3}" for x in ("a/web", "b/brain")])


class VersionInVariables(Followed):
    def is_new(self):
        self.text = self.text.replace("1.2.3", "1.2.3")  # the Compose file stays as it is
        super().is_new()

    def test_both_go_together_and_come_back(self):
        op = self.do()
        self.assertEqual(op["outcome"], "updated", op["detail"])
        self.is_new()
        self.assertEqual(op.public()["containers"], ["brain", "web", "cache", "db"])
        self.assertNotIn("secret", json.dumps(op.public()) + (op.folder / "events.jsonl").read_text() + open(op.log).read())
        self.assertEqual((op.folder / "compose" / "1.before").stat().st_mode & 0o777, 0o600)
        op = self.back()
        self.assertEqual(op["outcome"], "restored", op["detail"])
        self.is_old()

    def test_from_the_other_one(self):
        self.host.registry["docker.io/b/brain@" + sha("c")] = self.brainier
        self.host.registry["docker.io/a/web:1.2.4"] = self.new
        self.assertEqual(self.do(name="brain", digest=sha("c"))["outcome"], "updated")
        self.is_new()

    def test_going_back_from_the_other_one(self):
        self.assertEqual(self.do()["outcome"], "updated")
        op = self.back(name="brain")
        self.assertEqual((op["outcome"], op["plan"]["to"]["ref"]), ("restored", "b/brain:1.2.3"), op["detail"])
        self.assertEqual({b["to"]: b["new"] for b in Engine(self.host, op).builds}, {"a/web:1.2.3": self.old, "b/brain:1.2.3": self.brain})
        self.is_old()

    def test_another_project_reads_the_same_file(self):
        codes = lambda: [p["code"] for p in review(self.host, "web", "1.2.4", sha("b"))["problems"]]
        self.host.image("5", "c/far:1.2.3")
        self.assertEqual(codes(), [])
        folder = self.root / "stacks" / "far"
        folder.mkdir()
        (folder / "compose.yaml").write_text("services: {far: {image: 'c/far:${V}', container_name: far}}\n")
        (self.root / "link").symlink_to(self.file.parent)
        for directory, more in ((folder, ["--env-file", str(self.env)]), (self.file.parent, []), (self.root / "link", [])):
            self.host.up(["--project-directory", str(directory), "-p", "far", *more, "-f", str(folder / "compose.yaml")], [])
            self.assertEqual(codes(), ["by-hand"], (directory, more))
        self.assertNotIn("secret", json.dumps(review(self.host, "web", "1.2.4", sha("b"))))

    def test_the_other_one_fails(self):
        self.host.images[self.brainier]["restarts"] = 1
        op = self.do()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("brain stopped", op["detail"])
        self.is_old()

    def test_the_other_one_has_no_such_version(self):
        del self.host.registry["docker.io/b/brain:1.2.4"]
        op = self.do()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.is_old()

    def test_the_variables_are_edited_meanwhile(self):
        for match, outcome in ((lambda a: a[:2] == ["docker", "pull"], "untouched"), (lambda a: a[0] == "tar", "untouched"), (lambda a: "--no-start" in a, "updated")):
            self.doCleanups()
            self.setUp()
            op = self.ask()
            def edit(args):
                if match(args):
                    self.host.on_command = None
                    self.env.write_text(self.env.read_text() + "MINE=1\n")
            self.host.on_command = edit
            Engine(self.host, op).work()
            self.assertEqual(op["outcome"], outcome, op["detail"])
            self.assertIn("MINE=1", self.env.read_text())

    def test_what_is_left_for_a_person(self):
        self.assertEqual([p["code"] for p in review(self.host, "web", "1.2.3", sha("b"))["problems"]], ["by-hand"], "a new build of the same version")
        self.assertEqual([p["code"] for p in review(self.host, "web", "2.0.0", sha("b"))["problems"]], ["major"])
        self.env.write_text(self.ENV + "V=1.2.3\n")
        self.assertEqual([p["code"] for p in review(self.host, "web", "1.2.4", sha("b"))["problems"]], ["by-hand"])
        self.env.write_text(self.ENV)
        self.host.items.clear()
        self.host.images[self.new].pop("start")
        self.host.images[self.old].pop("start")
        self.host.project("tools", self.scenery.replace("image: redis:7", "image: redis:7\n    env_file: [.env]"))
        self.assertEqual([p["code"] for p in review(self.host, "web", "1.2.4", sha("b"))["problems"]], ["by-hand"], "the cache is given the version too")

    def test_the_image_of_the_other_one_is_gone(self):
        self.assertEqual(self.do()["outcome"], "updated")
        self.assertEqual(len(saves.listed(self.host, every(self.host)[0], "web")), 1)
        tag = Operation.load(self.host, OP)["more"][0]["backup"]
        self.host.images[self.brain]["tags"] = {t for t in self.host.images[self.brain]["tags"] if tag not in t}
        self.assertEqual(saves.listed(self.host, every(self.host)[0], "web"), [])


class WithDatabase(Based):
    def test_all_goes_along_and_comes_back(self):
        op = self.do()
        self.assertEqual(op["outcome"], "updated", op["detail"])
        self.is_new()
        self.assertEqual(op.public()["containers"], ["web", "cache", "db"])
        stops = [c[-1] for c in self.host.calls if c[:2] == ["docker", "stop"]]
        self.assertEqual(stops[1:3], [self.ids["cache"], self.ids["db"]], "the database is the last one")
        op = self.back()
        self.assertEqual(op["outcome"], "restored", op["detail"])
        self.is_old()

    def test_a_version_that_fails_leaves_the_database_as_it_was(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.do()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.is_old()

    def test_a_database_that_does_not_answer(self):
        self.host.images[sha("6")]["tools"] = ()
        op = self.do()
        self.assertEqual((op["outcome"], "db does not answer" in op["detail"]), ("untouched", True), op["detail"])
        self.is_old()

    def test_a_database_that_stops_answering_with_the_new_version(self):
        self.host.images[self.new]["start"] = lambda host, item: (self.newer(host, item), host.images[sha("6")].update(tools=()))
        op = self.ask()
        def again(args):
            if args[:2] == ["docker", "rm"] and self.host.named("web")["Image"] == self.new:
                self.host.images[sha("6")]["tools"] = ("mariadb-admin",)
        self.host.on_command = again
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("After 600 seconds db did not get well", op["detail"])
        self.is_old()

    def test_a_database_that_was_killed_is_not_saved(self):
        op = self.ask()
        def kill(args):
            if args[0] == "tar" or args[:2] == ["docker", "container"]:
                db = self.host.named("db")
                db["State"]["ExitCode"] = 0 if db["State"]["Running"] else 137
        self.host.on_command = kill
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.assertIn("db did not finish writing", op["detail"])
        self.host.on_command = None
        self.is_old()

    def test_a_database_started_by_somebody_while_it_is_saved(self):
        op = self.ask()
        def meddle(args):
            if args[0] == "tar":
                self.host.on_command = None
                self.host.start(self.host.named("db"))
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.assertIn("db was started by something else", op["detail"])
        self.is_old()

    def test_a_database_removed_during_the_operation(self):
        op = self.ask()
        def meddle(args):
            if args[0] == "tar":
                self.host.on_command = None
                self.host.items.remove(self.host.named("db"))
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "needs-attention", op["detail"])
        self.assertEqual((self.base / "table").read_text(), "old table")

    def test_a_database_of_another_version_does_not_get_an_old_save(self):
        self.do()
        self.host.named("db")["Image"] = self.host.image("8", "mariadb:12", tools=("mariadb-admin",))
        chosen = saves.listed(self.host, every(self.host)[0], "web")[0]["manifest"]
        self.assertEqual([p["code"] for p in look(self.host, "web", chosen=chosen)["problems"]], ["settings"])

    def test_a_database_that_starts_while_its_data_goes_back(self):
        """What it writes then would be lost, so it is left for a person."""
        self.host.images[self.new]["restarts"] = 1
        op, unpacked = self.ask(), []
        def meddle(args):
            if args[0] == "tar" and "-df" in args:
                unpacked.append(args)
                self.host.start(self.host.named("db"))
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual((op["outcome"], len(unpacked)), ("needs-attention", 1), op["detail"])
        self.assertIn("Something started db", op["detail"])
        self.assertEqual((self.base / "table").read_text(), "new table", "no folder was changed under it")

    def test_a_database_that_does_not_come_back_is_told(self):
        op = self.ask()
        def meddle(args):
            if args[0] == "tar":
                self.host.on_command = None
                self.host.images[sha("6")]["tools"] = ()
                self.host.start(self.host.named("cache"))
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "needs-attention", op["detail"])
        self.assertIn("db does not answer", op["detail"])
        self.assertTrue(all(c["State"]["Running"] for c in self.host.items), "nothing is left off for it")

    def test_folders_inside_others_are_saved_once(self):
        text = self.BASED.replace("ROOT/data/cache:/data", "ROOT/data/web/cache:/data")
        self.host.items.clear()
        self.host.project("tools", text)
        (self.data / "cache" / "dump").write_text("old dump")
        op = self.ask()
        self.assertEqual(len(review(self.host, "web", "1.2.4", sha("b"))["saved"]), 2)
        self.host.images[self.new]["start"] = lambda host, item: (self.data / "cache" / "dump").write_text("new dump")
        self.host.images[self.new]["restarts"] = 1
        Engine(self.host, op).work()
        self.assertEqual((op["outcome"], (self.data / "cache" / "dump").read_text()), ("rolled-back", "old dump"), op["detail"])

    def test_what_an_app_writes_in_itself_while_it_ends(self):
        op = self.ask()
        def ending(args):
            if args[:2] == ["docker", "stop"]:
                self.host.on_command = None
                self.host.named("web")["Diff"].append("A /var/lib/state")
        self.host.on_command = ending
        Engine(self.host, op).work()
        self.assertEqual((op["outcome"], op["late"]), ("updated", {"web": ["/var/lib/state"]}), op["detail"])
        self.assertTrue(any("/var/lib/state" in e["text"] for e in op.events()))

    def test_what_is_written_once_it_stopped_is_not_lost(self):
        op = self.ask()
        def meddle(args):
            if args[:2] == ["docker", "stop"] and self.ids["db"] in args:
                self.host.on_command = None
                self.host.named("web")["Diff"].append("A /by/hand")
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.assertIn("Review it again", op["detail"])

    def test_a_table_moved_elsewhere_before_the_save(self):
        op = self.ask()
        def meddle(args):
            if args[:2] == ["docker", "pull"]:
                (self.base / "one" / "two").mkdir(parents=True)
                (self.base / "one" / "two" / "far.isl").write_text("/mnt/far.ibd")
        self.host.on_command = meddle
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched", op["detail"])
        self.assertIn("where all the data of db is", op["detail"])

    def test_what_was_off_beside_it_stays_off(self):
        self.host.stop(self.host.named("cache"))
        op = self.do()
        self.assertEqual(op["outcome"], "updated", op["detail"])
        self.assertFalse(self.host.named("cache")["State"]["Running"])


class Course(Updating):
    def test_an_update_that_goes_well(self):
        op = self.do()
        self.assertEqual((op["outcome"], op["detail"]), ("updated", "web runs 1.2.4."))
        self.is_new()
        order = [" ".join(a for a in c if not a.startswith(("/", "-")) and a != "tools") for c in self.host.calls]
        wanted = ["docker tag", "docker pull", "docker update", "docker stop", "tar", "docker tag", "docker rm", "docker compose up"]
        for word in order:
            if wanted and word.startswith(wanted[0]):
                wanted.pop(0)
        self.assertEqual(wanted, [])
        self.assertEqual([e["step"] for e in op.events() if e["kind"] == "step"], ["checking", "pulling", "stopping", "saving", "saved", "writing", "starting", "testing", "tidying"])
        self.assertEqual([e["n"] for e in op.events(3)][0], 3)
        self.assertEqual(op.folder.stat().st_mode & 0o777, 0o700)
        self.assertEqual({p.stat().st_mode & 0o077 for p in op.folder.glob("*.json*")}, {0})
        self.assertNotIn("secret", json.dumps([op.data, op.events()]))

    def test_the_lock_is_held_all_the_time(self):
        free = []
        def look(args):
            with self.host.locked() as mine:
                free.append(mine)
        op = self.ask()
        self.host.on_command = look
        Engine(self.host, op).work()
        self.assertTrue(len(free) > 20 and not any(free))

    def test_a_moving_tag_leaves_the_file_as_it_is(self):
        old = self.host.image("3", "a/web:latest", "a/web@" + sha("c"), start=self.older)
        self.file = self.host.project("tools", self.TEXT.replace("a/web:1.2.3 ", "a/web "))
        text = self.file.read_bytes()
        self.assertEqual(self.do(tag="latest")["outcome"], "updated")
        self.assertEqual((self.file.read_bytes(), self.host.named("web")["Image"], self.host.id_of("a/web")), (text, self.new, self.new))
        self.assertEqual(self.host.id_of(f"oci-console/web:{OP}"), old, "the old image keeps a name")

    def test_the_same_request_twice_is_one_operation(self):
        op = self.do()
        again = Operation.create(self.host, OP, "update", "web", "1.2.4", op["request"])
        self.host.calls.clear()
        Engine(self.host, again).work()
        self.assertEqual((again["outcome"], self.host.calls), ("updated", []))
        with self.assertRaises(ValueError):
            Operation.create(self.host, OP, "update", "web", "9", {**op["request"], "tag": "9"})

    def test_an_app_that_was_off_is_tried_and_ends_off(self):
        self.host.stop(self.host.named("web"))
        self.assertEqual(self.do()["outcome"], "updated")
        self.assertEqual((self.host.named("web")["State"]["Running"], self.host.named("web")["Image"]), (False, self.new))

    def test_only_two_saves_are_kept(self):
        for n, (op, tag) in enumerate((("a" * 10, "1.2.4"), ("b" * 10, "1.2.5"), ("c" * 10, "1.2.6"))):
            digest = sha("bde"[n])
            self.host.registry["docker.io/a/web@" + digest] = self.host.image("256"[n], start=self.newer)
            self.assertEqual(self.do(op=op, tag=tag, digest=digest)["outcome"], "updated")
        self.assertEqual([(self.host.saves / (c * 10) / "manifest.json").exists() for c in "abc"], [False, True, True])
        self.assertEqual(list((self.host.saves / ("a" * 10)).glob("*.tar")), [])
        names = {t for i in self.host.images.values() for t in i["tags"] if "oci-console/" in t}
        self.assertEqual(names, {"docker.io/oci-console/web:" + c * 10 for c in "bc"})


class Refusals(Updating):
    def refused(self, op, text):
        self.assertEqual((op["outcome"], op["detail"]), ("untouched", text))
        self.is_old()
        self.assertEqual((list(op.folder.glob("*.tar")), (op.folder / "manifest.json").exists()), ([], False))

    def nothing_done(self):
        changes = [c for c in self.host.calls if c[:2] in (["docker", "tag"], ["docker", "pull"], ["docker", "update"], ["docker", "start"]) or "stop" in c or "up" in c]
        self.assertEqual(changes, [])

    def test_a_container_made_again_after_the_review(self):
        op = self.ask()
        self.host.project("tools", self.TEXT)
        self.host.calls.clear()
        Engine(self.host, op).work()
        self.nothing_done()
        self.refused(op, "web changed since you reviewed it. Review it again.")

    def test_what_is_lost_has_to_be_confirmed_exactly(self):
        for n, accept in enumerate(({"outside": [], "changed": []}, {"outside": [], "changed": ["/a"]}, {"outside": ["/x"], "changed": ["/a", "/b"]}, {"outside": [], "changed": ["/a", "/b", "/c"]})):
            self.host.named("web")["Diff"] = ["A /a", "A /b"]
            op = self.do(op="abcdefg" + "abcd"[n] + "aa", accept=accept)
            self.nothing_done()
            self.refused(op, "What will not be saved was not confirmed as it is now. Review it again.")

    def test_a_problem_that_came_later(self):
        op = self.ask()
        self.host.alone("other", "a/web:1.2.3")
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched")
        self.assertIn("other also use", op["detail"])

    def test_the_lock_of_somebody_else(self):
        op = self.ask()
        with self.host.locked():
            Engine(self.host, op).work()
        self.refused(op, "Another update is running on this host.")

    def test_a_version_the_registry_does_not_give(self):
        op = self.do(digest=sha("f"))
        self.refused(op, "docker pull exited with 1.")

    def test_started_by_something_else_while_it_is_saved(self):
        def portainer(args):
            if args[0] == "tar":
                self.host.start(self.host.named("web"))
        op = self.ask()
        self.host.on_command = portainer
        Engine(self.host, op).work()
        self.refused(op, "web was started by something else during the update.")

    def test_made_again_by_something_else_while_it_is_saved(self):
        op = self.ask()
        def portainer(args):
            if args[0] == "tar":
                self.host.on_command = None
                self.host.project("tools", self.TEXT)
        self.host.on_command = portainer
        Engine(self.host, op).work()
        self.refused(op, "web was started by something else during the update.")


class Undo(Updating):
    def undone(self, op, text):
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn(text, op["detail"])
        self.is_old()

    def test_a_version_that_does_not_work(self):
        for change, text in (({"health": "unhealthy"}, "After 180 seconds web did not get well."), ({"health": "starting"}, "did not get well"),
                             ({"restarts": 1}, "web stopped and started again by itself."), ({"deaf": (8080,)}, "nothing answers on port 8080.")):
            with self.subTest(text):
                self.host.images[self.new].update({"health": None, "restarts": 0, "deaf": (), **change})
                self.undone(self.do(op="".join("abcdefghij"[len(text) // 10 % 10]) * 10), text)

    def test_with_several_files_in_the_project(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.do()
        self.undone(op, "by itself")
        aside = [p for p in self.data.parent.iterdir() if p.name != "web"]
        self.assertEqual([(p.name, (p / "file").read_text()) for p in aside], [(f"web.oci-console-{OP}", "new data")])
        self.host.images[self.new]["restarts"] = 0
        self.assertEqual(self.do(op="b" * 10)["outcome"], "updated")
        self.assertEqual([p.name for p in self.data.parent.iterdir()], ["web"], "a later good update cleans it")

    def test_a_moving_tag_goes_back_to_the_old_image(self):
        self.host.image("3", "a/web:latest", "a/web@" + sha("c"), start=self.older)
        self.host.images[self.old]["tags"].clear()
        self.file = self.host.project("tools", self.TEXT.replace("a/web:1.2.3 ", "a/web "))
        old, self.text = self.host.named("web")["Image"], self.file.read_text()
        self.host.images[self.new]["restarts"] = 1
        self.assertEqual(self.do(tag="latest")["outcome"], "rolled-back")
        self.assertEqual((self.host.id_of("a/web"), self.host.named("web")["Image"], self.picture()), (old, old, self.before))

    def test_a_file_that_somebody_makes_again_is_not_written_over(self):
        one = self.root / "conf.db"
        one.write_text("old")
        self.file = self.host.project("tools", self.TEXT.replace('"ROOT/data/web:/data"', '"ROOT/data/web:/data", "ROOT/conf.db:/conf.db"'))
        self.host.images[self.new]["restarts"] = 1
        op, aside = self.ask(), self.root / f"conf.db.oci-console-{OP}"
        rename = self.host.rename
        def late(old, new):
            rename(old, new)
            if str(new) == str(aside):
                one.write_text("somebody's")
        self.host.rename = late
        Engine(self.host, op).work()
        self.attention(op, f"Something made {one} again during the operation.")
        self.assertEqual((one.read_text(), aside.exists()), ("somebody's", True))

    def test_a_folder_that_is_one_file(self):
        one = self.root / "conf.db"
        one.write_text("old")
        self.host.images[self.old]["start"] = None
        self.file = self.host.project("tools", self.TEXT.replace('"ROOT/data/web:/data"', '"ROOT/data/web:/data", "ROOT/conf.db:/conf.db"'))
        self.text = self.file.read_text()
        def newer(host, item):
            self.newer(host, item)
            one.write_text("new")
        self.host.images[self.new].update(start=newer, restarts=1)
        self.undone(self.do(), "by itself")
        self.assertEqual(one.read_text(), "old")
        self.assertEqual(sorted(p.name for p in self.root.glob("conf*")), ["conf.db", f"conf.db.oci-console-{OP}"])

    def test_owner_mode_dates_and_links_come_back(self):
        os.chmod(self.data / "file", 0o640)
        os.utime(self.data / "file", ns=(5, 1_600_000_000_123_456_789))
        (self.data / "link").symlink_to("nowhere")
        os.chmod(self.data, 0o751)
        seen = lambda: {str(p.relative_to(self.data)): (s.st_mode, s.st_mtime_ns, s.st_uid, s.st_gid) for p in (self.data, *self.data.rglob("*")) for s in [p.lstat()]}
        before = seen()
        self.host.images[self.new]["restarts"] = 1
        self.assertEqual(self.do()["outcome"], "rolled-back")
        self.assertEqual((seen(), os.readlink(self.data / "link")), (before, "nowhere"))

    def attention(self, op, text):
        self.assertEqual(op["outcome"], "needs-attention")
        self.assertIn(text, op["detail"])

    def test_a_damaged_save_is_never_put_back(self):
        self.host.images[self.new]["restarts"] = 1
        def damage(args):
            if "up" in args:
                tar = self.host.saves / OP / "0.tar"
                raw = bytearray(tar.read_bytes())
                raw[600] ^= 1
                tar.write_bytes(raw)
                self.host.on_command = None
        op = self.ask()
        self.host.on_command = damage
        Engine(self.host, op).work()
        self.attention(op, f"The save of {self.data} is damaged.")
        self.assertEqual(self.picture()["file"], "new data")
        self.assertEqual([p.name for p in self.data.parent.iterdir()], ["web"])

    def test_somebody_makes_the_app_again_while_its_data_goes_back(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.ask()
        def portainer(args):
            if args[0] == "tar" and "-xpf" in args:
                self.host.on_command = None
                self.host.project("tools", self.TEXT)
        self.host.on_command = portainer
        self.spoilt = []
        Engine(self.host, op).work()
        self.attention(op, "Something made web again during the operation.")
        aside = self.data.parent / f"web.oci-console-{OP}"
        self.assertEqual(((aside / "file").read_text(), self.picture()["file"]), ("new data", "old data"))
        self.assertEqual(Operation.load(self.host, OP).public()["kept"], [str(aside)])
        self.host.images[self.new]["restarts"] = 0
        self.host.project("tools", self.TEXT)
        for n in "bcd":
            self.host.project("tools", self.TEXT)
            self.assertEqual(self.do(op=n * 10)["outcome"], "updated")
        self.assertTrue(aside.exists(), "nothing removes it but a person")

    def test_a_file_written_in_what_was_set_aside(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.ask()
        aside = self.data.parent / f"web.oci-console-{OP}"
        def late(args):
            if "up" in args and aside.exists():
                (aside / "late").write_text("x")
        self.host.on_command = late
        Engine(self.host, op).work()
        self.host.on_command = None
        self.undone(op, "by itself")
        self.assertEqual(op.public()["kept"], [str(aside)])
        self.host.images[self.new]["restarts"] = 0
        self.assertEqual(self.do(op="b" * 10)["outcome"], "updated")
        self.assertTrue((aside / "late").exists())

    def test_a_compose_file_edited_meanwhile(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.ask()
        def person(args):
            if "up" in args:
                self.host.on_command = None
                self.file.write_text(self.file.read_text() + "# mine\n")
        self.host.on_command = person
        Engine(self.host, op).work()
        self.attention(op, "was edited during the operation.")
        self.assertTrue(self.file.read_text().endswith("# mine\n"))


class Back(Updating):
    def setUp(self):
        super().setUp()
        self.assertEqual(self.do()["outcome"], "updated")

    def test_going_back_and_changing_ones_mind(self):
        op = self.back()
        self.assertEqual((op["outcome"], op["detail"]), ("restored", "web runs 1.2.3 again, with the data it had then."))
        self.is_old()
        self.assertEqual([(s["id"], s["tag"]) for s in saves.listed(self.host, every(self.host)[0], "web")], [("b" * 10, "1.2.4"), (OP, "1.2.3")])
        (self.data / "file").write_text("old data")
        self.assertEqual(self.back(op="c" * 10, save="b" * 10)["outcome"], "restored")
        self.is_new()

    def test_a_version_that_does_not_come_back_well(self):
        self.host.images[self.old]["restarts"] = 1
        self.assertEqual(self.back()["outcome"], "rolled-back")
        self.is_new()

    def test_what_can_not_be_offered(self):
        folder, offered = self.host.saves / OP, lambda: [s["id"] for s in saves.listed(self.host, every(self.host)[0], "web")]
        self.assertEqual(offered(), [OP])
        self.assertEqual(saves.listed(self.host, every(self.host)[0], "other"), [])
        for name in ("manifest.json", "0.tar"):
            (folder / name).rename(folder / "away")
            self.assertEqual(offered(), [], name)
            (folder / "away").rename(folder / name)
        self.host.run(["docker", "image", "rm", f"oci-console/web:{OP}"])
        self.assertEqual(offered(), [])

    def test_a_damaged_save_changes_nothing(self):
        op, tar = self.ask_back(), self.host.saves / OP / "0.tar"
        raw = bytearray(tar.read_bytes())
        raw[600] ^= 1
        tar.write_bytes(raw)
        self.host.calls.clear()
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched")
        self.assertIn("is damaged", op["detail"])
        self.assertFalse([c for c in self.host.calls if c[:2] == ["docker", "stop"]], "it was never off")
        self.is_new()

    def test_other_settings_since_then(self):
        text = self.file.read_text()
        for change in (("8080:80", "8081:80"), ("/data\"", "/other\"")):
            self.file = self.host.project("tools", text.replace(*change))
            chosen = saves.listed(self.host, every(self.host)[0], "web")[0]["manifest"]
            seen = look(self.host, "web", chosen=chosen)
            self.assertEqual([p["message"] for p in seen["problems"]], ["The settings of tools changed since that version. Go back to it by hand."], change)

    def test_a_file_made_inside_after_the_review(self):
        op = self.ask_back()
        self.host.named("web")["Diff"] = ["A /late"]
        Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched")
        self.is_new()


class Others(Updating):
    """Somebody else does something at the same time, or left something there."""

    def on(self, match, act, op=None):
        """Do it once, just before the first command that matches."""
        op = op or self.ask()
        def late(args):
            if match(args):
                self.host.on_command = None
                act()
        self.host.on_command = late
        Engine(self.host, op).work()
        self.host.on_command = None
        return op

    def test_the_compose_file_is_edited_during_the_download(self):
        mine = self.text.replace("/data/web:", "/data/different:")
        op = self.on(lambda a: a[:2] == ["docker", "pull"], lambda: self.file.write_text(mine))
        self.assertEqual((op["outcome"], op["detail"]), ("untouched", "The Compose file of tools was edited during the operation."))
        self.assertEqual((self.file.read_text(), self.picture(), self.host.named("web")["State"]["Running"], self.host.named("web")["Image"]), (mine, self.before, True, self.old))
        self.assertFalse([c for c in self.host.calls if c[:2] == ["docker", "stop"]], "it was never off")

    def test_it_does_not_begin_while_a_container_is_being_switched(self):
        op = self.ask()
        with self.host.reserved(shared=True):
            Engine(self.host, op).work()
        self.assertEqual(op["outcome"], "untouched")
        self.assertIn("are changing right now", op["detail"])
        self.is_old()

    def test_the_compose_file_is_edited_while_the_data_is_saved(self):
        op = self.on(lambda a: a[0] == "tar", lambda: self.file.write_text(self.text + "# mine\n"))
        self.assertEqual(op["outcome"], "untouched")
        self.text += "# mine\n"
        self.is_old()

    def test_the_new_version_must_get_the_same_folders(self):
        up = self.host.up
        def elsewhere(*args, **more):
            up(*args, **more)
            if self.host.named("web")["Image"] == self.new:
                self.host.named("web")["Mounts"][0]["Source"] = str(self.root)
        self.host.up = elsewhere
        op = self.do()
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.assertIn("did not get the same folders", op["detail"])
        self.is_old()

    def again(self):
        self.host.project("tools", self.file.read_text())
        self.other = self.host.named("web")["Id"]

    def test_a_container_that_somebody_else_made_is_not_stopped(self):
        for match in (lambda a: a[:2] == ["docker", "update"], lambda a: a[:2] == ["docker", "stop"]):
            self.doCleanups()
            self.setUp()
            op = self.on(match, self.again)
            web = self.host.named("web")
            self.assertEqual((op["outcome"], web["Id"], web["State"]["Running"]), ("untouched", self.other, True))

    def test_nor_removed_when_going_back(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.on(lambda a: a[:3] == ["docker", "image", "inspect"] and "oci-console/" in a[3], self.again)
        web = self.host.named("web")
        self.assertEqual((op["outcome"], web["Id"], web["State"]["Running"]), ("needs-attention", self.other, True))
        self.assertIn("Something made web again during the operation.", op["detail"])

    def test_a_file_written_after_a_cut_in_what_was_set_aside(self):
        self.host.images[self.new]["restarts"] = 1
        aside, rename = self.data.parent / f"web.oci-console-{OP}", self.host.rename
        def cut(old, new):
            rename(old, new)
            if str(new) == str(aside):
                raise Cut
        self.host.rename = cut
        with self.assertRaises(Cut):
            Engine(self.host, self.ask()).work()
        self.host.rename = rename
        (aside / "unique").write_text("x")
        op = Operation.load(self.host, OP)
        Engine(self.host, op).work()
        self.assertEqual((op["outcome"], op.public()["kept"]), ("rolled-back", [str(aside)]))
        self.host.images[self.new]["restarts"] = 0
        self.assertEqual(self.do(op="b" * 10)["outcome"], "updated")
        self.assertEqual((aside / "unique").read_text(), "x")

    def test_what_looks_like_ours_is_not_removed(self):
        self.host.images[self.new]["restarts"] = 1
        theirs = [self.data.parent / f"web.oci-console-{OP}.new", self.data.parent / f"web.oci-console-{OP}.0123456789abcdef.new", self.file.parent / f".compose.yaml.oci-console-{'z' * 10}"]
        for path in theirs[:2]:
            path.mkdir()
            (path / "mine").write_text("x")
        theirs[2].write_text("x")
        self.assertEqual(self.do()["outcome"], "rolled-back")
        self.assertEqual([p.exists() for p in (theirs[0] / "mine", theirs[1] / "mine", theirs[2])], [True] * 3)

    def test_a_copy_of_ours_that_somebody_replaced_is_not_removed(self):
        op = self.ask()
        path = saves.claim(self.host, op, str(self.root / "x.oci-console-1"))
        os.rename(path, path + ".away")
        os.mkdir(path)
        with self.assertRaises(saves.Unsafe):
            saves.drop(self.host, op, path)
        os.rmdir(path)
        os.rename(path + ".away", path)
        self.host.mounted[path + "/disk"] = "ext4"
        with self.assertRaises(saves.Unsafe):
            saves.drop(self.host, op, path)
        del self.host.mounted[path + "/disk"]
        saves.drop(self.host, op, path)
        self.assertEqual((os.path.exists(path), op["temps"]), (False, {}))

    def test_two_requests_with_the_same_id_at_once(self):
        request, seen = self.ask(op="c" * 10)["request"], []
        point = self.host.point
        def second(halfway=None):
            self.host.point = point
            try:
                Operation.create(self.host, OP, "update", "web", "9", {**request, "tag": "9"})
            except Busy:
                seen.append("busy")
        self.host.point = second
        Operation.create(self.host, OP, "update", "web", "1.2.4", request)
        self.assertEqual((seen, Operation.load(self.host, OP)["tag"]), (["busy"], "1.2.4"))

    def test_with_a_damaged_save_the_app_is_not_removed(self):
        self.host.images[self.new]["restarts"] = 1
        for name in ("0.tar", "compose/0.before"):
            self.doCleanups()
            self.setUp()
            self.host.images[self.new]["restarts"] = 1
            def damage():
                path = self.host.saves / OP / name
                raw = bytearray(path.read_bytes())
                raw[20] ^= 1
                path.write_bytes(raw)
            op = self.on(lambda a: a[:2] == ["docker", "compose"] and "up" in a, damage)
            self.assertEqual((op["outcome"], self.host.named("web")["Image"], self.picture()["file"]), ("needs-attention", self.new, "new data"), name)
            self.assertIn("is damaged", op["detail"])

    def test_each_replica_stays_as_it_was(self):
        self.host.items.clear()
        self.file = self.host.project("tools", self.TEXT.replace("container_name: web", "scale: 2").replace('    ports: ["8080:80"]\n', ""))
        self.host.stop(self.host.named("tools-web-2"))
        for bad, version in ((1, self.old), (0, self.new)):
            self.host.images[self.new]["restarts"] = bad
            op = self.do(op="ab"[bad] * 10, name="tools-web-1")
            self.assertEqual(op["outcome"], "rolled-back" if bad else "updated", op["detail"])
            for n, on in (("1", True), ("2", False)):
                item = self.host.named(f"tools-web-{n}")
                self.assertEqual((item["Image"], item["State"]["Running"]), (version, on))

    def test_one_made_by_somebody_else_at_the_very_moment_is_not_ours(self):
        """The same image and the same settings, just before Compose looks."""
        self.host.images[self.new]["restarts"] = 1
        op = self.on(lambda a: a[:2] == ["docker", "compose"] and "--no-start" in a, self.again)
        self.assertEqual((op["outcome"], self.host.named("web")["Id"]), ("needs-attention", self.other))
        self.assertNotIn(self.other, op["made"])

    def test_the_label_alone_does_not_make_it_ours(self):
        """Portainer makes a container again with all of its labels, running or not yet."""
        for state in ("running", "created"):
            self.doCleanups()
            self.setUp()
            self.host.images[self.new]["restarts"] = 1
            def copied():
                labels = self.host.named("web")["Config"]["Labels"]
                self.again()
                self.host.named("web")["Config"]["Labels"] = labels
                self.host.named("web")["State"].update(Status=state, Running=state == "running")
            op = self.on(lambda a: a[:3] == ["docker", "image", "inspect"] and "oci-console/" in a[3], copied)
            self.assertEqual((op["outcome"], self.host.named("web")["Id"], self.host.named("web")["State"]["Status"]), ("needs-attention", self.other, state))

    def test_one_that_appears_before_the_start_is_not_started(self):
        def swapped():
            self.again()
            self.host.named("web")["State"].update(Status="exited", Running=False)
        op = self.on(lambda a: a[:2] == ["docker", "compose"] and "-d" in a, swapped)
        self.assertEqual((op["outcome"], self.host.named("web")["Id"], self.host.named("web")["State"]["Running"]), ("needs-attention", self.other, False))

    def neighbour(self, folder=None):
        """Another app begins to use the folder, and writes there."""
        self.host.project("other", f"""services:
  other:
    image: a/web:1.2.3
    container_name: other
    volumes: ["{folder or self.data}:/shared"]
""")
        (self.data / "theirs").write_text("x")

    def watcher(self):
        self.host.image("9", "b/watch")
        item = self.host.alone("watch", "b/watch")
        item["Mounts"] = [{"Type": "bind", "Source": "/", "Destination": "/host", "RW": False}]
        item["State"].update(Running=True, Status="running", Pid=77)

    def test_beside_one_that_watches_the_whole_host_the_data_is_saved_and_comes_back(self):
        self.watcher()
        self.assertEqual(self.do()["outcome"], "updated")
        self.assertNotEqual(self.picture(), self.before)
        op = self.back()
        self.assertEqual((op["outcome"], self.picture(), op.public()["kept"]), ("restored", self.before, []), op["detail"])

    def test_beside_one_that_watches_the_whole_host_a_version_that_fails_goes_back(self):
        self.watcher()
        self.host.images[self.new]["restarts"] = 1
        op = self.do()
        self.assertEqual((op["outcome"], self.picture(), op.public()["kept"]), ("rolled-back", self.before, []), op["detail"])

    def test_another_app_begins_to_use_the_data(self):
        self.host.images[self.new]["restarts"] = 1
        op = self.on(lambda a: a[:2] == ["docker", "compose"] and "-d" in a, self.neighbour)
        self.assertEqual((op["outcome"], (self.data / "theirs").read_text()), ("needs-attention", "x"))
        self.assertIn("other began to use", op["detail"])
        self.assertIn(" on. None of its data" if self.host.named("web")["State"]["Running"] else "Off now: web.", op["detail"])
        self.assertTrue(self.host.named("other")["State"]["Running"])
        self.assertEqual(self.host.named("web")["Image"], self.new, "nothing was removed")

    def test_another_app_begins_to_use_the_data_once_the_containers_are_gone(self):
        self.host.images[self.new]["restarts"] = 1
        rm = []
        def second(args):
            if args[:2] == ["docker", "rm"]:
                rm.append(args)
            return len(rm) == 2 and args[0] == "tar"
        op = self.on(second, self.neighbour)
        self.assertEqual((op["outcome"], (self.data / "theirs").read_text(), op["aside"]), ("needs-attention", "x", []))
        self.assertIn("web is off, and its containers have to be made again. None of its data was deleted.", op["detail"])

    def test_one_that_somebody_runs_by_hand_over_the_data(self):
        """docker compose run: of the same service, but not one of the app."""
        self.host.images[self.new]["restarts"] = 1
        def by_hand():
            self.neighbour()
            labels = self.host.named("other")["Config"]["Labels"]
            labels.update({k: v for k, v in self.host.named("web")["Config"]["Labels"].items() if k.startswith("com.docker.compose.")}, **{"com.docker.compose.oneoff": "True"})
        op = self.on(lambda a: a[:2] == ["docker", "stop"] and self.host.named("web")["Image"] == self.new, by_hand)
        self.assertEqual((op["outcome"], (self.data / "theirs").read_text()), ("needs-attention", "x"), op["detail"])

    def test_another_app_begins_to_use_the_data_before_going_back_to_a_save(self):
        self.assertEqual(self.do()["outcome"], "updated")
        op = self.on(lambda a: a[:2] == ["docker", "tag"] and a[2] == self.old, lambda: self.neighbour(self.data.parent), op=self.ask_back())
        web = self.host.named("web")
        self.assertEqual((op["outcome"], (self.data / "theirs").read_text(), web["Image"], web["State"]["Running"]), ("rolled-back", "x", self.new, True), op["detail"])

    def test_the_label_that_was_open_in_a_cut(self):
        op = self.ask()
        op.put(making=["open"], plan={"services": []})
        web = self.host.named("web")
        for label, status, ours in (("open", "created", True), ("open", "running", False), ("used", "created", False)):
            web["Config"]["Labels"][LABEL], web["State"]["Status"] = label, status
            self.assertEqual(Engine(self.host, op).is_ours(next(c for c in containers(self.host) if c.name == "web")), ours)

    def test_what_was_set_aside_is_kept_if_another_app_uses_the_folder(self):
        self.host.images[self.new]["restarts"] = 1
        rename = self.host.rename
        def late(old, new):
            rename(old, new)
            if str(new) == str(self.data):  # after the last look
                self.neighbour()
        self.host.rename = late
        op = self.do()
        self.assertEqual((op["outcome"], len(op.public()["kept"])), ("rolled-back", 1), op["detail"])

    def replace(self):
        os.rename(self.data, self.root / "away")
        self.data.mkdir()

    def test_the_folder_is_replaced_during_the_download(self):
        op = self.on(lambda a: a[:2] == ["docker", "pull"], self.replace)
        web = self.host.named("web")
        self.assertEqual((op["outcome"], web["Image"], web["State"]["Running"], self.file.read_text()), ("untouched", self.old, True, self.text))
        self.assertIn(f"{self.data} was replaced", op["detail"])
        self.assertFalse([c for c in self.host.calls if c[:2] == ["docker", "stop"]], "it was never off")

    def test_the_folder_is_replaced_while_the_app_is_off(self):
        for match in (lambda a: a[:2] == ["docker", "stop"], lambda a: a[0] == "tar", lambda a: a[:3] == ["docker", "tag", self.new]):
            self.doCleanups()
            self.setUp()
            op = self.on(match, self.replace)
            web = self.host.named("web")
            self.assertEqual((op["outcome"], web["Image"], web["State"]["Running"], self.file.read_text(), list(self.data.iterdir())), ("needs-attention", self.old, False, self.text, []))
            self.assertIn("was not started over it", op["detail"])
            self.assertEqual((self.root / "away" / "file").read_text(), "old data")

    def test_the_folder_is_replaced_when_the_new_version_starts(self):
        op = self.on(lambda a: a[:2] == ["docker", "compose"] and "--no-start" in a, lambda: (self.replace(), (self.data / "theirs").write_text("x")))
        self.assertEqual(op["outcome"], "rolled-back", op["detail"])
        self.is_old()
        kept = op.public()["kept"]
        self.assertEqual(len(kept), 1, "what somebody put there is not thrown away")
        self.assertTrue(os.path.exists(kept[0] + "/theirs"))
        self.host.images[self.new]["start"] = self.newer
        self.assertEqual(self.do(op="c" * 10)["outcome"], "updated")
        self.assertTrue(os.path.exists(kept[0] + "/theirs"))

    def test_the_container_does_not_see_the_folder_of_the_host(self):
        self.host.is_same = lambda pid, target, source: self.host.named("web")["Image"] != self.new
        self.assertEqual(self.do()["outcome"], "rolled-back")
        self.is_old()

    def test_files_that_appear_after_the_review_are_not_lost(self):
        for match in (lambda a: a[:2] == ["docker", "pull"], lambda a: a[0] == "tar", lambda a: a[:3] == ["docker", "tag", self.new]):
            self.doCleanups()
            self.setUp()
            web = self.host.named("web")
            op = self.on(match, lambda: web["Diff"].append("A /late"))
            self.assertEqual((op["outcome"], self.host.named("web") is web, web["State"]["Running"]), ("rolled-back" if "writing" in [e["step"] for e in op.events()] else "untouched", True, True), op["detail"])
            self.assertIn("Review it again", op["detail"])
            self.is_old()

    def test_a_folder_with_another_date_is_not_a_change_on_or_off(self):
        self.host.named("web")["Diff"].append("C /srv")
        self.host.folders.add("/srv")
        self.assertEqual(self.do()["outcome"], "updated")

    def test_that_folder_becomes_a_file(self):
        for kind in "AC":
            self.doCleanups()
            self.setUp()
            web = self.host.named("web")
            web["Diff"].append("C /srv")
            self.host.folders.add("/srv")
            def changed():
                self.host.folders.clear()
                web["Diff"][-1] = f"{kind} /srv"
            op = self.on(lambda a: a[:2] == ["docker", "pull"], changed)
            self.assertEqual((op["outcome"], self.host.named("web") is web), ("untouched", True))

    def test_the_compose_file_is_edited_at_the_very_moment(self):
        exchange = self.host.exchange
        def late(one, other):
            if str(other) == str(self.file):
                self.host.exchange = exchange
                self.file.write_text("mine")
            exchange(one, other)
        self.host.exchange = late
        op = self.do()
        self.assertEqual((op["outcome"], self.file.read_text()), ("needs-attention", "mine"))
        web = self.host.named("web")
        self.assertEqual((web["Image"], web["State"]["Running"], self.picture()), (self.old, True, self.before), "the app is not left down")

    def test_something_appears_where_the_data_goes_back(self):
        self.host.images[self.new]["restarts"] = 1
        rename = self.host.rename
        def late(old, new):
            if str(new) == str(self.data):
                self.data.mkdir()
            rename(old, new)
        self.host.rename = late
        op = self.do()
        self.assertEqual((op["outcome"], os.listdir(self.data)), ("needs-attention", []))
        self.assertIn("again during the operation", op["detail"])
        self.assertEqual(len(op.public()["kept"]), 1)

    def test_a_disk_that_cannot_exchange_files(self):
        def cannot(one, other):
            raise OSError(22, "Invalid argument")
        self.host.exchange = cannot
        op = self.do()
        self.assertEqual(op["outcome"], "untouched")
        self.assertIn("cannot change files safely", op["detail"])
        self.assertEqual([c for c in self.host.calls if c[:2] == ["docker", "stop"]], [])
        self.is_old()
