import json
import unittest.mock

from oci_console import image, listing, runner
from oci_console.create import Create
from oci_console.ops import Busy
from oci_console.run import run
from tests.fake_host import CONF, REPO, HostCase, each_step

NEW = 9920


class CreateTest(HostCase):
    def setUp(self):
        super().setUp()
        self.api["/nodes/localhost/network"] = [{"iface": "vmbr0", "type": "bridge"}]
        self.write_api()
        self.publish("1", {"/app": "program 1"}, Env=["APP_VERSION=1", "PORT=8080"])

    def wanted(self, **changes):
        return {"name": "new-app", "image": REPO, "tag": "1", "digest": self.images["1"].digest, "storage": "hdd2",
                "rootfs_gb": 1, "memory_mb": 256, "cores": 1, "bridge": "vmbr0", "ip": "127.0.0.99/8", "gateway": "127.0.0.1",
                "env": {"PORT": "9000", "TOKEN": "s3cret-value"}, "mounts": [{"path": "/data", "gb": 2}], "ephemeral": [],
                "stateless": False, "backup_storage": "pbs", "health": {"type": "running", "timeout": 5, "interval": 0.01}, **changes}

    def create(self, before=lambda step: None, vmid=NEW, **changes):
        op = runner.reserve_create(self.host, vmid, self.wanted(**changes))
        runner.perform(self.host, op, before)
        return self.reload(op)

    def exists(self):
        return (self.dir / f"pve/lxc/{NEW}.conf").exists()

    def listed(self):
        return (self.dir / f"etc/apps/{NEW}.json").exists()

    def assert_nothing_left(self):
        self.assertEqual((self.exists(), self.listed(), image.installed(self.host.state, NEW)), (False, False, None))
        self.assertEqual(list((self.dir / "cache").iterdir()), [])
        self.assertEqual([p.name for p in (self.dir / "vols").iterdir() if f"vm-{NEW}-" in p.name], [])
        self.assert_original()

    def test_created_app_is_listed_recorded_and_running(self):
        op = self.create()
        self.assertEqual((op.outcome, op.detail), ("created", "new-app is running on 1."))
        conf = self.host.conf(NEW)
        self.assertEqual({k: conf.get(k) for k in ("hostname", "onboot", "unprivileged", "tags", "memory", "entrypoint")},
                         {"hostname": "new-app", "onboot": "1", "unprivileged": "1", "tags": "oci", "memory": "256", "entrypoint": "/app serve"})
        self.assertEqual(conf.env(), {"APP_VERSION": "1", "PORT": "9000", "TOKEN": "s3cret-value"})
        self.assertEqual([(m["path"], m["backup"]) for m in conf.mounts().values()], [("/data", True)])
        self.assertIn("ip=127.0.0.99/8,gw=127.0.0.1", conf.get("net0"))
        self.assertNotIn("oci-console", conf.description)
        self.assertEqual(image.installed(self.host.state, NEW)["digest"], self.images["1"].digest)
        app = self.host.app(NEW)
        self.assertEqual((app["stage_storage"], app["data_paths"], app["name"]), ("hdd2", ["/data"], "new-app"))
        self.assertTrue(self.host.running(NEW))
        self.assertEqual(list((self.dir / "cache").iterdir()), [])

    def test_it_uses_the_reviewed_digest(self):
        self.create()
        copied = [c for c in self.calls("skopeo") if c[1] == "copy"]
        self.assertIn(f"docker://{REPO}@{self.images['1'].digest}", copied[0])

    def test_values_never_reach_events_journal_or_command_lines(self):
        op = self.create()
        written = "".join(f.read_text() for f in op.folder.iterdir()) + json.dumps(self.calls())
        self.assertNotIn("s3cret-value", written)

    @each_step(Create.steps[:-1])
    def test_failure_or_kill_at_every_step_leaves_nothing(self, step):
        def fail(now):
            if now == step:
                raise RuntimeError("planned")
        self.assertEqual(self.create(fail).outcome, "removed")
        self.assert_nothing_left()
        op = self.killed(step, reserve=lambda: runner.reserve_create(self.host, NEW, self.wanted()))
        self.assertEqual(self.recover(op).outcome, "removed")
        self.assert_nothing_left()

    def test_kill_after_publishing_keeps_the_app(self):
        op = self.killed("cleanup", reserve=lambda: runner.reserve_create(self.host, NEW, self.wanted()))
        self.assertEqual(self.recover(op).outcome, "created")
        self.assertTrue(self.listed())
        self.assertEqual(self.host.conf(NEW).get("onboot"), "1")

    def test_a_container_that_is_not_ours_is_never_removed(self):
        def swap(step):
            if step == "variables":
                file = self.dir / f"pve/lxc/{NEW}.conf"
                file.write_text(file.read_text().replace("oci-console", "someone"))
                raise RuntimeError("planned")
        self.assertEqual(self.create(swap).outcome, "needs-attention")
        self.assertTrue(self.exists())

    def test_an_app_that_does_not_answer_is_removed(self):
        op = self.create(health={"type": "tcp", "host": "127.0.0.99", "port": 1, "timeout": 1, "interval": 0.01})
        self.assertEqual(op.outcome, "removed")
        self.assert_nothing_left()

    def test_refuses_what_is_already_in_use(self):
        with self.assertRaises(Busy):
            runner.reserve_create(self.host, 9901, self.wanted())
        self.fault(ping="answers")
        self.assertEqual(self.create().outcome, "removed")
        self.assertFalse(self.exists())

    def test_refuses_the_number_of_a_virtual_machine(self):
        (self.dir / "pve/qemu-server").mkdir()
        (self.dir / f"pve/qemu-server/{NEW}.conf").write_text("name: someone\n")
        with self.assertRaises(Busy):
            runner.reserve_create(self.host, NEW, self.wanted())

    def test_a_container_that_took_the_number_meanwhile_is_left_alone(self):
        op = runner.reserve_create(self.host, NEW, self.wanted())
        file = self.dir / f"pve/lxc/{NEW}.conf"
        file.write_text(CONF)
        runner.perform(self.host, op)
        self.assertEqual((self.reload(op).outcome, file.read_text()), ("removed", CONF))
        self.assertEqual([c for c in self.calls("pct") if str(NEW) in c], [])

    def permissions(self, verb):
        return [c[5:] for c in self.calls("pveum") if c[1:5] == ["acl", verb, f"/vms/{NEW}", "--roles"]]

    def test_the_console_may_act_on_a_created_app_and_not_on_a_removed_one(self):
        (self.dir / "etc/token").write_text("oci-console@pve!console\n")
        both = [["OCIConsoleApp", "--users", "oci-console@pve", "--tokens", "oci-console@pve!console"]]
        self.assertEqual(self.create(health={"type": "tcp", "host": "127.0.0.99", "port": 1, "timeout": 1}).outcome, "removed")
        self.assertEqual((self.permissions("modify"), self.permissions("delete")), ([], []))
        self.assertEqual(self.create().outcome, "created")
        self.assertEqual((self.permissions("modify"), self.permissions("delete")), (both, []))

    def test_refuses_outside_the_only_file(self):
        (self.dir / "etc/only").write_text("9901\n")
        with self.assertRaises(runner.NotListed):
            runner.reserve_create(self.host, NEW, self.wanted())

    def test_image_folders_without_a_disk_must_be_named(self):
        self.assertEqual(self.create(mounts=[{"path": "/other", "gb": 1}]).outcome, "removed")
        self.assertEqual(self.create(mounts=[{"path": "/other", "gb": 1}], ephemeral=["/data"]).outcome, "created")
        self.assertEqual(self.host.app(NEW)["ephemeral"], ["/data"])

    def test_an_app_without_disks_must_say_it_keeps_nothing(self):
        with self.assertRaises(listing.Invalid):
            runner.reserve_create(self.host, NEW, self.wanted(mounts=[]))
        self.assertEqual(self.create(mounts=[], stateless=True, ephemeral=["/data"]).outcome, "created")

    def test_refuses_details_that_proxmox_would_read_differently(self):
        for change in ({"name": "a,b"}, {"name": "-x"}, {"storage": "a b"}, {"rootfs_gb": 0}, {"rootfs_gb": "1"}, {"memory_mb": 8},
                       {"cores": 0}, {"bridge": "vmbr0,tag=1"}, {"ip": "dhcp"}, {"ip": "127.0.0.99"}, {"ip": "127.0.0.0/8"},
                       {"gateway": "10.0.0.1"}, {"gateway": "127.0.0.99"}, {"mounts": [{"path": "/a,b", "gb": 1}]},
                       {"mounts": [{"path": "/", "gb": 1}]}, {"mounts": [{"path": "/a/../b", "gb": 1}]},
                       {"mounts": [{"path": "/a", "gb": 1}, {"path": "/a/b", "gb": 1}]}, {"mounts": [{"path": "data", "gb": 1}]},
                       {"env": {"A-B": "1"}}, {"env": {"A": 1}}, {"env": {"A": "1\n2"}}, {"extra": 1}, {"stateless": "no"},
                       {"health": {"type": "http", "url": "http://192.0.2.99/"}}, {"digest": "latest"}):
            with self.subTest(change), self.assertRaises(listing.Invalid):
                runner.reserve_create(self.host, NEW, self.wanted(**change))
        self.assertEqual([c for c in self.calls("pct") if c[1] == "create"], [])

    def test_refuses_a_bridge_or_storage_the_host_does_not_have(self):
        self.assertEqual(self.create(bridge="vmbr9").outcome, "removed")
        self.assertEqual(self.create(storage="nope").outcome, "removed")
        self.assertEqual(self.create(rootfs_gb=100).outcome, "removed")
        self.api["/nodes/localhost/storage"][1]["active"] = 0  # the one for backups
        self.write_api()
        self.assertEqual(self.create().outcome, "removed")
        self.assertEqual([c for c in self.calls("pct") if c[1] == "create"], [])

    def test_a_created_app_can_be_updated(self):
        self.create()
        self.api[f"/nodes/localhost/lxc/{NEW}/feature"] = {"hasFeature": 1}
        self.write_api()
        op = runner.reserve(self.host, NEW, "2", self.images["2"].digest)
        runner.perform(self.host, op)
        self.assertEqual(self.reload(op).detail, "new-app is now on 2.")

    def accepted_and_cut(self):
        """The power goes out right after the new app was accepted."""
        op = runner.reserve_create(self.host, NEW, self.wanted())
        with unittest.mock.patch.object(Create, "settle", side_effect=KeyboardInterrupt), \
                self.assertRaises(KeyboardInterrupt):
            runner.perform(self.host, op)
        run(["pct", "stop", str(NEW)], 30)
        return op

    def test_after_a_power_cut_the_accepted_app_is_running(self):
        op = self.accepted_and_cut()
        runner.recover(self.host)
        self.assertEqual(self.reload(op).outcome, "created", self.reload(op).detail)
        self.assertTrue(self.host.running(NEW))

    def test_a_container_that_took_the_number_is_not_published(self):
        op = self.accepted_and_cut()
        path = self.host.pve / f"lxc/{NEW}.conf"
        path.write_text(before := path.read_text().replace("uid=", "uid=other"))
        runner.recover(self.host)
        self.assertEqual(self.reload(op).outcome, "needs-attention")
        self.assertEqual(path.read_text(), before)
        self.assertFalse(self.listed())

    def test_a_failure_before_creating_takes_no_permission_away(self):
        (self.host.etc / "token").write_text("oci-console@pve!console\n")

        def fail(_step):
            raise RuntimeError("planned")
        self.assertEqual(self.create(fail).outcome, "removed")
        self.assertEqual(self.calls("pveum"), [])
