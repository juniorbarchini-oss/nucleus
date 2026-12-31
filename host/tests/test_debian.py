import contextlib
import io
import json
import os
import subprocess
import unittest.mock

from oci_console import cli, debian
from tests.fake_host import CONF, VMID, HostCase

OP = "abcdefghi2"
PLAIN = """arch: amd64
hostname: box
ostype: debian
meta: ctime=1,uid=box
rootfs: hdd2:vm-9902-disk-0,size=1G
unprivileged: 1
"""


class DebianTest(HostCase):
    def setUp(self):
        super().setUp()
        self.file = self.dir / "pve/lxc/9902.conf"
        self.file.write_text(PLAIN)
        (self.dir / "vols/vm-9902-disk-0").mkdir()
        (self.dir / "run/9902").touch()

    def remote(self, command, said="started\n"):
        real = debian.run

        def run(args, timeout, **more):
            answer = real(args, timeout, **more)
            return said if args[1] == "exec" else answer
        out = io.StringIO()
        with unittest.mock.patch.dict(os.environ, SSH_ORIGINAL_COMMAND=command), \
                unittest.mock.patch("sys.stdin", io.TextIOWrapper(io.BytesIO(b""))), \
                unittest.mock.patch("oci_console.debian.run", run), contextlib.redirect_stdout(out):
            code = cli.main(["remote"], self.host)
        return code, json.loads(out.getvalue())

    def snapshots(self, vmid=9902):
        return list(self.host.conf(vmid).sections)

    def test_only_containers_with_a_whole_debian_are_systems(self):
        for vmid, text in ((9903, PLAIN.replace("debian", "alpine")), (9904, PLAIN + "template: 1\n"),
                           (9905, PLAIN + "tags: web;oci\n"), (9906, CONF.replace("tags: oci", "ostype: debian"))):
            (self.dir / f"pve/lxc/{vmid}.conf").write_text(text)
        self.assertEqual(self.remote("systems"), (0, {"systems": [{"vmid": 9902, "name": "box", "uid": "box", "running": True}]}))

    def test_another_container_is_never_entered(self):
        for verb in (f"system-look {VMID} original", f"system-update {VMID} original {OP}", f"system-status {VMID} original {OP} 1", f"system-restart {VMID} original",
                     "system-look 9902 other", f"system-update 9902 other {OP}", "system-restart 9902 other"):
            self.assertEqual(self.remote(verb)[0], 1)
        self.assertEqual([c for c in self.calls("pct") if c[1] in ("exec", "snapshot", "reboot")], [])

    def test_the_script_goes_in_as_one_argument(self):
        self.assertEqual(self.remote("system-look 9902 box fresh", "end\n"), (0, {"text": "end\n"}))
        [call] = [c for c in self.calls("pct") if c[1] == "exec"]
        self.assertEqual(call[2:6], ["9902", "--", "/bin/sh", "-c"])
        self.assertEqual(call[6], debian.SCRIPT.read_text())
        self.assertEqual(call[7:], ["debian", "look", "fresh"])

    def test_an_update_starts_after_a_snapshot_and_asking_again_makes_no_other(self):
        name = f"nucleus-{OP}"
        self.assertEqual(self.remote(f"system-update 9902 box {OP}"), (0, {"snapshot": name}))
        self.assertEqual(self.remote(f"system-update 9902 box {OP}"), (0, {"snapshot": name}))
        self.assertEqual(self.snapshots(), [name])
        made = [c[1] for c in self.calls("pct") if c[1] in ("snapshot", "exec")]
        self.assertEqual(made, ["snapshot", "exec", "exec"])

    def test_the_next_update_takes_away_the_snapshot_of_the_last_and_no_other(self):
        self.file.write_text(PLAIN + "\n[mine]\nsnaptime: 1\n")
        self.remote(f"system-update 9902 box {OP}")
        self.remote("system-update 9902 box abcdefghi3")
        self.assertEqual(self.snapshots(), ["mine", "nucleus-abcdefghi3"])

    def test_an_old_snapshot_goes_by_itself(self):
        self.remote(f"system-update 9902 box {OP}")
        with unittest.mock.patch("oci_console.debian.time.time", lambda: 1 + debian.KEEP):
            self.remote("systems")
        self.assertEqual(len(self.snapshots()), 1)
        (self.dir / "run/9902").unlink()  # also when it is off
        self.remote("systems")
        self.assertEqual(self.snapshots(), [])

    def test_nothing_starts_while_it_is_off_locked_or_already_updating(self):
        self.assertIn("Another update", self.remote(f"system-update 9902 box {OP}", "busy\n")[1]["error"])
        self.assertEqual(self.snapshots(), [])
        self.assertIn("being installed", self.remote("system-restart 9902 box", "busy\nend\n")[1]["error"])
        self.file.write_text(PLAIN + "lock: backup\n")
        self.assertIn("locked (backup)", self.remote("system-update 9902 box abcdefghi3")[1]["error"])
        self.assertIn("locked (backup)", self.remote("system-restart 9902 box")[1]["error"])
        (self.dir / "run/9902").unlink()
        self.assertIn("is off", self.remote("system-look 9902 box")[1]["error"])

    def test_the_script_is_plain_shell(self):
        subprocess.run(["/bin/sh", "-n", debian.SCRIPT], check=True)
        self.assertNotIn("'", debian.SCRIPT.read_text().split("/bin/sh -c '")[1].split("' ||")[0])
