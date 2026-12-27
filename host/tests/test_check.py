import http.server
import json
import threading

from oci_console.check import answers
from oci_console import check, ops
from tests.fake_host import VMID, HostCase


class PreflightTest(HostCase):
    def codes(self, tag="2"):
        return [p.code for p in check.preflight(self.host, self.host.app(VMID), self.defaults(tag))]

    def test_a_clean_app_has_no_problems(self):
        self.assertEqual(self.codes(), [])

    def test_each_configuration_problem(self):
        original = self.conf_file.read_text()
        cases = {
            "not-oci": ("tags: oci", "tags: web"),
            "locked": ("tags: oci", "tags: oci\nlock: backup"),
            "pending-changes": ("lxc.signal.halt: SIGTERM", "lxc.signal.halt: SIGTERM\n\n[pve:pending]\nmemory: 64"),
            "template": ("tags: oci", "tags: oci\ntemplate: 1"),
            "privileged": ("unprivileged: 1", "unprivileged: 0"),
            "hookscript": ("tags: oci", "tags: oci\nhookscript: local:snippets/x"),
            "custom-id-map": ("tags: oci", "tags: oci\nlxc.idmap: u 0 100000 65536"),
            "disk-without-backup": ("mp=/data,backup=1", "mp=/data"),
            "detached-disk": ("tags: oci", "tags: oci\nunused0: hdd2:vm-9901-disk-9"),
        }
        for code, (old, new) in cases.items():
            with self.subTest(code=code):
                self.conf_file.write_text(original)
                self.edit(old, new)
                self.assertEqual(self.codes(), [code])

    def test_raw_options_that_change_the_mapping_or_the_mounts(self):
        original = self.conf_file.read_text()
        for line, code in (("lxc.idmap = u 0 100000 65536", "custom-id-map"), ("lxc.id_map: u 0 1 2", "custom-id-map"),
                           ("lxc.mount.auto = sys", "host-mount"), ("lxc.hook.pre-start: /x", "hookscript"),
                           ("lxc.rootfs.options: ro", "host-mount")):
            with self.subTest(line=line):
                self.conf_file.write_text(original)
                self.edit("lxc.init.cwd", f"{line}\nlxc.init.cwd")
                self.assertEqual(self.codes(), [code])

    def test_host_mounts(self):
        original = self.conf_file.read_text()
        for line in ("mp5: /srv/x,mp=/x", "dev0: /dev/dri/renderD128", "lxc.mount.entry: /srv srv none bind"):
            with self.subTest(line=line):
                self.conf_file.write_text(original)
                self.edit("tags: oci", f"tags: oci\n{line}")
                self.assertEqual(self.codes(), ["host-mount"])

    def test_not_listed(self):
        for vmid in (202, "../9901"):
            with self.assertRaises(check.NotListed):
                self.host.app(vmid)

    def test_app_file_for_another_container_is_refused(self):
        self.app["vmid"] = 202
        self.write_app()
        with self.assertRaises(check.NotListed):
            self.host.app(VMID)

    def test_missing_container(self):
        self.conf_file.unlink()
        self.assertEqual(self.codes(), ["no-container"])

    def test_no_snapshot_support(self):
        self.api[f"/nodes/localhost/lxc/{VMID}/feature"] = {"hasFeature": 0}
        self.write_api()
        self.assertEqual(self.codes(), ["no-snapshot-support"])

    def test_high_availability(self):
        self.api["/cluster/ha/resources"] = [{"sid": "ct:9901"}]
        self.write_api()
        self.assertEqual(self.codes(), ["high-availability"])

    def test_storage_problems(self):
        self.api["/nodes/localhost/storage"][1]["active"] = 0
        self.api["/nodes/localhost/storage"][0]["avail"] = 1 << 30
        self.write_api()
        self.assertEqual(self.codes(), ["backup-storage-offline", "not-enough-space"])

    def test_thin_pool_metadata_nearly_full(self):
        self.api["/nodes/localhost/storage"][0]["type"] = "lvmthin"
        self.api["/storage/hdd2"] = {"vgname": "hdd2", "thinpool": "data"}
        self.api["lvs"] = "79.10"
        self.write_api()
        self.assertEqual(self.codes(), [])
        self.api["lvs"] = "80.00"
        self.write_api()
        self.assertEqual(self.codes(), ["not-enough-space"])

    def test_data_paths(self):
        self.app["data_paths"] = ["/data", "/srv/files"]
        self.write_app()
        self.assertEqual(self.codes(), ["data-in-root"])
        self.app["data_paths"] = ["/data", "/data/../etc"]
        self.write_app()
        self.assertEqual(self.codes(), ["bad-data-path"])

    def test_a_sibling_with_the_same_prefix_is_not_covered(self):
        self.app["data_paths"] = ["/data", "/data2"]
        self.write_app()
        self.assertEqual(self.codes(), ["data-in-root"])

    def test_image_that_declares_other_volumes(self):
        self.publish("3", {"/app": "3"}, Volumes={"/data": {}, "/config": {}})
        self.assertEqual(self.codes("3"), ["data-in-root", "volumes-changed"])

    def test_image_that_changes_its_user_folder_or_signal(self):
        for change in ({"User": "1000"}, {"WorkingDir": "/srv"}, {"StopSignal": "SIGINT"}):
            with self.subTest(change=change):
                self.publish("3", {"/app": "3"}, **change)
                self.assertEqual(self.codes("3"), ["oci-options-changed"])

    def test_installed_unknown(self):
        (self.host.state / "installed/9901.json").unlink()
        self.assertEqual(self.codes(), ["installed-unknown"])

    def test_unfinished_operation(self):
        ops.Operation.create(self.host.state, VMID, "update", {}).finish("needs-attention", "")
        self.assertEqual(self.codes(), ["unfinished"])

    def test_all_problems_are_reported_together(self):
        self.edit("tags: oci", "tags: web\nlock: backup")
        self.edit("unprivileged: 1", "unprivileged: 0")
        self.assertEqual(self.codes(), ["not-oci", "locked", "privileged"])

    def test_messages_have_no_values(self):
        self.edit("tags: oci", "tags: web")
        for p in check.preflight(self.host, self.host.app(VMID), self.defaults("2")):
            self.assertNotIn("hunter22", json.dumps(p))


