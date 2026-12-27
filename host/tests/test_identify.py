import http.server
import json
import threading
import unittest
import unittest.mock

from oci_console import identify, image
from oci_console.host import NotListed
from oci_console.run import CommandError
from tests.fake_host import CONF, REPO, VMID, HostCase

NONE = {"type": "running"}


class IdentifyTest(HostCase):
    def setUp(self):
        super().setUp()
        (self.dir / "etc/apps/9901.json").unlink()
        for number in ("1.4.0", "1.5.0"):
            self.publish(number, {}, Env=[f"APP_VERSION={number}", "PORT=8080", "LANG_VERSION=3.12.1"])
        self.conf_file.write_text(CONF.replace("APP_VERSION=1", "APP_VERSION=1.4.0").replace("PORT=9000", "PORT=8080").replace(
            "lxc.init.cwd", "lxc.environment.runtime: LANG_VERSION=3.12.1\nlxc.init.cwd"))
        known = unittest.mock.patch.dict(identify.KNOWN, demo="demo/app")
        known.start()
        self.addCleanup(known.stop)

    def found(self, *asked):
        return identify.identify(self.host, VMID, *asked)

    def everything(self):
        return {str(p): p.read_bytes() for p in self.dir.rglob("*") if p.is_file() and "calls" not in p.name}

    def test_everything_is_worked_out_and_nothing_is_written(self):
        before = self.everything()
        found = self.found()
        self.assertEqual((found["images"], found["image"], found["tag"], found["suggested"]), ([REPO], REPO, "1.4.0", True))
        self.assertEqual((found["digest"], found["differences"], found["problem"]), (self.images["1.4.0"].digest, [], None))
        self.assertEqual((found["backup_storage"], found["stage_storage"]), ("pbs", "hdd2"))
        self.assertEqual(self.everything(), before)

    def test_the_answer_can_be_sent_to_enroll_as_it_is(self):
        from oci_console import listing
        found = self.found()
        listing.enroll(self.host, VMID, {k: found[k] for k in ("image", "tag", "digest", "backup_storage", "stage_storage", "health")})
        self.assertEqual(self.host.app(VMID)["image"], REPO)

    def test_a_container_that_is_off_is_recognised_too(self):
        (self.dir / "run/9901").unlink()
        found = self.found()
        self.assertEqual((found["running"], found["tag"], found["health"]), (False, "1.4.0", NONE))

    def test_without_proof_the_version_is_left_to_the_person(self):
        self.edit("APP_VERSION=1.4.0", "APP_VERSION=mine")
        found = self.found()
        self.assertEqual((found["image"], found["tag"], found["suggested"], found["digest"]), (REPO, None, False, None))
        self.assertIn("1.5.0", found["tags"])

    def test_the_version_of_a_language_is_not_the_one_of_the_app(self):
        self.edit("APP_VERSION=1.4.0", "APP_VERSION=mine")
        self.publish("3.12.1", {}, Env=["APP_VERSION=mine", "PORT=8080", "LANG_VERSION=3.12.1"])
        for other in ("3.12.1", "3.13.0"):  # it stays the same, or it moves by itself
            self.publish("4.0.0", {}, Env=["APP_VERSION=mine", "PORT=8080", f"LANG_VERSION={other}"])
            self.assertEqual((self.found()["tag"], self.found()["suggested"]), (None, False), other)

    def test_another_image_that_mentions_the_number_leaves_it_in_doubt(self):
        self.publish("beta-1.4.0", {"other": "file"}, Env=["APP_VERSION=1.4.0", "PORT=8080", "LANG_VERSION=3.12.1"])
        self.assertEqual((self.found()["tag"], self.found()["suggested"]), (None, False))

    def test_a_next_version_that_says_the_old_number_leaves_it_in_doubt(self):
        self.publish("1.4.1", {"fixed": "file"}, Env=["APP_VERSION=1.4.0", "PORT=8080", "LANG_VERSION=3.12.1"])
        self.assertEqual((self.found()["tag"], self.found()["suggested"]), (None, False))

    def test_the_digest_is_the_one_that_was_compared(self):
        first, moved = image.resolve, []

        def resolve(name, tag, *wait):
            moved.append(tag)
            return self.images["1.5.0"].digest if moved.count("1.4.0") > 1 else first(name, tag, *wait)
        with unittest.mock.patch.object(image, "resolve", resolve):
            found = self.found()
        self.assertEqual((found["suggested"], found["digest"]), (True, self.images["1.4.0"].digest))

    def test_two_different_images_of_one_version_are_not_told_apart(self):
        self.publish("1.4.0-slim", {"other": "file"}, Env=["APP_VERSION=1.4.0", "PORT=8080", "LANG_VERSION=3.12.1"])
        self.assertFalse(self.found()["suggested"])

    def test_too_many_versions_to_look_at_prove_nothing(self):
        with unittest.mock.patch.object(identify, "LOOKS", 0):
            self.assertFalse(self.found()["suggested"])

    def test_a_person_can_say_the_image_and_the_version(self):
        self.edit("SECRET=hunter22", "SECRET=hunter22\nlxc.environment.runtime: EXTRA=1")
        self.publish("2.0.0", {}, Env=["NEEDED=hunter33"], Entrypoint=["/other"])
        found = self.found(REPO, "2.0.0")
        self.assertEqual((found["tag"], found["suggested"], found["digest"]), ("2.0.0", False, self.images["2.0.0"].digest))
        self.assertEqual(len(found["differences"]), 2)
        self.assertIn("NEEDED", found["differences"][1])
        self.assertNotIn("hunter", json.dumps(found))

    def test_an_unknown_app_has_no_image_and_asks_no_registry(self):
        self.edit("hostname: demo", "hostname: strange")
        before = self.calls("skopeo")
        found = self.found()
        self.assertEqual((found["images"], found["image"], found["tags"], found["problem"]), ([], None, [], None))
        self.assertEqual(self.calls("skopeo"), before)

    def test_the_image_of_another_managed_app_is_tried_first(self):
        (self.dir / "etc/apps/9950.json").write_text(json.dumps({"image": "docker.io/mine/demo", "backup_storage": "other"}))
        with unittest.mock.patch.object(image, "tags", return_value=[]):
            self.assertEqual(self.found()["images"], ["docker.io/mine/demo", REPO])

    def test_a_registry_that_fails_is_told_and_the_rest_is_still_there(self):
        found = self.found("docker.io/not/there", "9")
        self.assertIn("does not have", found["problem"])
        self.assertEqual((found["digest"], found["backup_storage"]), (None, "pbs"))

    def test_the_words_of_the_registry_are_not_repeated(self):
        for error in (CommandError("skopeo", 1, "token=hunter44 unauthorized"), CommandError("skopeo", 1, "hunter44")):
            with unittest.mock.patch.object(image, "tags", side_effect=error):
                found = self.found()
            self.assertTrue(found["problem"])
            self.assertNotIn("hunter", json.dumps(found))

    def test_a_slow_registry_leaves_time_to_answer(self):
        waits = []

        def slow(_name, wait):
            waits.append(wait)
            clock[0] += wait
            raise image.ImageError("late")
        clock = [1000.0]
        with unittest.mock.patch.object(identify.time, "monotonic", lambda: clock[0]), \
                unittest.mock.patch.object(image, "tags", slow), unittest.mock.patch.object(identify, "GUESSES", 9), \
                unittest.mock.patch.object(identify, "listed", return_value=[f"docker.io/demo/a{n}" for n in range(9)]):
            self.assertTrue(self.found()["problem"])
        self.assertLessEqual(sum(waits), identify.REGISTRY)

    def test_the_questions_about_one_image_share_the_time_left(self):
        clock, spent = [1000.0], []

        def run(_command, wait):
            spent.append(wait)
            clock[0] += wait
            return json.dumps({"layers": []})
        with unittest.mock.patch.object(identify.time, "monotonic", lambda: clock[0]):
            registry = identify.Registry()
            clock[0] += identify.REGISTRY - 15
            with unittest.mock.patch.object(image, "resolve", lambda *_: "x"), \
                    unittest.mock.patch.object(image, "_raw", lambda _r, wait: (run(0, wait), ("x", {"layers": []}))[1]), \
                    unittest.mock.patch.object(image, "run", run):
                registry.look("a", "1")
        self.assertEqual((len(spent), sum(spent) <= 15), (2, True))

    def test_the_time_of_proxmox_counts_too(self):
        clock = [1000.0]

        def slow(_vmid):
            clock[0] += identify.REGISTRY
            return False
        with unittest.mock.patch.object(identify.time, "monotonic", lambda: clock[0]), \
                unittest.mock.patch.object(type(self.host), "running", lambda _self, vmid: slow(vmid)):
            before = self.calls("skopeo")
            self.assertIn("too long", self.found()["problem"])
            self.assertEqual(self.calls("skopeo"), before)

    def test_an_answer_without_versions_is_a_problem(self):
        with unittest.mock.patch.object(image, "run", return_value='{"Tags": null}'):
            found = self.found()
        self.assertEqual((found["tags"], bool(found["problem"])), ([], True))

    def test_only_containers_that_can_be_managed(self):
        self.edit("tags: oci", "tags: web")
        with self.assertRaises(NotListed):
            self.found()

    def test_words_leave_out_numbers_and_common_ones(self):
        self.edit("hostname: demo", "hostname: oci-lab-pihole2")
        self.assertEqual(identify.words(self.host.conf(VMID))[:2], ["oci", "pihole"])

    def test_backups_go_where_those_of_the_other_apps_go(self):
        self.api["/nodes/localhost/storage"].append({"storage": "nas", "type": "nfs", "active": 1, "avail": 1, "content": "backup"})
        self.write_api()
        self.assertEqual(self.found()["backup_storage"], "pbs")
        (self.dir / "etc/apps/9950.json").write_text(json.dumps({"image": None, "backup_storage": "nas"}))
        self.assertEqual(self.found()["backup_storage"], "nas")


