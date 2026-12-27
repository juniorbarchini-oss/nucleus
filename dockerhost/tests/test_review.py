import io
import json
import os
from pathlib import Path

from oci_docker.cli import main
from oci_docker.review import GIB, Refused, containers, full, is_major, left_out, review, users

from .fake_docker import Scene, sha

LOOKS = {("docker", "ps"), ("docker", "container"), ("docker", "diff"), ("docker", "compose"), ("findmnt", "-J"), ("du", "-sxB1")}


class Review(Scene):
    def look(self, tag="1.2.4", name="web"):
        self.host.calls.clear()
        answer = review(self.host, name, tag, sha("b"))
        self.assertLessEqual({tuple(c[:2]) for c in self.host.calls}, LOOKS)
        return answer

    def codes(self, *args, **more):
        return [p["code"] for p in self.look(*args, **more)["problems"]]

    def text(self, code, **more):
        return next(p["message"] for p in self.look(**more)["problems"] if p["code"] == code)

    def again(self, **changes):
        text = self.TEXT
        for old, new in changes.values():
            self.assertIn(old, text)
            text = text.replace(old, new)
        self.file = self.host.project("tools", text)

    def test_an_app_that_can_be_updated(self):
        seen = self.look()
        self.assertEqual(seen["problems"], [])
        self.assertEqual(seen["to"], {"ref": "a/web:1.2.4", "tag": "1.2.4", "digest": sha("b")})
        self.assertEqual([(s["service"], s["container"], s["image_id"], s["restart"]) for s in seen["services"]], [("web", "web", self.old, "unless-stopped")])
        self.assertEqual(seen["saved"], [{"source": str(self.data), "target": "/data", "bytes": 8}])
        self.assertEqual((seen["outside"], seen["changed"], seen["ports"]), ([], [], [8080]))
        self.assertEqual(seen["needs"], 9 + GIB + 8)  # the save, some room, and once more to go back
        self.assertNotIn("secret", json.dumps(seen))

    def test_the_mark_changes_with_anything_that_matters(self):
        first = self.look()["revision"]
        self.assertEqual(self.look()["revision"], first)
        marks = {first, self.look("1.2.5")["revision"]}
        self.host.named("web")["Diff"] = ["A /new"]
        marks.add(self.look()["revision"])
        self.file.write_text(self.file.read_text() + "# one more line\n")
        marks.add(self.look()["revision"])
        self.host.mounted[str(self.data)] = "ext4"
        marks.add(self.look()["revision"])
        self.host.named("web")["Id"] = "f" * 64
        marks.add(self.look()["revision"])
        self.assertEqual(len(marks), 6)

    def test_requests_that_make_no_sense(self):
        for name, tag, digest in (("../x", "1", sha("b")), ("web", "a b", sha("b")), ("web", "1", "sha256:x"), ("none", "1", sha("b"))):
            with self.subTest(name), self.assertRaises(Refused):
                review(self.host, name, tag, digest)

    def test_a_moving_tag_keeps_the_file(self):
        self.host.image("3", "a/web:latest", "a/web")
        for ref in ("a/web:latest", "a/web"):
            self.again(image=("a/web:1.2.3", ref))
            seen = self.look("latest")
            self.assertEqual((seen["problems"], seen["to"]["ref"]), ([], ref))

    def test_without_compose_or_its_file(self):
        self.host.alone("lonely", "a/web:1.2.3")
        self.assertEqual(self.codes(name="lonely"), ["no-compose"])
        self.file.unlink()
        self.assertIn("compose-away", self.codes())
        self.assertIn("created in Portainer", self.text("compose-away"))

    def test_a_file_with_changes_that_do_not_run_yet(self):
        text = self.file.read_text()
        self.file.write_text(text.replace("unless-stopped", "always"))
        self.assertEqual(self.codes(), ["compose-differs"])
        self.file.write_text(text.replace("1.2.3", "1.2.9"))
        self.assertEqual(self.codes(), ["compose-differs"])
        self.file.write_text("services: [")
        self.assertEqual(self.codes(), ["compose-differs"])

    def test_the_same_image_runs_as_several_services(self):
        self.host.project("tools", self.TEXT + "  worker:\n    image: a/web:1.2.3\n    container_name: worker\n")
        self.assertEqual([s["service"] for s in self.look()["services"]], ["web", "worker"])
        self.assertEqual(self.codes(), [])
        self.host.image("3", "a/web:1.2.2")
        self.host.named("worker")["Image"] = sha("3")
        self.assertIn("mixed", self.codes())
        self.assertIn("web, worker run different builds of docker.io/a/web", self.text("mixed"))

    def test_a_tag_that_others_use(self):
        self.host.alone("other", "docker.io/a/web:1.2.3")
        self.assertEqual(self.codes(), ["shared-tag"])
        self.assertTrue(self.text("shared-tag").startswith("other also use a/web:1.2.3"))
        self.host.stop(self.host.named("other"))
        self.assertEqual(self.codes(), ["shared-tag"], "one that is off counts too")
        self.host.image("4", "a/web:1.2.4")
        self.host.named("other")["Config"]["Image"] = "a/web:1.2.4"
        self.assertEqual(self.codes(), ["shared-tag"], "the tag it would take, too")

    OTHER = "services:\n  web:\n    image: a/web:1.2.3\n    container_name: stats\n    volumes: [\"ROOT/data/stats:/data\"]\n"

    def test_other_projects_with_the_same_image_go_together(self):
        self.host.project("stats", self.OTHER)
        for name in ("web", "stats"):
            seen = self.look(name=name)
            self.assertEqual(seen["problems"], [])
            self.assertEqual([(s["project"], s["service"], s["container"]) for s in seen["services"]], [("stats", "web", "stats"), ("tools", "web", "web")])
            self.assertEqual([i["source"] for i in seen["saved"]], [str(self.root / "data" / "stats"), str(self.data)])

    def test_another_project_that_cannot_go_along(self):
        file = self.host.project("stats", self.OTHER)
        file.write_text(self.OTHER.replace("ROOT", str(self.root)) + "    restart: always\n")
        self.assertEqual(self.codes(), ["compose-differs"])
        self.assertIn("file of stats has changes", self.text("compose-differs"))
        file.unlink()
        self.assertEqual(self.codes(), ["shared-tag"])
        self.host.project("stats", self.OTHER)
        self.host.image("3", "a/web:1.2.2")
        self.host.named("stats")["Image"] = sha("3")
        self.assertEqual(self.codes(), ["shared-tag"], "it runs another build")
        self.host.image("6", "postgres:14")
        self.host.program = "postgres"
        self.files(self.root / "data" / "db")
        self.host.project("stats", self.OTHER + "  db:\n    image: postgres:14\n    container_name: db\n    volumes: [\"ROOT/data/db:/data\"]\n")
        self.assertEqual(self.codes(), [], "each project with its own database")

    def test_two_projects_made_from_one_file(self):
        flags = ["--project-directory", str(self.file.parent), "-p", "twin", "-f", str(self.file)]
        self.file.write_text(self.file.read_text().replace("container_name: web", "container_name: twin"))
        (self.root / "link").symlink_to(self.file.parent)
        for path in (self.file, self.root / "link" / self.file.name):
            self.file.write_text(self.file.read_text().replace("container_name: web", "container_name: twin"))
            self.host.up([*flags[:-1], str(path)], [])
            self.file.write_text(self.file.read_text().replace("container_name: twin", "container_name: web"))
            self.assertEqual(self.codes(), ["shared-tag"])

    def test_versions_that_need_a_person(self):
        self.assertEqual(self.codes("2.0.0"), ["major"])
        for other in ("latest", "1.2.4-alpine", "v1.2.4", "1.3"):
            self.assertEqual(self.codes(other), ["by-hand"], other)
        self.again(image=("image: a/web:1.2.3 ", "image: &v a/web:1.2.3 "))
        self.assertEqual(self.codes(), ["by-hand"])
        self.host.image("5", "a/web:1.2.3@" + sha("a"))
        self.again(image=("a/web:1.2.3", "a/web:1.2.3@" + sha("a")))
        self.assertIn("by-hand", self.codes("1.2.3"))
        for old, new, major in (("1.9", "2.0", True), ("v1.9.1", "v1.10.0", False), ("2026.12.0", "2027.1.0", False), ("17", "18", True), ("2026", "2027", True)):
            self.assertEqual(is_major(old, new), major, f"{old} {new}")

    DB = "  db:\n    image: ghcr.io/x/postgres:14\n    container_name: db\n    volumes: [\"ROOT/data/db:/data\"]\n"

    def files(self, folder):
        """What the folder of a PostgreSQL has."""
        for name in ("PG_VERSION", "global/pg_control", "pg_wal/1"):
            (folder / name).parent.mkdir(parents=True, exist_ok=True)
            (folder / name).write_text("x")

    def beside(self, *replace, text=""):
        """The app with a database, and what an update of it says."""
        self.host.items.clear()
        self.host.program = "postgres"
        self.files(self.root / "data" / "db")
        self.host.project("tools", self.TEXT + (self.DB.replace(*replace) if replace else self.DB) + text)
        seen = self.look()
        return [p["code"] for p in seen["problems"]], " ".join(p["message"] for p in seen["problems"]), seen

    def test_a_database_beside_the_app_goes_along(self):
        self.host.image("6", "ghcr.io/x/postgres:14", "mongo:7")
        codes, _, seen = self.beside()
        self.assertEqual(codes, [])
        self.assertEqual([h["container"] for h in seen["helpers"]], ["db"])
        self.assertEqual([i["target"] for i in seen["saved"]], ["/data", "/data"])
        self.assertEqual([p["code"] for p in self.look("15", name="db")["problems"]], ["major", "database"])

    def test_databases_that_cannot_go_along(self):
        self.host.image("6", "ghcr.io/x/postgres:14", "mongo:7")
        self.again(env=("    restart: unless", "    environment: [DB_HOST]\n    restart: unless"))
        self.assertEqual(self.codes(), ["database"])
        self.assertIn("not one of the services of tools", self.text("database"))
        self.assertIn("cannot be saved from here yet", self.beside("ghcr.io/x/postgres:14", "mongo:7")[1])
        self.beside()
        self.host.stop(self.host.named("db"))
        self.assertIn("db is off", self.text("database"))
        self.beside()
        self.host.sizes[str(self.root / "data" / "db")] = 6 * GIB
        self.assertIn("larger than 5 GiB", self.text("database"))
        self.host.sizes.clear()
        for inside in ("/", "/elsewhere"):
            self.host.inside["db"] = inside
            self.assertIn("cannot be told where", self.text("database"), "its data is in the container")
        self.host.inside["db"] = "/data/18/main"
        (self.root / "data" / "db" / "18" / "main" / "pg_tblspc").mkdir(parents=True)
        self.assertIn("cannot be told where", self.text("database"), "the folder is not the one of a database")
        self.files(self.root / "data" / "db" / "18" / "main")
        self.assertEqual(self.codes(), [])
        self.host.program = "sh"
        self.assertIn("cannot be told where", self.text("database"), "a script says nothing of where the data is")
        self.host.program = "postgres"
        (self.root / "data" / "db" / "18" / "main" / "pg_tblspc" / "1").symlink_to("/mnt")
        self.assertIn("cannot be told where", self.text("database"), "a part of it is elsewhere")
        (self.root / "data" / "db" / "18" / "main" / "pg_tblspc" / "1").unlink()
        (self.root / "wal").mkdir()
        mounts = self.host.named("db")["Mounts"]
        mounts.append({"Type": "bind", "Source": str(self.root / "wal"), "Destination": "/data/18/main/pg_wal", "RW": True})
        self.assertIn("cannot be told where", self.text("database"), "its log is mounted from another folder")
        mounts.pop()
        self.assertNotIn("database", self.codes())
        self.assertIn("cannot be told where", self.beside('volumes: ["ROOT/data/db:/data"]', "restart: always")[1])
        self.assertIn("from outside tools", self.beside("container_name: db", 'container_name: db\n    ports: ["5432:5432"]')[1])
        self.beside()
        web = self.host.named("web")
        for value, codes in (("db", []), ("db:5432", []), ("192.168.1.9", ["database"]), ("", [])):
            web["Config"]["Env"] = [f"DB_HOST={value}"]
            self.assertEqual(self.codes(), codes, value)
        web["Config"]["Env"] = ["DATABASE_URL=postgres://me:secret@far.example:5432/x"]
        self.assertIn("not the one of tools", self.text("database"))
        self.assertNotIn("secret", self.text("database"))
        web["Config"]["Env"] = []
        self.host.named("db")["NetworkSettings"]["Networks"] = {"host": {}}
        self.assertIn("from outside tools", self.text("database"))
        for item in (self.host.named("db"), self.host.alone("other", "ghcr.io/x/postgres:14")):
            item["NetworkSettings"]["Networks"] = {"bridge": {}}
        self.assertIn("other can also use the database", self.text("database"))

    def test_redis_beside_a_database(self):
        self.host.image("6", "postgres:14")
        self.host.image("7", "redis:7.2-alpine", "redis@" + sha("7"))
        self.host.program = "postgres"
        self.files(self.root / "data" / "db")
        self.host.project("tools", self.TEXT + "  db:\n    image: postgres:14\n    container_name: db\n    volumes: [\"ROOT/data/db:/data\"]\n  cache:\n    image: redis:7.2-alpine\n    container_name: cache\n")
        self.assertEqual([p["code"] for p in self.look("7.4-alpine", name="cache")["problems"]], [])
        self.assertEqual([p["code"] for p in self.look("8.0-alpine", name="cache")["problems"]], ["major"])
        self.assertEqual(self.codes(), [], "the app itself takes it along")

    def test_a_volume_without_a_name(self):
        name = "c" * 64
        self.again(volume=("ROOT/data/web:/data", f"{name}:/cache"))
        (self.root / "volumes" / name / "x").write_text("x")
        self.assertEqual(self.codes(), [], "it goes to the new container")
        self.assertEqual([i["target"] for i in self.look()["saved"]], ["/cache"])

    def test_a_volume_with_another_real_name(self):
        named = ("ROOT/data/web:/data", "data:/data")
        self.again(volume=named)
        self.assertEqual(self.codes(), [])
        self.file.write_text(self.file.read_text() + "volumes: {data: {name: another}}\n")
        self.assertEqual(self.codes(), ["compose-differs"])
        self.host.project("tools", self.file.read_text())
        self.assertEqual(self.codes(), [])

    def test_a_folder_that_is_not_there_any_more(self):
        self.host.replaced = {str(self.data)}
        self.assertEqual(self.codes(), ["folder-away"])
        self.host.replaced = set()
        self.data.rename(self.root / "data" / "moved")
        self.assertEqual(self.text("folder-away"), f"web writes in /data, but {self.data} is not on this host any more.")

    def test_only_an_inventory_of_the_volumes_is_no_other_user(self):
        docker, mounted = "/var/lib/docker/volumes", {"/": "ext4"}
        for source, other, reason in ((f"{docker}/a/_data", docker, None), (f"{docker}/a/_data", "/var/lib/docker", None), (f"{docker}/a/_data", "/var/lib", "shared"),
                                      ("/var/lib/myapp", "/var/lib", "shared"), (f"{docker}/a/_data", f"{docker}/a/_data/x", "shared")):
            self.assertEqual(left_out(source, mounted, {other}), reason, f"{source} {other}")

    def test_one_that_only_watches_the_whole_host_is_no_other_user(self):
        self.host.image("8", "b/other")
        other = self.host.alone("other", "b/other")
        def root(**more):
            return {"Type": "bind", "Source": "/", "Destination": "/host", "RW": False, **more}
        def left():
            told = [i["reason"] for i in self.look()["outside"] if i["source"] == str(self.data)]
            self.assertEqual(users(self.host, str(self.data), [c for c in containers(self.host) if c.name == "other"]), ["other"] if told == ["shared"] else [])
            return told
        here = str(self.data)
        for mounts, reason in (([root()], []), ([root(RW=True)], ["shared"]), ([root(RW=None)], ["shared"]), ([root(Type="volume")], ["shared"]),
                               ([root(Source=here)], ["shared"]), ([root(Source=os.path.dirname(here))], ["shared"]), ([root(Source=here + "/in")], ["shared"]),
                               ([root(), root(Source=here, Destination="/x")], ["shared"]), ([root(), root(RW=True, Destination="/y")], ["shared"])):
            other["Mounts"] = mounts
            self.assertEqual(left(), reason, mounts)
        other["Mounts"] = [root()]
        self.assertEqual([i["source"] for i in self.look()["saved"]], [here])
        self.host.mounted["/mnt/x"] = "ext4"  # another disk may be writable under a root that is not
        for more, reason in (({}, []), ({"maj:min": "8:0", "fsroot": "/srv"}, []), ({"maj:min": "8:0", "fsroot": here}, ["shared"]), ({"maj:min": "8:0", "fsroot": here + "/in"}, ["shared"]),
                             ({"maj:min": "8:0", "fsroot": os.path.dirname(here)}, ["shared"]), ({"maj:min": "8:0"}, ["shared"]), ({"fsroot": None}, ["shared"])):
            self.host.again = {"/mnt/x": more}
            self.assertEqual(left(), reason, more)
        self.host.again = {"/": {"fsroot": "/@"}, "/mnt/x": {"maj:min": "8:0", "fsroot": "/@" + here}}  # a system on a part of a Btrfs disk
        self.assertEqual(left(), ["shared"])
        self.host.again["/mnt/x"]["fsroot"] = "/@home"
        self.assertEqual(left(), [])
        del self.host.mounted["/mnt/x"]
        self.host.mounted[os.path.dirname(here)] = "ext4"
        self.assertEqual(left(), ["shared"])

    def test_what_the_one_that_watches_sees_counts_more_than_what_the_host_has_now(self):
        self.host.image("8", "b/other")
        other = self.host.alone("other", "b/other")
        other["Mounts"] = [{"Type": "bind", "Source": "/", "Destination": "/host", "RW": False}]
        def free(path=str(self.data)):
            return not users(self.host, path, [c for c in containers(self.host) if c.name == "other"])
        self.assertTrue(free(), "it is off")
        other["State"].update(Running=True, Pid=77)
        self.assertTrue(free())
        whole = self.host.seen[0]
        for more, answer in (({}, False), ({"vfs-options": "ro,noatime"}, True), ({"maj:min": "9:1"}, True), ({"maj:min": None}, False), ({"fsroot": "/srv"}, True), ({"vfs-options": None}, False)):
            # Taken away from the host since then, but not from the container.
            self.host.seen = [whole, {"target": "/host/mnt/again", "fstype": "ext4", "fsroot": str(self.data), "maj:min": "8:0", "vfs-options": "rw,relatime", **more}]
            self.assertEqual(free(), answer, more)
        self.host.seen = [{**whole, "vfs-options": "rw"}]
        self.assertFalse(free())
        self.host.seen = []
        self.assertFalse(free())
        self.host.seen = [whole]
        other["State"].update(Pid=0)
        self.assertFalse(free(), "it is starting")

    def test_when_the_disks_cannot_be_read_the_one_that_watches_counts(self):
        self.host.image("8", "b/other")
        self.host.alone("other", "b/other")["Mounts"] = [{"Type": "bind", "Source": "/", "Destination": "/host", "RW": False}]
        self.host.mounted = {}
        self.assertEqual(users(self.host, str(self.data), [c for c in containers(self.host) if c.name == "other"]), ["other"])

    def test_a_container_that_lends_its_network(self):
        self.host.image("7", "b/client")
        self.host.alone("client", "b/client", NetworkMode="container:" + self.host.named("web")["Id"])
        self.assertEqual(self.codes(), ["lends-network"])
        self.assertEqual(self.text("lends-network"), "client use the network of web and would lose it.")

    def test_space(self):
        self.host.room = GIB
        self.assertEqual(self.codes(), ["space"])
        self.assertEqual(self.text("space"), "This host needs 1.0 GiB free to save the data first, and has 1.0 GiB.")

    def test_someone_else_is_updating(self):
        self.host.taken = True
        self.assertEqual(self.codes(), ["busy"])

    def test_folders_that_are_not_saved(self):
        extra = {k: self.root / "far" / k for k in ("nfs", "film", "disk", "holder", "both", "slow")}
        for path in extra.values():
            path.mkdir(parents=True)
        (extra["holder"] / "in").mkdir()
        more = ", ".join(f'"{p}:/{k}"' for k, p in extra.items())
        self.again(volume=('"ROOT/data/web:/data"', f'"ROOT/data/web:/data", {more}, "ROOT/data/ro:/ro:ro", "/run/lock:/x", "/etc/ssl:/ssl"'))
        self.host.mounted.update({str(extra["nfs"]): "nfs4", str(extra["disk"]): "ext4", str(extra["holder"] / "in"): "ext4"})
        self.host.sizes.update({str(extra["film"]): 6 * GIB, str(extra["slow"]): None})
        self.host.image("8", "b/other")
        self.host.alone("other", "b/other")["Mounts"] = [{"Type": "bind", "Source": str(extra["both"]), "Destination": "/x", "RW": False},
                                                           {"Type": "bind", "Source": "/var/lib/docker/volumes", "Destination": "/v", "RW": True}]
        seen = self.look()
        self.assertEqual([i["source"] for i in seen["saved"]], [str(self.data)])
        self.assertEqual({Path(i["source"]).name: i["reason"] for i in seen["outside"]},
                         {"nfs": "network", "film": "large", "disk": "mount", "holder": "mount", "both": "shared", "slow": "large", "ssl": "system"})
        self.assertEqual(seen["problems"], [])

    def test_files_changed_inside_the_container(self):
        web = self.host.named("web")
        web["Diff"] = ["C /etc", "C /etc/passwd", "A /data", "C /app", "C /app/keep", "A /app/keep/new", "D /app/gone", "A /tmp/x", "C /var", "C /var/log", "A /var/log/y",
                       "A /app/__pycache__/z.pyc", "A /app/storage/framework/cache/data/8c/f0/x", "A /app/cache/kept", "C /opt", "C /run", "A /root/.cache/q"]
        self.host.folders = {"/opt"}
        self.assertEqual(self.look()["changed"], ["/app/cache/kept", "/app/gone", "/app/keep/new", "/etc/passwd"])

    def test_full_names(self):
        for ref, name in {"redis": ("docker.io/library/redis", "latest", None), "a/b:1": ("docker.io/a/b", "1", None), "h:5000/a": ("h:5000/a", "latest", None),
                          "ghcr.io/a/b:1@" + sha("a"): ("ghcr.io/a/b", "1", sha("a")), "index.docker.io/a/b": ("docker.io/a/b", "latest", None), "docker.io/redis": ("docker.io/library/redis", "latest", None), sha("a"): (None, None, None)}.items():
            self.assertEqual(full(ref), name)

    def test_the_answers_of_the_program(self):
        def ask(*args):
            out = io.StringIO()
            self.assertEqual(main(args, self.host, out), 0)
            return json.loads(out.getvalue())
        self.assertEqual(ask("review", "web", "1.2.4", sha("b"))["problems"], [])
        self.assertEqual(ask("review", "none", "1", sha("b")), {"error": "There is no container none."})
        for bad in ((), ("review",), ("rm", "x")):
            self.assertEqual(ask(*bad), {"error": "The request is not valid."})
