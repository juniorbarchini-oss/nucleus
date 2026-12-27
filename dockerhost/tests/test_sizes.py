import json
import os
import subprocess
import tempfile
import time
import unittest
import unittest.mock
from pathlib import Path

from oci_docker.host import Failed, Host
from oci_docker.sizes import deadline, images, sizes
from oci_docker.review import containers

from .fake_docker import FakeHost, sha

MIB = 1 << 20
MEDIA = """
services:
  jellyfin:
    image: jellyfin:1
    container_name: jellyfin
    volumes: ["ROOT/data/media:/media:ro", "cache:/cache", "/etc/localtime:/etc/localtime:ro", "/var/run/docker.sock:/sock"]
  radarr:
    image: radarr:1
    container_name: radarr
    volumes: ["ROOT/data/media/movies:/movies", "ROOT/data/downloads:/downloads"]
  sonarr:
    image: radarr:1
    container_name: sonarr
    volumes: ["ROOT/data/downloads:/downloads"]
volumes: {cache: {}}
"""
DRIVES = {"blockdevices": [
    {"name": "sda", "path": "/dev/sda", "type": "disk", "size": 1000, "rota": False, "model": "Fast  ", "children": [
        {"name": "sda1", "path": "/dev/sda1", "type": "part", "size": 900, "rota": False, "model": None},
        {"name": "sda2", "path": "/dev/sda2", "type": "part", "size": 100, "rota": False, "model": None}]},
    *({"name": name, "path": f"/dev/{name}", "type": "disk", "size": 4000, "rota": True, "model": None, "children": [
        {"name": "md0", "path": "/dev/md0", "type": "raid1", "size": 4000, "rota": True, "model": None}]} for name in ("sdb", "sdc")),
    {"name": "sr0", "path": "/dev/sr0", "type": "rom", "size": 5, "rota": True, "model": "CD"}]}


class Machine(FakeHost):
    def __init__(self, root):
        super().__init__(root)
        self.whole = {"LayersSize": 0, "Images": [], "Containers": [], "BuildCache": []}
        self.places, self.info, self.weighed = [], {"DriverStatus": [["driver-type", "io.containerd.snapshotter.v1"]], "DockerRootDir": "/var/lib/docker"}, []

    def answer(self, args):
        match args:
            case ["findmnt", "-J", "-l", "-o", _]:
                return {"filesystems": [{"target": t, "source": s, "fstype": f} for t, s, f in self.places]}
            case ["lsblk", *_]:
                return DRIVES
            case ["docker", "info", *_]:
                return self.info
        return super().answer(args)

    def docker(self, path):
        return self.whole

    def capacity(self, path):
        return {"/": (900, 500), str(self.root / "data"): (4000, 3000), "/var/lib/docker": (4000, 3000)}.get(path)

    def weigh(self, paths, patience=0):
        self.weighed = paths
        return {p: 10 for p in paths if "downloads" not in p}


