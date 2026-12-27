"""A disposable Proxmox host in a temporary folder, with one app installed."""
import json
import os
import signal
import sys
import tempfile
import unittest
import unittest.mock
from pathlib import Path

from oci_console import engine, image, ops, runner
from oci_console.conf import parse
from oci_console.host import Host
from oci_console.run import ENV, _descendants
from tests.images import FakeImage

TOOLS = ("pct", "vzdump", "pvesm", "pvesh", "skopeo", "rsync", "sync", "findmnt", "systemctl", "systemd-run", "lvs", "pveum", "ping", "lxc-info", "mount", "mkfs.ext4", "perl",
         "oci-console-set-options")
# Straight to an isolated Python, without a shell, and as a module so that it is compiled only once.
TOOL = f"""#!{sys.executable} -IS
import sys
sys.path.insert(0, {str(Path(__file__).resolve().parents[1])!r})
from tests.fake_entry import main
main()
"""
VMID = 9901
REPO = "docker.io/demo/app"
BASE = {"Entrypoint": ["/app"], "Cmd": ["serve"], "WorkingDir": "/", "Volumes": {"/data": {}}, "ExposedPorts": {"8080/tcp": {}}}

CONF = """#Demo app
arch: amd64
entrypoint: /app serve
hostname: demo
memory: 128
meta: ctime=1,uid=original
mp0: hdd2:vm-9901-disk-1,mp=/data,backup=1,size=1G
mp1: hdd2:vm-9901-disk-2,mp=/extra,backup=1,size=1G
net0: name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=127.0.0.10/24,type=veth
onboot: 1
rootfs: hdd2:vm-9901-disk-0,size=1G
tags: oci
unprivileged: 1
lxc.environment.runtime: APP_VERSION=1
lxc.environment.runtime: PORT=9000
lxc.environment.runtime: SECRET=hunter22
lxc.init.cwd: /
lxc.signal.halt: SIGTERM
"""


def descendants():
    """The same answer as run._descendants, asking the kernel for our children instead of reading every
    process of this computer before each command. test_run.py uses the real one."""
    found, look = set(), [os.getpid()]
    while look:
        for task in Path(f"/proc/{look.pop()}/task").glob("*/children"):
            try:
                new = {int(pid) for pid in task.read_text().split()} - found
            except OSError:
                continue
            found |= new
            look += new
    return {pid for pid in found if not zombie(pid)}


def zombie(pid):
    try:
        return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] == "Z"
    except OSError:
        return True


if not Path(f"/proc/self/task/{os.getpid()}/children").exists():  # not every kernel has it
    descendants = _descendants


def each_step(steps):
    """Turn a test that takes a step into one test per step."""
    def spread(test):
        test.steps = steps
        return test
    return spread


