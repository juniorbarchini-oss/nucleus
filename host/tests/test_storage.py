import contextlib
import io
import json
import os
import types
import unittest.mock

from oci_console import cli, storage
from oci_console.run import CommandError, StillRunning, run
from tests.fake_host import CONF, VMID, HostCase

T = 10 ** 12


def node(name, kind="disk", size=T, children=(), fstype=None, label=None, rota=True):
    path = f"/dev/mapper/{name}" if kind == "lvm" else f"/dev/{name}"
    return {"name": name, "path": path, "type": kind, "size": size, "rota": rota, "model": f"Model {name} " if kind == "disk" else None, "fstype": fstype, "label": label, "children": list(children)}


def lv(name, group, size, percent="", pool="", layout="linear"):
    return {"lv_name": name, "vg_name": group, "lv_size": str(size), "data_percent": percent, "pool_lv": pool, "lv_layout": layout, "lv_dm_path": f"/dev/mapper/{group}-{name}"}


class StorageTest(HostCase):
    def setUp(self):
        super().setUp()
        root = node("pve-root", "lvm", T // 10, fstype="ext4")
        self.blocks = [
            node("sda", children=[node("sda1", "part", fstype="ext4")]), node("sdb", size=2 * T, fstype="LVM2_member"),
            node("sdc", rota=False, children=[node("sdc1", "part", 1000, fstype="vfat"), node("sdc2", "part", T // 2, [root], "LVM2_member"), node("sdc3", "part", 500, fstype="swap")]),
            node("zd0"), node("sr0", "rom")]
        self.mounts = [("/", "/dev/mapper/pve-root", "ext4"), ("/boot/efi", "/dev/sdc1", "vfat"), ("/mnt/one", "/dev/sda1", "ext4"), ("/mnt/again", "/dev/sda1", "ext4"), ("/mnt/nas", "nas:/x", "nfs4")]
        self.pvs = [("/dev/sdb", "hdd2"), ("/dev/sdc2", "pve"), ("/dev/sdx", "")]
        self.lvs = [lv("data", "hdd2", 2 * T, "10.00", layout="thin,pool"), lv("vm-9901-disk-0", "hdd2", 1000, "25.00", "data", "thin,sparse"), lv("vm-9901-disk-1", "hdd2", 1000, "100.00", "data", "thin,sparse"),
                    lv("root", "pve", T // 10), lv("swap", "pve", 7000)]
        self.others = {}
        self.api["/storage"] = [
            {"storage": "hdd2", "type": "lvmthin", "vgname": "hdd2", "thinpool": "data"}, {"storage": "one", "type": "dir", "path": "/mnt/one"},
            {"storage": "local", "type": "dir", "path": "/var/lib/vz"}, {"storage": "nas", "type": "nfs", "path": "/mnt/nas"}, {"storage": "pbs", "type": "pbs"}]
        self.write_api()
        for name, fake in (("run", self.run_tool), ("os", types.SimpleNamespace(statvfs=self.statvfs, path=os.path, stat=os.stat))):
            patch = unittest.mock.patch.object(storage, name, fake)
            patch.start()
            self.addCleanup(patch.stop)

    def statvfs(self, path):
        used = {"/": 300, "/boot/efi": 20, "/mnt/one": 7000}
        if path not in used:
            raise OSError
        return types.SimpleNamespace(f_blocks=T, f_frsize=1, f_bfree=T - used[path])

    def run_tool(self, args, _timeout):
        match args:
            case ["findmnt", *_]:
                return json.dumps({"filesystems": [dict(zip(("target", "source", "fstype"), m)) for m in self.mounts]})
            case ["lsblk", *_]:
                return json.dumps({"blockdevices": self.blocks})
            case ["pvs", *_]:
                return json.dumps({"report": [{"pv": [{"pv_name": p, "vg_name": g} for p, g in self.pvs]}]})
            case ["lvs", *_]:
                return json.dumps({"report": [{"lv": self.lvs}]})
        if args[0] in self.others:
            return self.others[args[0]]
        raise CommandError(args, 1, [])

    def measured(self):
        out = io.StringIO()
        with unittest.mock.patch.dict(os.environ, SSH_ORIGINAL_COMMAND="storage"), contextlib.redirect_stdout(out):
            self.assertEqual(cli.main(["remote"], self.host), 0, out.getvalue())
        found = json.loads(out.getvalue())
        return {d["id"]: d for d in found["disks"]}, found["parts"]

    def test_each_disk_with_what_is_on_it(self):
        disks, _ = self.measured()
        self.assertEqual({k: (d["names"], d["total"], d["used"]) for k, d in disks.items()}, {
            "sda": (["one"], T, 7000), "sdb": (["hdd2"], 2 * T, 2 * T // 10), "sdc": (["local"], T, 300 + 20 + 7000 + 500)})
        self.assertEqual(disks["sdc"]["drives"], [{"name": "sdc", "model": "Model sdc", "size": T, "ssd": True}])

    def test_the_system_and_the_data_of_an_app(self):
        self.edit("mp1: hdd2:vm-9901-disk-2", "mp1: one:9901/vm-9901-disk-2.raw")
        file = self.dir / "disk.raw"
        file.write_bytes(b"x" * 8192)
        self.others["pvesm"] = f"{file}\n"
        _, parts = self.measured()
        self.assertEqual([(p["vmid"], p["kind"], p["path"], p["disk"], p["bytes"]) for p in parts], [
            (VMID, "system", "/", "sdb", 250), (VMID, "data", "/data", "sdb", 1000), (VMID, "data", "/extra", "sda", file.stat().st_blocks * 512)])

    def test_what_is_not_known_is_not_zero(self):
        self.edit("mp0: hdd2:vm-9901-disk-1", "mp0: /mnt/one/folder")
        self.edit("mp1: hdd2:vm-9901-disk-2", "mp1: gone:vm-9901-disk-2")
        _, parts = self.measured()
        self.assertEqual([(p["disk"], p["bytes"]) for p in parts], [("sdb", 250), ("sda", None), (None, None)])

    def test_a_disk_of_two_apps_counts_once(self):
        (self.dir / "etc/apps/9902.json").write_text(json.dumps({**self.app, "vmid": 9902}))
        (self.dir / "pve/lxc/9902.conf").write_text(CONF.replace("vm-9901-disk-0", "vm-9902-disk-0"))
        _, parts = self.measured()
        self.assertEqual([(p["vmid"], p["bytes"], p.get("same")) for p in parts if p["key"] == "mp0"], [(VMID, 1000, None), (9902, None, VMID)])

    def test_a_storage_of_the_network_is_not_touched(self):
        self.edit("mp0: hdd2:vm-9901-disk-1", "mp0: nas:9901/vm-9901-disk-1.raw")
        with unittest.mock.patch.object(storage.os, "stat", side_effect=AssertionError):
            _, parts = self.measured()
        self.assertEqual((parts[1]["disk"], parts[1]["bytes"]), (None, None))

    def test_the_time_for_everything(self):
        with self.assertRaisesRegex(StillRunning, "more than 1 s"), storage.deadline(1):
            run(["sleep", "30"], 40)

    def test_drives_that_work_together_are_one_disk(self):
        self.pvs.append(("/dev/sda", "hdd2"))
        self.blocks[0]["children"] = []
        self.mounts = [m for m in self.mounts if m[1] != "/dev/sda1"]
        disks, parts = self.measured()
        self.assertEqual((list(disks), [d["name"] for d in disks["sda"]["drives"]], disks["sda"]["total"]), (["sda", "sdc"], ["sda", "sdb"], 2 * T))
        self.assertEqual(parts[0]["disk"], "sda")

    def test_a_pool_of_zfs(self):
        for name in ("sde", "sdf"):
            self.blocks.append(node(name, children=[node(f"{name}1", "part", fstype="zfs_member", label="tank")]))
        self.mounts.append(("/tank", "tank", "zfs"))
        self.api["/storage"] += [{"storage": "tank-ct", "type": "zfspool", "pool": "tank/ct"}, {"storage": "files", "type": "dir", "path": "/tank/files"}]
        self.write_api()
        self.edit("rootfs: hdd2:vm-9901-disk-0", "rootfs: tank-ct:subvol-9901-disk-0")
        self.others = {"zpool": f"tank\t{T}\t5000\nother\t1\t1\n", "zfs": "1234\n"}
        disks, parts = self.measured()
        self.assertEqual((disks["sde"]["names"], disks["sde"]["total"], disks["sde"]["used"]), (["files", "tank-ct"], T, 5000))
        self.assertEqual((parts[0]["disk"], parts[0]["bytes"]), ("sde", 1234))