class Sizes(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.host = Machine(os.path.realpath(folder.name))
        self.root = str(self.host.root)
        self.host.image("a", "jellyfin:1")
        self.host.image("b", "radarr:1")
        self.host.image("c", "old:1")
        self.host.places = [("/", "/dev/sda1", "ext4"), ("/boot/efi", "/dev/sda2", "vfat"), ("/proc", "proc", "proc"), (self.root + "/data", "/dev/md0", "ext4"), (self.root + "/twice", "/dev/md0", "ext4")]
        self.host.project("media", MEDIA)

    def test_the_disks_and_the_drives_under_them(self):
        disks = sizes(self.host)["disks"]
        self.assertEqual([(d["id"], d["names"], d["total"], d["used"]) for d in disks], [("/dev/sda1", ["/"], 900, 500), ("/dev/md0", [self.root + "/data"], 4000, 3000)])
        self.assertEqual(disks[0]["drives"], [{"name": "sda", "model": "Fast", "size": 1000, "ssd": True}])
        self.assertEqual([d["name"] for d in disks[1]["drives"]], ["sdb", "sdc"])

    def data(self):
        return {p["source"].replace(self.root, ""): (p["disk"], p["bytes"], p["users"]) for p in sizes(self.host)["parts"] if p["kind"] == "data"}

    def test_a_folder_inside_another_is_apart_and_knows_who_sees_it(self):
        self.assertEqual(self.data(), {
            "/data/media/movies": ("/dev/md0", 10, ["jellyfin", "radarr"]), "/data/media": ("/dev/md0", 10, ["jellyfin"]),
            "/data/downloads": ("/dev/md0", None, ["radarr", "sonarr"]), "cache": ("/dev/sda1", 10, ["jellyfin"])})
        order = self.host.weighed
        self.assertLess(order.index(self.root + "/data/media/movies"), order.index(self.root + "/data/media"))

    def test_a_monitor_of_the_whole_host_uses_nobody_s_data(self):
        self.host.project("panel", 'services:\n  panel:\n    image: old:1\n    container_name: panel\n    volumes: ["/:/host:ro", "ROOT/stacks:/stacks:ro"]\n')
        self.assertFalse(any("panel" in users for _, _, users in self.data().values()))

    def test_a_folder_of_the_network_is_named_but_not_read(self):
        self.host.places.append((self.root + "/data/downloads", "nas:/share", "nfs4"))
        touched = []
        for name in ("stat", "lstat"):
            real = getattr(os, name)
            patch = unittest.mock.patch.object(os, name, lambda path, *more, real=real, **words: (touched.append(str(path)), real(path, *more, **words))[1])
            patch.start()
            self.addCleanup(patch.stop)
        self.assertEqual(self.data()["/data/downloads"], (None, None, ["radarr", "sonarr"]))
        self.assertFalse([path for path in touched if "downloads" in path], "a server that is off would keep us waiting")
        self.assertTrue(touched)
        self.assertNotIn(self.root + "/data/downloads", self.host.weighed)
        self.assertEqual([p["source"].split("/")[-1] for p in sizes(self.host)["parts"] if p.get("network")], ["downloads"])

    def test_a_disk_that_is_not_known_is_not_named(self):
        self.host.places[3] = (self.root + "/data", "tank/data", "zfs")
        self.assertEqual(self.data()["/data/media"], (None, 10, ["jellyfin"]))
        self.assertFalse(any(p.get("network") for p in sizes(self.host)["parts"]))

    def test_every_layer_counts_once(self):
        a, b, c = sha("a"), sha("b"), sha("c")
        ids = {c.name: c.id for c in containers(self.host)}
        whole = {"LayersSize": 1000, "Images": [{"Id": a, "Size": 500, "SharedSize": 100}, {"Id": b, "Size": 300, "SharedSize": 100}, {"Id": c, "Size": 150, "SharedSize": -1}],
                 "BuildCache": [{"Size": 40, "Shared": False}, {"Size": 900, "Shared": True}], "Containers": [{"Id": ids["radarr"], "SizeRw": 7}, {"Id": ids["sonarr"]}]}
        found = images(containers(self.host), whole, "/dev/sda1")
        self.assertEqual([(p["kind"], p["bytes"], p["users"]) for p in found], [
            ("image", 400, ["jellyfin"]), ("image", 200, ["radarr", "sonarr"]), ("layer", None, ["jellyfin"]), ("layer", 7, ["radarr"]), ("layer", 0, ["sonarr"]),
            ("layers", 250, []), ("unused", 190, [])])
        self.assertEqual({p["disk"] for p in found}, {"/dev/sda1"})

    def test_where_the_images_are(self):
        self.host.places += [("/var/lib/docker", "/dev/md0", "ext4")]
        disk = lambda: next(p["disk"] for p in sizes(self.host)["parts"] if p["kind"] == "image")
        self.assertEqual(disk(), "/dev/sda1")
        self.host.info["DriverStatus"] = [["Backing Filesystem", "extfs"]]
        self.assertEqual(disk(), "/dev/md0")


    def test_it_does_not_begin_beside_an_update(self):
        self.host.taken = True
        with self.assertRaisesRegex(Failed, "being updated"):
            sizes(self.host)


class Weighing(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)

    def file(self, path, size=MIB):
        file = self.root / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(b"x" * size)
        return file

    def test_real_folders_count_once_also_with_two_names(self):
        movie = self.file("media/movies/a b\nc", 3 * MIB)
        self.file("media/music/song")
        self.file("downloads/other")
        os.link(movie, self.root / "downloads/same")
        paths = [str(self.root / p) for p in ("media/movies", "media", "downloads", "gone")]
        found = Host().weigh(paths)
        self.assertEqual({Path(p).name: round(size / MIB) for p, size in found.items()}, {"movies": 3, "media": 1, "downloads": 1})

    def test_one_that_takes_too_long_leaves_what_it_had(self):
        real = subprocess.run

        def late(*args, **more):
            raise subprocess.TimeoutExpired("du", 1, output=b"4096\t/a\0" + b"12")
        subprocess.run = late
        self.addCleanup(setattr, subprocess, "run", real)
        self.assertEqual(Host().weigh(["/a", "/b"]), {"/a": 4096})

    def test_nothing_measured_is_a_failure_and_not_an_empty_answer(self):
        with self.assertRaises(Failed):
            Host().weigh([str(self.root / "gone")])

    def test_the_time_for_everything_ends_what_was_launched(self):
        started = time.monotonic()
        with self.assertRaisesRegex(Failed, "more than 1 s"), deadline(1):
            Host().run(["sleep", "30"], 40)
        self.assertLess(time.monotonic() - started, 5)
        self.assertNotIn("sleep 30", subprocess.run(["ps", "ax"], capture_output=True, text=True).stdout)

    def test_an_update_that_begins_goes_first(self):
        started = time.monotonic()
        with self.assertRaisesRegex(Failed, "being updated"), deadline(60, lambda: time.monotonic() - started > 0.5, every=0.2):
            Host().run(["sleep", "31"], 40)
        self.assertLess(time.monotonic() - started, 5)
        self.assertNotIn("sleep 31", subprocess.run(["ps", "ax"], capture_output=True, text=True).stdout)

    def test_docker_that_does_not_answer(self):
        with unittest.mock.patch("oci_docker.host.DOCKER", str(self.root / "gone.sock")), self.assertRaises(Failed):
            Host().docker("/v1.44/system/df")

    def test_nothing_to_weigh(self):
        self.assertEqual((Host().weigh([]), Host().capacity(str(self.root / "gone"))), ({}, None))