class HostCase(unittest.TestCase):
    def __init_subclass__(cls):
        for name, test in list(vars(cls).items()):
            for step in getattr(test, "steps", ()):
                setattr(cls, f"{name}_{step}", lambda self, test=test, step=step: test(self, step))
            if hasattr(test, "steps"):
                delattr(cls, name)

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.dir = d = Path(tmp.name)
        for name in ("bin", "pve/lxc", "vols", "snaps", "lxc", "run", "backups", "cache", "units", "etc/apps", "images"):
            (d / name).mkdir(parents=True)
        for tool in TOOLS:
            file = d / "bin" / tool
            file.write_text(TOOL)
            file.chmod(0o755)
        patch = unittest.mock.patch.dict(ENV, PATH=f"{d}/bin:/usr/bin:/bin")
        patch.start()
        self.addCleanup(patch.stop)
        patch = unittest.mock.patch("oci_console.run._descendants", descendants)
        patch.start()
        self.addCleanup(patch.stop)
        self.fault()
        self.images = {}
        self.api = {
            f"/nodes/localhost/lxc/{VMID}/feature": {"hasFeature": 1},
            "/cluster/ha/resources": [], "/cluster/replication": [], "/access/roles": [], "/access/users": [],
            "/nodes/localhost/storage": [
                {"storage": "hdd2", "type": "dir", "active": 1, "avail": 50 << 30, "content": "images,rootdir"},
                {"storage": "pbs", "type": "pbs", "active": 1, "avail": 0, "content": "backup"}]}
        self.write_api()
        self.host = Host(state=d / "state", etc=d / "etc", pve=d / "pve", lxc=d / "lxc", cache=d / "cache", proc=d / "proc")
        self.app = {"vmid": VMID, "name": "demo", "image": REPO, "data_paths": ["/data", "/extra"],
                    "backup_storage": "pbs", "stage_storage": "hdd2", "stop_timeout": 1, "health": {"type": "running", "interval": 0.01}}
        self.write_app()
        self.publish("1", {"/app": "program 1", "/lib/old": "old"}, Env=["APP_VERSION=1", "PORT=8080"])
        self.publish("2", {"/app": "program 2", "/lib/new": "new"}, Env=["APP_VERSION=2", "PORT=8080"])
        self.conf_file.write_text(CONF)
        root = d / "vols/vm-9901-disk-0"
        for path, content in {"app": "program 1", "lib/old": "old", ".behaviour": "{}", "data/.keep": "", "extra/.keep": ""}.items():
            (root / path).parent.mkdir(parents=True, exist_ok=True)
            (root / path).write_text(content)
            os.utime(root / path, (1, 1))
        for disk, content in (("1", "original"), ("2", "extra original")):
            (d / f"vols/vm-9901-disk-{disk}").mkdir()
            (d / f"vols/vm-9901-disk-{disk}/db").write_text(content)
        (d / "run/9901").touch()
        image.record(self.host.state, VMID, "1", self.images["1"].digest, self.defaults("1"))

    def keep(self, key):
        old = os.environ.get(key)
        self.addCleanup(lambda: os.environ.pop(key, None) if old is None else os.environ.__setitem__(key, old))

    # --- arranging ---
    @property
    def conf_file(self):
        return self.dir / "pve/lxc/9901.conf"

    def edit(self, old, new):
        text = self.conf_file.read_text()
        assert old in text, old
        self.conf_file.write_text(text.replace(old, new, 1))

    def fault(self, **faults):
        (self.dir / "faults.json").write_text(json.dumps(faults))

    def write_api(self):
        (self.dir / "api.json").write_text(json.dumps(self.api))

    def write_app(self):
        (self.dir / "etc/apps/9901.json").write_text(json.dumps(self.app))

    def publish(self, tag, files, behaviour=None, **config):
        made = self.images[tag] = FakeImage(files, {**BASE, **config}, behaviour)
        folder = self.dir / "images"
        made.archive(folder / f"{tag}.tar")
        (folder / f"{tag}.index").write_text(made.index())
        (folder / f"{tag}.manifest").write_bytes(made.manifest)
        (folder / f"{tag}.config").write_bytes(made.config[1])
        table = {}
        for name, it in self.images.items():
            entry = {"archive": f"images/{name}.tar", "config": f"images/{name}.config"}
            table[f"{REPO}:{name}"] = {**entry, "raw": f"images/{name}.index"}
            table[f"{REPO}@{it.digest}"] = {**entry, "raw": f"images/{name}.manifest"}
        (self.dir / "images.json").write_text(json.dumps(table))

    def defaults(self, tag):
        return image.look(REPO, self.images[tag].digest)

    # --- acting ---
    def reserve(self, tag="2"):
        return runner.reserve(self.host, VMID, tag, self.images[tag].digest)

    def update(self, tag="2", before=lambda step: None):
        op = self.reserve(tag)
        runner.perform(self.host, op, before)
        return self.reload(op)

    def fail_at(self, step, tag="2"):
        def before(now):
            if now == step:
                raise RuntimeError(f"planned failure at {step}")
        return self.update(tag, before)

    def killed(self, step=None, tag="2", inside=None, reserve=None):
        """Update in a real process that dies by SIGKILL at a step, or wherever a fault says."""
        def before(now):
            if now == step:
                os.kill(os.getpid(), signal.SIGKILL)
        op = reserve() if reserve else self.reserve(tag)
        child = os.fork()
        if not child:
            try:
                if inside:  # die on entering one method of the engine
                    setattr(engine.Work, inside, lambda *_, **__: os.kill(os.getpid(), signal.SIGKILL))
                runner.perform(self.host, op, before)
            finally:
                os._exit(0)
        self.assertEqual(os.WTERMSIG(os.waitpid(child, 0)[1]), signal.SIGKILL, "it was not killed")
        self.fault()
        return self.reload(op)

    def recover(self, op):
        runner.recover(self.host)
        return self.reload(op)

    def reload(self, op):
        return ops.Operation.load(self.host.state, op.id)

    # --- looking ---
    def assert_original(self, onboot="1", running=True):
        self.assertEqual((self.file("app"), self.file("lib/old"), self.file("lib/new")), ("program 1", "old", None))
        self.assertEqual((self.file("db", 1), self.file("db", 2)), ("original", "extra original"))
        self.assertEqual(self.conf().get("onboot"), onboot)
        self.assertEqual(self.conf().env()["APP_VERSION"], "1")
        self.assertIsNone(self.conf().get("lock"))
        self.assertEqual(self.running(), running)

    def assert_clean(self):
        self.assertEqual((self.stages(), list(self.conf().sections)), ([], []))
        self.assertEqual(list((self.dir / "cache").iterdir()), [])
    def calls(self, tool=None):
        try:
            lines = (self.dir / "calls.jsonl").read_text().splitlines()
        except FileNotFoundError:
            return []
        return [c for c in map(json.loads, lines) if tool in (None, c[0])]

    def conf(self):
        return parse(self.conf_file.read_text())

    def file(self, path, disk=0):
        target = self.dir / f"vols/vm-9901-disk-{disk}" / path
        return target.read_text() if target.exists() else None

    def running(self):
        return (self.dir / "run/9901").exists()

    def stages(self):
        return [p.stem for p in (self.dir / "pve/lxc").iterdir() if p.stem != "9901"]
