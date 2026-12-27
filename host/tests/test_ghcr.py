import http.server
import json
import threading
import time
import unittest
import unittest.mock
import urllib.parse

from oci_console import ghcr, image
from oci_console.run import run


class GhcrTest(unittest.TestCase):
    """A small registry on this machine, that gives the tags in pages."""

    def setUp(self):
        self.every = [f"v1.{i}" for i in range(2500)]
        self.asked, self.wrong, self.next_page, self.skopeo, self.drops = [], {}, None, [], False
        test = self

        class Registry(http.server.BaseHTTPRequestHandler):
            def do_GET(self):
                url = urllib.parse.urlsplit(self.path)
                query = dict(urllib.parse.parse_qsl(url.query))
                test.asked.append((url.path, query, self.headers.get("Authorization")))
                wrong = test.wrong.get(len(test.asked))
                if callable(wrong):
                    wrong = wrong()
                if url.path == "/token":
                    body, link = {"token": "anybody"}, None
                else:
                    start = test.every.index(query["last"]) + 1 if "last" in query else 0
                    some = test.every[start:start + int(query["n"])]
                    body, link = {"name": "x/y", "tags": some or None}, None
                    if start + len(some) < len(test.every):
                        link = test.next_page or f"/v2/x/y/tags/list?last={some[-1]}&n={query['n']}"
                raw = wrong if isinstance(wrong, bytes) else json.dumps(body).encode()
                self.send_response(wrong if isinstance(wrong, int) else 200)
                if wrong == 302:
                    self.send_header("Location", "/elsewhere")
                if link:
                    self.send_header("Link", f'<{link}>; rel="next"')
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                for piece in ([raw[i:i + 1] for i in range(len(raw))] if test.drops else [raw]):
                    self.wfile.write(piece)
                    if test.drops:
                        time.sleep(0.3)

            def log_message(self, *_):
                pass

        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Registry)
        server.handle_error = lambda *_: None  # one test leaves before the answer
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

        def skopeo(args, wait, *_):
            if args[0] != "skopeo":
                return run(args, wait)
            self.skopeo.append((args[1], args[-1], wait))
            return '{"Tags": ["of-skopeo"]}'
        for patch in (unittest.mock.patch.object(ghcr, "REGISTRY", f"http://127.0.0.1:{server.server_port}"),
                      unittest.mock.patch.object(image, "run", skopeo)):
            patch.start()
            self.addCleanup(patch.stop)

    def test_a_long_list_takes_few_requests(self):
        self.assertEqual(image.tags("ghcr.io/x/y"), self.every)
        self.assertEqual([path for path, _, _ in self.asked], ["/token"] + ["/v2/x/y/tags/list"] * 3)
        self.assertEqual(self.asked[0][1], {"service": "ghcr.io", "scope": "repository:x/y:pull"})
        self.assertEqual({key for _, _, key in self.asked[1:]}, {"Bearer anybody"})
        self.assertEqual(self.skopeo, [])

    def test_an_image_without_tags_has_none(self):
        self.every = []
        self.assertEqual(image.tags("ghcr.io/x/y"), [])

    def test_when_it_was_asked_too_much_it_rests_and_goes_on(self):
        with unittest.mock.patch.object(ghcr, "REST", 0.2):
            for at in (1, 3):
                self.asked, self.wrong = [], {at: 429, at + 1: 429}
                started = time.monotonic()
                self.assertEqual(image.tags("ghcr.io/x/y"), self.every)
                self.assertGreaterEqual(time.monotonic() - started, 0.4)
                self.assertEqual((len(self.asked), self.skopeo), (6, []))

    def test_without_time_to_rest_it_says_so(self):
        for at in (1, 3):
            self.asked, self.wrong = [], {at: 429}
            with self.assertRaisesRegex(image.ImageError, "too many times"):
                image.tags("ghcr.io/x/y", 20)
            self.assertEqual((len(self.asked), self.skopeo), (at, []))

    def test_what_is_not_for_everybody_is_left_to_skopeo(self):
        for wrong in ({1: 403}, {2: 401}, {2: 404}, {1: b"[]"}, {2: b"<html>"}, {2: b'{"tags": [1]}'}, {2: b"{}"}, {2: b'{"tags": ""}'}, {1: 302}, {2: 302}, {1: b'{"token": null}'}):
            self.asked, self.wrong, self.skopeo = [], wrong, []
            self.assertEqual(image.tags("ghcr.io/x/y", 20), ["of-skopeo"], wrong)
            ((verb, name, wait),) = self.skopeo
            self.assertEqual((verb, name), ("list-tags", "docker://ghcr.io/x/y"))
            self.assertTrue(0 < wait <= 20)
            self.assertNotIn("/elsewhere", [path for path, _, _ in self.asked])

    def test_the_token_goes_to_no_other_place(self):
        for place in ("http://127.0.0.1:1/v2/x/y/tags/list?n=1", "/other", "/v2/x/other/tags/list?n=1"):
            self.asked, self.next_page, self.skopeo = [], place, []
            self.assertEqual(image.tags("ghcr.io/x/y"), ["of-skopeo"])
            self.assertEqual(len(self.asked), 2)

    def test_a_registry_that_does_not_answer_is_told(self):
        self.wrong = {2: 503}
        with self.assertRaisesRegex(image.ImageError, "did not answer"):
            image.tags("ghcr.io/x/y")
        self.asked, self.wrong = [], {2: lambda: time.sleep(3)}
        started = time.monotonic()
        with self.assertRaisesRegex(image.ImageError, "did not answer"):
            image.tags("ghcr.io/x/y", 1)
        self.assertLess(time.monotonic() - started, 2.5)
        self.assertEqual(self.skopeo, [])

    def test_a_list_without_end_is_not_followed_forever(self):
        self.next_page = "/v2/x/y/tags/list?n=1000"
        for limit, value, asked in (("MOST", 5, 6), ("WHOLE", 25000, 4)):
            self.asked = []
            with unittest.mock.patch.object(ghcr, limit, value), self.assertRaises(ghcr.TooLong):
                ghcr.tags("x/y", 20, ghcr.REGISTRY)
            self.assertEqual(len(self.asked), asked, limit)

    def test_a_list_that_is_too_long_is_not_asked_to_skopeo(self):
        self.next_page, self.every = "/v2/x/y/tags/list?n=1000", ["v" + "1" * 900 + str(i) for i in range(1100)]
        with self.assertRaisesRegex(image.ImageError, "too long"):
            image.tags("ghcr.io/x/y")
        for at in (1, 2):
            self.asked, self.wrong = [], {at: b'{"tags": ["' + b"a" * ghcr.ANSWER + b'"]}'}
            with self.assertRaisesRegex(image.ImageError, "too long"):
                image.tags("ghcr.io/x/y")
        self.assertEqual(self.skopeo, [])

    def test_an_answer_that_comes_drop_by_drop_does_not_take_longer(self):
        self.drops = True
        started = time.monotonic()
        with self.assertRaisesRegex(image.ImageError, "did not answer"):
            image.tags("ghcr.io/x/y", 2)
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(self.skopeo, [])

    def test_a_name_that_is_not_one_is_not_asked(self):
        for name in ("x", "x/../y", "x/y?n=1", "x/y#z", "X/y", "x//y"):
            self.assertEqual(image.tags(f"ghcr.io/{name}"), ["of-skopeo"])
        self.assertEqual(self.asked, [])

    def test_other_registries_are_left_to_skopeo(self):
        self.assertEqual(image.tags("docker.io/x/y"), ["of-skopeo"])
        self.assertEqual(self.asked, [])
