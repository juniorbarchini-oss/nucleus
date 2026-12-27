import json
import os
from pathlib import Path
from unittest import mock

from oci_docker import unused
from oci_docker.host import Busy, Failed, Said
from oci_docker.journal import Operation
from oci_docker.review import Refused

from .fake_docker import Cut, FakeHost, named, sha
from .test_engine import OP, Updating


class Leftovers(FakeHost):
    """It also says what takes room, and removes images and volumes as Docker does."""
    def __init__(self, root):
        super().__init__(root)
        self.loose, self.working, self.refuses = {}, set(), set()

    def docker(self, path):
        if path.startswith("/v1.44/images/json"):
            return [{"Id": i, "RepoTags": sorted(image["tags"])} for i, image in self.images.items()]
        used = [c["Image"] for c in self.items]
        images = [{"Id": i, "RepoTags": sorted(image["tags"]), "RepoDigests": sorted(image["digests"]), "Created": 5, "Size": 100, "SharedSize": 40,
                   "Containers": used.count(i)} for i, image in self.images.items()]
        return {"Images": images, "Volumes": [{"Name": n, "Driver": "local", "CreatedAt": "then", "Labels": None, "Options": None,
                                               "Mountpoint": str(self.root / "volumes" / n), "UsageData": {"RefCount": 0}, **v} for n, v in self.loose.items()]}

    def busy(self, folders):
        return self.working & set(folders)

    def answer(self, args):
        if args[:3] == ["docker", "image", "rm"]:  # the last name takes the image with it
            Leftovers.tell(self, args, 0)
            return ""
        return super().answer(args)

    def tell(self, args, timeout):
        self.calls.append(args)
        if args[-1] in self.refuses:
            raise Said("Docker answered: conflict")
        match args:
            case ["docker", "image", "rm", ref]:
                one = self.id_of(ref)
                self.images[one]["tags"].discard(named(ref))
                if not self.images[one]["tags"] and (ref == one or not self.images[one].get("held")):
                    del self.images[one]
            case ["docker", "volume", "rm", name]:
                del self.loose[name]
            case _:
                super().tell(args, timeout)