class HealthTest(unittest.TestCase):
    def serve(self, code):
        class Page(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                self.send_response(code)
                self.end_headers()

            def log_message(self, *_):
                pass
        server = http.server.HTTPServer(("127.0.0.1", 0), Page)
        threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        return server.server_port

    def test_a_page_that_answers_is_the_best_check(self):
        port = self.serve(200)
        self.assertEqual(identify.health("127.0.0.1", ["1/tcp", "53/udp", f"{port}/tcp"]), {"type": "http", "url": f"http://127.0.0.1:{port}/"})

    def test_a_port_that_is_open_but_has_no_good_page(self):
        port = self.serve(404)
        self.assertEqual(identify.health("127.0.0.1", [f"{port}/tcp"]), {"type": "tcp", "host": "127.0.0.1", "port": port})

    def test_a_container_that_never_ends_its_answer_does_not_hold_the_page(self):
        with unittest.mock.patch.object(identify, "HEALTH", 0.05):
            self.assertEqual(identify.in_time(lambda: threading.Event().wait(2)), NONE)
        self.assertEqual(identify.in_time(lambda: {"type": "tcp"}), {"type": "tcp"})

    def test_nothing_answers_or_there_is_nobody_to_ask(self):
        self.assertEqual(identify.health("127.0.0.1", ["1/tcp"]), NONE)
        self.assertEqual(identify.health(None, ["80/tcp"]), NONE)
