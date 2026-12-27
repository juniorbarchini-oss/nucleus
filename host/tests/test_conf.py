import unittest

from oci_console import conf

LIVE = """#oci-console%20note
arch: amd64
entrypoint: /app serve
hostname: demo
mp0: hdd2:vm-9901-disk-1,mp=/data,backup=1,size=1G
mp1: hdd2:vm-9901-disk-2,mp=/extra,size=1G
mp2: /mnt/host,mp=/host
net0: name=eth0,hwaddr=BC:24:11:00:00:01,ip=192.0.2.10/24
onboot: 1
rootfs: hdd2:vm-9901-disk-0,size=1G
lxc.environment.runtime: TZ=Europe/Paris
lxc.environment.runtime: APP_VERSION=1
lxc.environment.runtime: PORT=9000
lxc.environment.runtime: OPTS=a=b
lxc.init.cwd: /

[before]
#old
onboot: 0
lxc.environment.runtime: PORT=1
"""


def defaults(entrypoint=("/app", "serve"), **env):
    return {"env": env, "entrypoint": list(entrypoint), "cwd": "/", "user": "", "signal": "SIGTERM", "volumes": []}


class ConfTest(unittest.TestCase):
    def setUp(self):
        self.live = conf.parse(LIVE)

    def test_reads_only_the_current_section(self):
        self.assertEqual(self.live.get("onboot"), "1")
        self.assertEqual(self.live.env()["PORT"], "9000")
        self.assertEqual(self.live.env()["OPTS"], "a=b")
        self.assertEqual(self.live.description, "oci-console note")
        self.assertEqual(self.live.sections["before"].get("onboot"), "0")
        self.assertIsNone(self.live.get("missing"))

    def test_mounts(self):
        self.assertEqual(self.live.mounts(), {
            "mp0": {"volume": "hdd2:vm-9901-disk-1", "path": "/data", "backup": True},
            "mp1": {"volume": "hdd2:vm-9901-disk-2", "path": "/extra", "backup": False},
            "mp2": {"volume": "/mnt/host", "path": "/host", "backup": False}})

    def test_user_change_kept_and_new_default_taken(self):
        live = conf.parse("lxc.environment.runtime: TZ=Europe/Paris\n"
                          "lxc.environment.runtime: APP_VERSION=1\nlxc.environment.runtime: PORT=9000\n"
                          "entrypoint: /app serve\n")
        settings, _ = conf.merge(live, defaults(APP_VERSION="1", PORT="8080"),
                                 defaults(APP_VERSION="2", PORT="8080", NEW="x"))
        self.assertEqual(settings["env"], {"APP_VERSION": "2", "PORT": "9000", "NEW": "x", "TZ": "Europe/Paris"})

    def test_removed_default_is_dropped_unless_changed(self):
        live = conf.parse("lxc.environment.runtime: OLD=1\nlxc.environment.runtime: MINE=changed\n")
        settings, _ = conf.merge(live, defaults(OLD="1", MINE="1"), defaults())
        self.assertEqual(settings["env"], {"MINE": "changed"})

    def test_default_deleted_by_the_user_stays_deleted(self):
        live = conf.parse("lxc.environment.runtime: A=1\n")
        settings, _ = conf.merge(live, defaults(A="1", DEBUG="1"), defaults(A="1", DEBUG="1"))
        self.assertEqual(settings["env"], {"A": "1"})

    def test_custom_entrypoint_kept_and_untouched_one_replaced(self):
        old, new = defaults(), defaults(entrypoint=("/app", "run it"))
        self.assertEqual(conf.merge(self.live, old, new)[0]["entrypoint"], "/app 'run it'")
        custom = conf.parse("entrypoint: /app serve --mine\n")
        self.assertEqual(conf.merge(custom, old, new)[0]["entrypoint"], "/app serve --mine")

    def test_quoting_style_is_not_a_user_change(self):
        live = conf.parse("entrypoint: sh -c \"it's\"\n")
        settings, _ = conf.merge(live, defaults(entrypoint=("sh", "-c", "it's")), defaults(entrypoint=("/new",)))
        self.assertEqual(settings["entrypoint"], "/new")

    def test_merge_returns_only_entrypoint_and_env(self):
        self.assertEqual(set(conf.merge(self.live, defaults(), defaults())[0]), {"entrypoint", "env"})

    def test_changes_name_variables_without_values(self):
        _, changes = conf.merge(self.live, defaults(APP_VERSION="1", KEY="old-secret"),
                                defaults(APP_VERSION="2", KEY="new-secret"))
        self.assertIn("APP_VERSION: new default", changes)
        self.assertNotIn("secret", " ".join(changes))

    def test_raw_options_may_use_an_equals_sign(self):
        live = conf.parse("lxc.idmap = u 0 100000 65536\nlxc.environment.runtime = A=b\n")
        self.assertEqual((live.get("lxc.idmap"), live.env()), ("u 0 100000 65536", {"A": "b"}))

    def test_env_line_form_is_read_too(self):
        self.assertEqual(conf.parse("env: A=1\0B=2\n").env(), {"A": "1", "B": "2"})