class Unused(Updating):
    def make(self):
        return Leftovers(os.path.realpath(self.root))

    def see(self, kind):
        return unused.unused(self.host)[kind]

    def wipe(self, kind, *rows, **changes):
        keys = unused.SHAPE[kind]
        items = [{**{k: r[k] for k in keys}, **changes} for r in rows]
        return unused.remove(self.host, {"kind": kind, "items": items})

    # Images.
    def test_an_image_of_a_stopped_container_is_used(self):
        self.host.stop(self.host.named("web"))
        self.host.image("7", "old:1")
        self.assertNotIn(self.old, [i["id"] for i in self.see("images")])
        self.assertIn(sha("7"), [i["id"] for i in self.see("images")])

    def test_the_image_and_data_kept_by_an_update_say_so_and_go_together(self):
        self.assertEqual(self.do()["outcome"], "updated")
        self.host.items = [c for c in self.host.items if c["Name"] != "/one"]
        row = next(i for i in self.see("images") if i["id"] == self.old)
        self.assertEqual([(k["operation"], k["app"]) for k in row["keeps"]], [(OP, "web")])
        self.assertGreater(row["keeps"][0]["saved"], 0)
        self.assertEqual(self.wipe("images", row, revision="0")["failed"][0]["error"], unused.CHANGED)
        self.assertEqual(self.wipe("images", row)["removed"], [self.old])
        folder = Operation.load(self.host, OP).folder
        self.assertEqual((list(folder.glob("*.tar")), (folder / "manifest.json").exists()), ([], False))
        self.assertEqual(Operation.load(self.host, OP)["outcome"], "updated", "what it did stays written")

    def test_a_name_that_moved_to_another_image_stays(self):
        self.host.image("7", "old:1", "old:2")
        self.host.image("8", "new:1")
        row = next(i for i in self.see("images") if i["id"] == sha("7"))
        was = self.host.tell
        def tell(args, timeout):
            was(args, timeout)
            self.host.images[sha("7")]["tags"].clear()  # right after the first, somebody pulls the second again
            self.host.images[sha("8")]["tags"].add(named("old:2"))
        self.host.tell = tell
        self.assertEqual(self.wipe("images", row)["failed"][0]["error"], unused.CHANGED)
        self.assertIn(named("old:2"), self.host.images[sha("8")]["tags"])

    def test_what_an_operation_keeps_when_its_record_cannot_be_read(self):
        self.host.image("7", "old:1")
        row = next(i for i in self.see("images") if i["id"] == sha("7"))
        folder = self.host.saves / ("c" * 10)
        folder.mkdir(parents=True)
        (folder / "journal.json").write_text("{")
        with self.assertRaisesRegex(Refused, "cannot be read"):
            self.wipe("images", row)

    def test_the_image_of_a_save_is_known_without_its_name(self):
        self.assertEqual(self.do()["outcome"], "updated")
        self.host.items = [c for c in self.host.items if c["Name"] != "/one"]
        self.host.images[self.old]["tags"].clear()
        self.assertEqual([k["operation"] for k in next(i for i in self.see("images") if i["id"] == self.old)["keeps"]], [OP])

    def save(self, *more):
        """A save of two images, of an app that is not here any more."""
        self.host.image("7", "oci-console/app:kkkkkkkkkk")
        self.host.image("8", "oci-console/other:kkkkkkkkkk")
        self.host.image("9", "new:1")
        op = Operation.create(self.host, "k" * 10, "update", "app", "2", {})
        op.put(outcome="updated", backup_tag="oci-console/app:kkkkkkkkkk", more=[{"backup": "oci-console/other:kkkkkkkkkk", "old": sha("8")}])
        (op.folder / "0.tar").write_text("data")
        (op.folder / "manifest.json").write_text(json.dumps({"from": {"image_id": sha("7")}, "more": op["more"]}))
        return op

    def of(self, letter):
        return next(i for i in self.see("images") if i["id"] == sha(letter))

    def test_a_save_of_several_images_is_told_whole_and_a_change_in_any_of_it_stops(self):
        op = self.save()
        row = self.of("7")
        self.assertEqual(row["keeps"][0]["also"], ["oci-console/other:kkkkkkkkkk"])
        for change, back in ((lambda: (op.folder / "0.tar").write_text("other data"), lambda: None), (lambda: self.move("other", "8", "9"), lambda: self.move("other", "9", "8"))):
            change()
            self.assertEqual(self.wipe("images", row)["failed"][0]["error"], unused.CHANGED)
            self.assertTrue((op.folder / "manifest.json").exists())
            back()
            row = self.of("7")
        done = self.wipe("images", self.of("7"), self.of("8"))
        self.assertEqual((done["failed"], len(done["removed"]), sha("9") in self.host.images), ([], 2, True))

    def move(self, name, old, new):
        self.host.images[sha(old)]["tags"].discard(named(f"oci-console/{name}:kkkkkkkkkk"))
        self.host.images[sha(new)]["tags"].add(named(f"oci-console/{name}:kkkkkkkkkk"))

    def test_a_name_of_the_save_that_moved_before_stays_with_its_new_image(self):
        self.save()
        self.move("other", "8", "9")
        self.assertEqual(self.wipe("images", self.of("7"))["failed"], [])
        self.assertIn(named("oci-console/other:kkkkkkkkkk"), self.host.images[sha("9")]["tags"])

    def test_the_save_stays_when_its_image_got_a_container(self):
        op, row = self.save(), self.of("7")
        with mock.patch.object(unused, "look", return_value={"images": [row]}):
            self.host.alone("late", "oci-console/app:kkkkkkkkkk")
            self.assertEqual(self.wipe("images", row)["failed"][0]["error"], unused.GONE)
        self.assertTrue((op.folder / "manifest.json").exists() and (op.folder / "0.tar").exists())

    def test_a_save_that_changes_while_the_one_before_goes(self):
        op = self.save()
        first, row = self.of("9"), self.of("7")
        was = self.host.tell
        def slow(args, timeout):
            was(args, timeout)
            (op.folder / "compose").mkdir(exist_ok=True)
            (op.folder / "compose" / "file").write_text("new")
        self.host.tell = slow
        done = self.wipe("images", first, row)
        self.assertEqual((done["removed"], done["failed"][0]["error"]), ([sha("9")], unused.CHANGED))
        self.assertTrue((op.folder / "0.tar").exists())

    def test_after_one_that_fails_the_next_is_looked_at_again(self):
        op = self.save()
        first, row = self.of("9"), self.of("7")
        def stuck(args, timeout):
            (op.folder / "0.tar").write_text("newer data")
            raise Said("Docker answered: conflict")
        self.host.tell = stuck
        done = self.wipe("images", first, row)
        self.assertEqual((done["removed"], done["failed"][1]["error"]), ([], unused.CHANGED))
        self.assertTrue((op.folder / "0.tar").exists())

    def test_an_image_of_the_same_save_that_has_another_name_is_chosen_again(self):
        self.save()
        self.host.images[sha("8")]["tags"].add(named("mine:1"))
        done = self.wipe("images", self.of("7"), self.of("8"))
        self.assertEqual((done["removed"], done["failed"][0]["error"]), ([sha("7")], unused.CHANGED))
        self.assertEqual(self.wipe("images", self.of("8"))["failed"], [])

    def test_a_name_that_docker_does_not_remove_keeps_what_is_known_of_the_save(self):
        op = self.save()
        was = self.host.answer
        def late(args):
            if args[:3] == ["docker", "image", "rm"] and "other" in args[3]:
                raise Failed(args, "took more than 120 s")
            return was(args)
        self.host.answer = late
        self.assertIn("did not remove oci-console/other", self.wipe("images", self.of("7"))["failed"][0]["error"])
        self.assertTrue((op.folder / "discarded.json").exists())
        del self.host.answer
        self.assertEqual([k["operation"] for k in self.of("8")["keeps"]], [op.id])
        self.assertEqual(self.wipe("images", self.of("8"))["failed"], [])
        self.assertFalse((op.folder / "discarded.json").exists())

    def test_a_cut_while_a_save_goes_still_tells_what_is_left(self):
        op, row = self.save(), self.of("7")
        with mock.patch("oci_docker.saves.shutil.rmtree", side_effect=Cut), self.assertRaises(Cut):
            self.wipe("images", row)
        self.host.images[sha("7")]["tags"].clear()
        self.assertEqual([k["operation"] for k in self.of("7")["keeps"]], [op.id])
        self.assertEqual(self.wipe("images", self.of("7"))["failed"], [])
        self.assertEqual({p.name for p in op.folder.iterdir()} - {"output.log"}, {"journal.json"})

    def test_one_that_fails_does_not_stop_the_others(self):
        for letter, ref in (("7", "old:1"), ("8", "old:2")):
            self.host.image(letter, ref)
        self.host.refuses.add(named("old:1"))
        done = self.wipe("images", *(i for i in self.see("images") if i["id"] in (sha("7"), sha("8"))))
        self.assertEqual((done["removed"], done["failed"]), ([sha("8")], [{"id": sha("7"), "error": "Docker answered: conflict."}]))

    def test_one_without_a_name_and_one_also_held_by_its_digest(self):
        self.host.image("7", "old@" + sha("d"))
        self.host.image("8", "old:1", held=True)
        rows = [i for i in self.see("images") if i["id"] in (sha("7"), sha("8"))]
        self.assertEqual(sorted((r["tags"], r["names"]) for r in rows), [([], ["docker.io/library/old"]), (["docker.io/library/old:1"], [])])
        self.assertEqual(sorted(self.wipe("images", *rows)["removed"]), [sha("7"), sha("8")])
        self.assertFalse({sha("7"), sha("8")} & set(self.host.images))

    def test_an_image_that_got_a_container_or_a_name_meanwhile(self):
        self.host.image("7", "old:1")
        row = next(i for i in self.see("images") if i["id"] == sha("7"))
        self.host.images[sha("7")]["tags"].add(named("old:2"))
        self.assertEqual(self.wipe("images", row)["failed"][0]["error"], unused.CHANGED)
        self.host.alone("late", "old:1")
        self.assertEqual(self.wipe("images", row)["failed"][0]["error"], unused.GONE)

    # Volumes.
    def volume(self, name="lost", **facts):
        path = Path(os.path.realpath(self.root)) / "volumes" / name
        path.mkdir(parents=True)
        (path / "photos").write_text("mine")
        self.host.loose[name] = facts
        return path

    def test_a_volume_tells_what_it_has_and_is_removed_only_as_it_was_seen(self):
        path = self.volume()
        row = self.see("volumes")[0]
        self.assertEqual((row["name"], row["files"], row["inside"]), ("lost", 1, ["photos"]))
        (path / "photos").write_text("more")
        self.assertEqual(self.wipe("volumes", row)["failed"][0]["error"], unused.CHANGED)
        self.assertEqual(self.wipe("volumes", self.see("volumes")[0])["removed"], ["lost"])

    def test_a_volume_with_its_data_somewhere_else_is_not_a_leftover(self):
        self.volume("far", Options={"type": "nfs"})
        self.volume("cloud", Driver="rclone")
        self.assertEqual(self.see("volumes"), [])

    def test_the_volume_of_a_stopped_container_is_not_offered(self):
        self.host.alone("db", "a/web:1.2.3")["Mounts"].append({"Type": "volume", "Name": "lost", "Source": "/x", "Destination": "/d"})
        self.volume()
        self.host.stop(self.host.named("db"))
        self.assertEqual(self.see("volumes"), [])

    def test_a_volume_that_somebody_uses_by_its_path(self):
        place = self.volume()
        one = self.host.alone("panel", "a/web:1.2.3")
        self.host.stop(one)
        for source, told in ((place, 0), (place / "inner", 0), (place.parent.parent / "x", 1)):
            one["Mounts"] = [{"Type": "bind", "Source": str(source), "Destination": "/d", "RW": False}]
            self.assertEqual(len(self.see("volumes")), told, source)
        one["Mounts"] = []
        self.host.mounted[str(place / "disk")] = "ext4"
        self.assertEqual(self.see("volumes"), [])

    def test_only_one_that_shows_the_volumes_may_have_them_all(self):
        place = self.volume("lost/_data")
        self.host.loose = {"lost": {"Mountpoint": str(place)}}
        alone = self.see("volumes")[0]
        every = {"Type": "bind", "Source": str(place.parent.parent), "Destination": "/d", "RW": True}
        one = self.host.alone("agent", "a/web:1.2.3")
        one["Mounts"] = [every]
        self.assertEqual(self.see("volumes"), [], "it may have its data in there")
        for mounts in ([{**every, "RW": False}], [every, {"Type": "bind", "Source": "/var/run/docker.sock", "Destination": "/s", "RW": True}]):
            one["Mounts"] = mounts
            self.assertEqual(self.see("volumes")[0]["watchers"], ["agent"])
            self.assertEqual(self.wipe("volumes", alone)["failed"][0]["error"], unused.CHANGED, "the person did not see that one")
        seen = self.see("volumes")[0]
        one["Mounts"] = [{**every, "RW": False}]
        self.assertEqual(self.wipe("volumes", seen)["failed"][0]["error"], unused.CHANGED, "the same name with another access")
        one["Mounts"] = [every, {"Type": "bind", "Source": str(self.data / "docker.sock"), "Destination": "/s", "RW": True}]
        self.assertEqual(self.see("volumes"), [], "not the Docker of this host")
        one["Mounts"] = []
        self.assertEqual(self.wipe("volumes", self.see("volumes")[0])["removed"], ["lost"])

    def test_the_mark_sees_a_change_that_keeps_size_and_date(self):
        path = self.volume() / "photos"
        before, date = self.see("volumes")[0]["revision"], path.stat()
        path.write_text("mind")
        os.utime(path, ns=(date.st_atime_ns, date.st_mtime_ns))
        self.assertNotEqual(self.see("volumes")[0]["revision"], before)

    def test_a_volume_with_a_program_of_the_host_in_it(self):
        self.host.working.add(str(self.volume()))
        self.assertEqual(self.see("volumes"), [])

    # Requests.
    def test_never_beside_an_operation(self):
        self.host.image("7", "old:1")
        row = next(i for i in self.see("images") if i["id"] == sha("7"))
        with self.host.locked(), self.assertRaises(Busy):
            self.wipe("images", row)
        self.ask()
        with self.assertRaisesRegex(Refused, "did not finish"):
            self.wipe("images", row)

    def test_requests_that_are_not_valid(self):
        item = {"name": "a", "revision": "b"}
        for wrong in ({}, {"kind": "networks", "items": [item]}, {"kind": "folders", "items": [{"path": "/opt/a", "revision": "b"}]}, {"kind": "volumes", "items": []}, {"kind": "volumes", "items": [item, {**item, "name": "c"}]},
                      {"kind": "volumes", "items": [{**item, "force": True}]}, {"kind": "volumes", "items": [{**item, "name": 3}]}, {"kind": "images", "items": [{"id": "a", "revision": "b"}] * 2}):
            with self.assertRaisesRegex(Refused, "not valid"):
                unused.remove(self.host, wrong)