class HealthTest(HostCase):
    def serve(self, *answers):
        left = list(answers)

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                code, body, then = left.pop(0) if len(left) > 1 else left[0]
                self.send_response(code)
                if code == 302:
                    self.send_header("Location", body.decode())
                self.end_headers()
                self.wfile.write(body)
                if then:
                    then()

            def log_message(self, *_):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return f"http://127.0.0.1:{server.server_port}/"

    def ask(self, **health):
        return check.healthy(self.host, {**self.app, "health": health}, timeout=1.2, every=0.02)

    def test_good_page(self):
        self.assertTrue(self.ask(type="http", url=self.serve((200, b"Demo", None)))[0])

    def test_recovers_from_a_slow_start(self):
        self.assertTrue(self.ask(type="http", url=self.serve((503, b"", None), (200, b"", None)))[0])

    def test_server_error(self):
        ok, detail = self.ask(type="http", url=self.serve((500, b"", None)))
        self.assertFalse(ok)
        self.assertIn("500", detail)

    def test_expect_rejects_a_page_from_something_else(self):
        url = self.serve((200, b"Router login", None))
        self.assertFalse(self.ask(type="http", url=url, expect="Demo")[0])

    def test_health_fails_if_the_container_stops_after_a_good_answer(self):
        stop = (self.dir / "run/9901").unlink
        url = self.serve((200, b"", stop), (200, b"", None))
        ok, detail = self.ask(type="http", url=url)
        self.assertFalse(ok)
        self.assertIn("not running", detail)

    def test_health_fails_if_the_container_stops_during_the_last_question(self):
        stop = (self.dir / "run/9901").unlink
        url = self.serve((200, b"", None), (200, b"", None), (200, b"", stop), (200, b"", None))
        self.assertFalse(self.ask(type="http", url=url)[0])

    def test_a_redirection_to_another_server_is_not_the_app(self):
        other = self.serve((200, b"Demo", None)).replace("127.0.0.1", "localhost")
        self.assertFalse(self.ask(type="http", url=self.serve((302, other.encode(), None)))[0])

    def test_the_other_server_is_not_even_asked(self):
        asked = []
        other = self.serve((200, b"Demo", lambda: asked.append(1))).replace("127.0.0.1", "localhost")
        wrong = answers({"type": "http", "url": self.serve((302, other.encode(), None))})
        self.assertIn("another server", wrong)
        self.assertEqual(asked, [])

    def test_tcp(self):
        port = int(self.serve((200, b"", None)).split(":")[2].strip("/"))
        self.assertTrue(self.ask(type="tcp", host="127.0.0.1", port=port)[0])
        self.assertFalse(self.ask(type="tcp", host="127.0.0.1", port=1)[0])

    def test_running(self):
        self.assertTrue(self.ask(type="running")[0])
