import base64
import http.client
import http.server
import json
import socket
import socketserver
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest import mock

from oci_docker import host
from oci_docker.gate import LABEL, Gate


class Docker(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    seen = []

    def answer(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self.seen.append((self.command, self.path, self.headers.get("X-Mine"), body))
        making = "/containers/create" in self.path
        if making and b"clash" in body:
            code, out = 409, b'{"message": "the name is in use"}'
        else:
            code, out = (201, b'{"Id": "abc", "Warnings": []}') if making else (200, body or b"hello")
        self.send_response(code)
        if "slow" in self.path:
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)
            self.wfile.flush()
            return self.server.hold.wait(5)  # all was said, but the line stays open
        if "never" in self.path:
            return self.server.hold.wait(5)
        if "chunked" in self.path:
            self.send_header("Transfer-Encoding", "chunked")
            self.end_headers()
            self.wfile.write(b"5\r\n" + out[:5] + b"\r\n" + f"{len(out) - 5:x}\r\n".encode() + out[5:] + b"\r\n0\r\n\r\n")
        else:
            self.send_header("Content-Length", str(len(out)))
            self.end_headers()
            self.wfile.write(out)

    do_GET = do_POST = do_PUT = answer

    def do_HEAD(self):
        self.seen.append(("HEAD", self.path, None, b""))
        known = {"/containers/abc/archive?path=%2Fa+b": 1 << 31 | 0o755, "/containers/abc/archive?path=%2Ffile": 0o644}
        self.send_response(200 if self.path in known else 404)
        if self.path in known:
            self.send_header("X-Docker-Container-Path-Stat", base64.b64encode(json.dumps({"mode": known[self.path], "linkTarget": ""}).encode()).decode())
        self.end_headers()

    def log_message(self, *_):
        pass

    def address_string(self):
        return ""


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    daemon_threads = True


class Book:
    def __init__(self):
        self.known, self.failed, self.n, self.given = {}, [], 0, {}

    def label(self):
        self.n += 1
        return f"label{self.n}"

    def made(self, label, container):
        self.known[label] = container

    def none(self, label):
        self.failed.append(label)

    def volumes(self, name):
        return self.given.get(name, {})

    def owns(self, container):
        return container in self.known.values()


class Signing(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root, self.book, Docker.seen = Path(folder.name), Book(), []
        server = Server(str(self.root / "docker"), Docker)
        server.hold = threading.Event()
        self.addCleanup(server.hold.set)
        threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.02}, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)

    def ask(self, method, path, body=None, headers=None, chunked=False):
        line = http.client.HTTPConnection("docker", timeout=5)
        line.sock = socket.socket(socket.AF_UNIX)
        line.sock.settimeout(5)
        line.sock.connect(str(self.root / "door"))
        line.request(method, path, body, headers or {}, encode_chunked=chunked)
        answer = line.getresponse()
        found = answer.status, answer.read()
        line.close()
        return found

    def door(self):
        return Gate(self.root / "door", self.book, docker=str(self.root / "docker"))

    def test_what_is_made_is_signed_and_told_and_the_rest_goes_through(self):
        (self.root / "door").write_text("of a cut")
        with self.door() as env:
            self.assertEqual(env, {"DOCKER_HOST": f"unix://{self.root}/door"})
            self.assertEqual((self.root / "door").stat().st_mode & 0o777, 0o600)
            for n, path in enumerate(("/v1.50/containers/create?name=web", "/v1.50/containers/create?name=chunked"), 1):
                status, body = self.ask("POST", path, json.dumps({"Image": "a", "Labels": {"b": "c"}}))
                self.assertEqual((status, json.loads(body)["Id"]), (201, "abc"))
                self.assertEqual(json.loads(Docker.seen[-1][3]), {"Image": "a", "Labels": {"b": "c", LABEL: f"label{n}"}})
            self.assertEqual(self.ask("GET", "/v1.50/info", headers={"X-Mine": "1"}), (200, b"hello"))
            self.assertEqual(Docker.seen[-1][2], "1")
            big = b"x" * 300000
            self.assertEqual(self.ask("PUT", "/v1.50/containers/abc/archive", iter([big, b"end"]), {"Transfer-Encoding": "chunked"}, True), (200, big + b"end"))
        self.assertEqual((self.book.known, (self.root / "door").exists()), ({"label1": "abc", "label2": "abc"}, False))

    def test_a_container_gets_the_volumes_without_a_name_that_it_had(self):
        self.book.given = {"web": {"/data": "v1", "/cache": "v2", "/named": "v3", "/bound": "v4"}}
        named = {"Type": "volume", "Source": "mine", "Target": "/named"}
        body = {"Volumes": {"/data": {}}, "HostConfig": {"Binds": ["/x:/bound:rw"], "Memory": 5, "Mounts": [{"Type": "volume", "Target": "/cache", "ReadOnly": True}, named]}}
        with self.door():
            for name in ("web", "other"):
                self.ask("POST", f"/v1.50/containers/create?name={name}&platform=", json.dumps(body))
        web, other = (json.loads(seen[3]) for seen in Docker.seen)
        self.assertEqual(web["HostConfig"], {"Binds": ["/x:/bound:rw"], "Memory": 5, "Mounts": [
            {"Type": "volume", "Target": "/cache", "ReadOnly": True, "Source": "v2"}, named, {"Type": "volume", "Source": "v1", "Target": "/data"}]})
        self.assertEqual(other["HostConfig"], body["HostConfig"])

    def test_one_that_was_not_made_is_not_ours(self):
        with self.door():
            self.assertEqual(self.ask("POST", "/containers/create", '{"Image": "clash"}')[0], 409)
        self.assertEqual((self.book.known, self.book.failed), ({}, ["label1"]))

    def test_if_it_cannot_be_written_down_compose_does_not_go_on(self):
        def full(*_):
            raise OSError("no room")
        door = self.door()
        self.book.made = full
        with door, self.assertRaises((http.client.HTTPException, OSError)):
            self.ask("POST", "/containers/create", '{"Image": "a"}')

    def test_one_of_somebody_else_is_not_touched(self):
        self.book.known["label0"] = "ours"
        with self.door():
            for method, path in (("POST", "/v1.50/containers/theirs/start"), ("DELETE", "/containers/theirs?force=1"), ("PUT", "/v1.50/containers/theirs/archive")):
                self.assertEqual(self.ask(method, path)[0], 409)
            self.assertEqual(Docker.seen, [])
            for method, path in (("POST", "/v1.50/containers/ours/start"), ("GET", "/v1.50/containers/theirs/json"), ("GET", "/containers/json"), ("POST", "/networks/x/connect")):
                self.assertEqual(self.ask(method, path)[0], 200)

    def test_the_id_is_known_before_docker_hangs_up(self):
        with self.door():
            began = time.monotonic()
            self.assertEqual(self.ask("POST", "/containers/create?name=slow", "{}")[0], 201)
            self.assertLess(time.monotonic() - began, 2)
            self.assertEqual(self.book.known, {"label1": "abc"})

    def test_nothing_is_written_down_after_it_closes(self):
        with self.door():
            line = socket.socket(socket.AF_UNIX)
            self.addCleanup(line.close)
            line.connect(str(self.root / "door"))
            line.sendall(b"POST /containers/create?name=never HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")
            while not Docker.seen:
                time.sleep(0.01)
            began, workers = time.monotonic(), threading.active_count()
        self.assertLess(time.monotonic() - began, 2)
        self.assertLess(threading.active_count(), workers)
        self.assertEqual((self.book.known, self.book.failed, self.book.n), ({}, [], 1), "it may exist, so its label stays open")

    def test_it_waits_for_what_is_being_written_down(self):
        made, began = self.book.made, threading.Event()
        def slowly(*words):
            began.set()
            time.sleep(0.2)
            made(*words)
        self.book.made = slowly
        with self.door():
            line = socket.socket(socket.AF_UNIX)
            self.addCleanup(line.close)
            line.connect(str(self.root / "door"))
            line.sendall(b"POST /containers/create HTTP/1.1\r\nContent-Length: 2\r\n\r\n{}")
            began.wait(5)
        self.assertEqual(self.book.known, {"label1": "abc"})

    def test_what_docker_says_of_a_path(self):
        with mock.patch.object(host, "DOCKER", str(self.root / "docker")):
            self.assertEqual([host.Host.is_folder(None, "abc", p) for p in ("/a b", "/file", "/nothing")], [True, False, False])
        with mock.patch.object(host, "DOCKER", str(self.root / "no")):
            self.assertFalse(host.Host.is_folder(None, "abc", "/a b"))


if __name__ == "__main__":
    unittest.main()
