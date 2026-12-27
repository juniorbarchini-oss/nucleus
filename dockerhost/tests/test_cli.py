import io
import json

from oci_docker import cli
from oci_docker.host import Failed
from oci_docker.journal import Operation
from oci_docker.review import review

from .fake_docker import sha
from .test_engine import OP, Updating


class Verbs(Updating):
    def say(self, *args, request=None):
        out = io.StringIO()
        raw = request if isinstance(request, bytes) else json.dumps(request).encode()
        self.assertEqual(cli.main(list(args), self.host, out, io.BytesIO(raw)), 0)
        lines = [json.loads(line) for line in out.getvalue().splitlines()]
        return lines[0] if len(lines) == 1 else lines

    def wanted(self, **changes):
        return {"name": "web", "tag": "1.2.4", "digest": sha("b"), "revision": review(self.host, "web", "1.2.4", sha("b"))["revision"], "accept": {"outside": [], "changed": []}, **changes}

    def test_from_the_request_to_the_way_back(self):
        request = self.wanted()
        for _ in range(2):
            self.assertEqual(self.say("update", OP, request=request), {"operation": OP})
        self.assertEqual(sum(c[0] == "systemd-run" for c in self.host.calls), 1)
        self.assertEqual(self.say("recover")["operations"][0]["id"], OP)
        self.assertEqual(sum(c[0] == "systemd-run" for c in self.host.calls), 1, "it is being worked on")
        self.assertEqual(self.say("work", OP), [])
        self.host.units.clear()
        status = self.say("status", OP)
        self.assertEqual((status["kind"], status["name"], status["tag"], status["outcome"], status["from"], status["containers"]), ("update", "web", "1.2.4", "updated", "1.2.3", ["web"]))
        self.assertEqual(self.say("operations")["operations"], [status])
        events = self.say("follow", OP)
        self.assertEqual((events[-1]["kind"], events), ("end", self.say("events", OP)["events"]))
        self.assertEqual(self.say("follow", OP, str(len(events))), events[-1])
        seen = self.say("saves", "web")
        self.assertEqual(([(s["id"], s["tag"]) for s in seen["saves"]], seen["kept"], "manifest" in seen["saves"][0]), ([(OP, "1.2.3")], [], False))
        back = self.say("review-save", "web", OP)
        self.assertEqual((back["problems"], back["to"]["tag"]), ([], "1.2.3"))
        self.assertEqual(self.say("rollback", "b" * 10, request={"name": "web", "save": OP, "revision": back["revision"], "accept": {"outside": [], "changed": []}}), {"operation": "b" * 10})
        self.say("work", "b" * 10)
        self.assertEqual(self.say("status", "b" * 10)["outcome"], "restored")
        self.is_old()

    def test_requests_that_are_not_valid(self):
        good = self.wanted()
        bad = [b"", b"[]", b"no", {}, {**good, "more": 1}, {**good, "tag": "a b"}, {**good, "digest": "x"}, {**good, "name": "../x"}, {**good, "accept": {}},
               {**good, "accept": {"outside": [1], "changed": []}}, {**good, "accept": {"outside": "/a", "changed": []}}, {**good, "tag": None}]
        for request in bad:
            self.assertEqual(self.say("update", OP, request=request), {"error": "The request is not valid."}, request)
        for args in (["update", "../../etc"], ["status", "x"], ["nothing"], [], ["events", OP, "-1"], ["events", OP, "²"], ["review", "web"]):
            self.assertIn(self.say(*args, request=good)["error"], ("The request is not valid.", "There is no such operation."), args)
        self.assertEqual(self.say("rollback", OP, request={"name": "web", "save": "c" * 10, "revision": "0" * 64, "accept": good["accept"]}), {"error": "That version is no longer saved on this host."})
        self.assertFalse((self.host.saves / OP).exists())

    def test_the_same_id_for_something_else(self):
        self.say("update", OP, request=self.wanted())
        self.assertEqual(self.say("update", OP, request=self.wanted(digest=sha("c"))), {"error": "That operation ID was already used for something else."})

    def test_a_host_that_cannot_begin(self):
        def refuse(args):
            if args[0] == "systemd-run":
                raise Failed(args, "exited with 1")
        request = self.wanted()
        self.host.on_command = refuse
        self.assertEqual(self.say("update", OP, request=request), {"operation": OP})
        self.assertEqual(self.say("status", OP)["outcome"], "untouched")

    def test_what_cannot_be_read_is_told_and_not_touched(self):
        self.say("update", OP, request=self.wanted())
        path = self.host.saves / OP / "journal.json"
        path.write_text("{half")
        found = self.say("operations")["operations"]
        self.assertEqual([(o["id"], o["outcome"]) for o in found], [(OP, "needs-attention")])
        self.host.units.clear()
        self.host.calls.clear()
        self.assertEqual((self.say("recover"), self.host.calls), ({"operations": [], "failed": []}, []))
        self.assertEqual(path.read_text(), "{half")

    def test_what_a_cut_left_is_taken_up_again(self):
        op = Operation.create(self.host, OP, "update", "web", "1.2.4", {k: v for k, v in self.wanted().items() if k != "name"})
        op.step("checking", "x")
        self.assertEqual(self.say("follow", OP)["step"], "checking", "nobody works on it, so there is nothing to wait for")
        self.assertEqual(self.say("recover")["operations"][0]["id"], OP)
        self.assertEqual(self.host.units, {OP})
        self.say("work", OP)
        self.assertEqual(self.say("status", OP)["outcome"], "untouched")

    def test_one_that_cannot_begin_does_not_stop_the_others(self):
        request = {k: v for k, v in self.wanted().items() if k != "name"}
        for n in "ab":
            Operation.create(self.host, n * 10, "update", "web", "1.2.4", request)
        def refuse(args):
            if args[0] == "systemd-run" and args[-1] == "a" * 10:
                raise Failed(args, "exited with 1")
        self.host.on_command = refuse
        answer = self.say("recover")
        self.assertEqual((len(answer["operations"]), answer["failed"], self.host.units), (2, ["a" * 10], {"b" * 10}))

    def test_the_end_is_told_once_and_always_the_same(self):
        self.say("update", OP, request=self.wanted())
        self.say("work", OP)
        self.host.units.clear()
        path = self.host.saves / OP / "events.jsonl"
        whole = self.say("events", OP)["events"]
        path.write_bytes(b"".join(path.read_bytes().splitlines(keepends=True)[:-1]) + b'{"t": "cut')
        self.assertEqual(self.say("events", OP)["events"], whole)
        self.assertEqual(self.say("follow", OP), whole)
        self.assertEqual(self.say("follow", OP, str(len(whole) + 1)), [])

    def test_switching_a_container(self):
        web = self.host.named("web")
        self.assertEqual((self.say("power", web["Id"], "stop"), web["State"]["Running"]), ({"ok": True}, False))
        self.assertEqual((self.say("power", web["Id"], "restart"), web["State"]["Running"]), ({"ok": True}, True))
        for args in ((web["Id"], "kill"), ("web", "stop")):
            self.assertEqual(self.say("power", *args), {"error": "The request is not valid."})
        self.assertEqual(self.say("power", "0" * 64, "stop"), {"error": "That container is not there any more."})
        self.say("update", OP, request=self.wanted())
        self.assertEqual(self.say("power", web["Id"], "stop"), {"error": "web has an operation that did not finish."})
        self.assertTrue(web["State"]["Running"])

    def test_nothing_begins_while_a_container_is_being_switched(self):
        request = self.wanted()
        with self.host.reserved(shared=True):
            self.assertIn("are changing right now", self.say("update", OP, request=request)["error"])
            self.assertEqual(self.say("power", self.host.named("web")["Id"], "restart"), {"ok": True}, "two containers can be switched at once")
        self.assertEqual(self.say("operations"), {"operations": []})
        with self.host.reserved():
            self.assertIn("are changing right now", self.say("power", self.host.named("web")["Id"], "stop")["error"])

    def test_a_damaged_save_is_not_offered(self):
        self.say("update", OP, request=self.wanted())
        self.say("work", OP)
        self.assertEqual(self.say("review-save", "web", OP)["problems"], [])
        path = self.host.saves / OP / "0.tar"
        raw = bytearray(path.read_bytes())
        raw[600] ^= 1
        path.write_bytes(raw)
        self.assertEqual([p["code"] for p in self.say("review-save", "web", OP)["problems"]], ["damaged-save"])
