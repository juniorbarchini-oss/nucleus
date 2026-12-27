import contextlib
import io
import json
import os
import shutil
import subprocess
import threading
import time
from pathlib import Path

from oci_console import VERSION, cli, engine, image, ops, runner
from tests.fake_host import REPO, VMID, HostCase

HOST = Path(__file__).resolve().parents[1]


class CliTest(HostCase):
    def call(self, *args, remote=None):
        out = io.StringIO()
        if remote is not None:
            self.keep("SSH_ORIGINAL_COMMAND")
            os.environ["SSH_ORIGINAL_COMMAND"] = remote
            args = ("remote",)
        with contextlib.redirect_stdout(out):
            code = cli.main([str(a) for a in args], self.host)
        return code, [json.loads(line) for line in out.getvalue().splitlines()]

    @property
    def new(self):
        return self.images["2"].digest

    def test_apps(self):
        code, (answer,) = self.call(remote="apps")
        self.assertEqual(code, 0)
        self.assertEqual(answer["apps"], [{
            "vmid": VMID, "uid": None, "name": "demo", "image": REPO, "running": True, "tag": "1",
            "digest": self.images["1"].digest, "health": self.app["health"], "ephemeral": [], "backup_storage": "pbs", "operation": None}])

    def test_an_app_whose_container_is_gone_does_not_hide_the_others(self):
        (self.dir / "etc/apps/9902.json").write_text(json.dumps({**self.app, "vmid": 9902}))
        _, (answer,) = self.call("apps")
        self.assertEqual([a["running"] for a in answer["apps"]], [True, None])
        self.assertEqual([c[1:] for c in self.calls("pct")], [["list"]], "Proxmox is asked once for all of them")
        (self.dir / "run" / str(VMID)).unlink()
        _, (answer,) = self.call("apps")
        self.assertEqual([a["running"] for a in answer["apps"]], [False, None])

    def test_check(self):
        _, (answer,) = self.call(remote=f"check {VMID} 2")
        self.assertEqual(answer, {"vmid": VMID, "tag": "2", "digest": self.new, "update": True, "problems": []})
        _, (answer,) = self.call("check", VMID)
        self.assertEqual((answer["tag"], answer["update"]), ("1", False))

    def test_check_reports_problems(self):
        self.edit("tags: oci", "tags: web")
        _, (answer,) = self.call("check", VMID, "2")
        self.assertEqual([p["code"] for p in answer["problems"]], ["not-oci"])

    def test_update_starts_a_unit_and_returns_at_once(self):
        code, (answer,) = self.call(remote=f"update {VMID} 2 {self.new}")
        self.assertEqual(code, 0)
        (started,) = self.calls("systemd-run")
        self.assertIn(f"--unit={runner.unit(answer['operation'])}", started)
        self.assertEqual(started[-2:], ["run", answer["operation"]])
        self.assertTrue(self.running())
        self.assertEqual(self.call("run", answer["operation"])[0], 0)
        self.assertEqual(ops.Operation.load(self.host.state, answer["operation"]).outcome, "updated")

    def test_the_program_does_not_narrow_the_modes_of_what_proxmox_creates(self):
        self.addCleanup(os.umask, os.umask(0o022))
        self.call("apps")
        self.assertEqual(os.umask(0o022), 0o022)

    def test_a_repeated_request_returns_the_running_operation(self):
        first = self.call("update", VMID, "2", self.new)[1][0]
        self.assertEqual(self.call("update", VMID, "2", self.new)[1][0], first)
        self.assertEqual(len(self.calls("systemd-run")), 1)

    def test_another_update_meanwhile_is_refused(self):
        self.call("update", VMID, "2", self.new)
        code, (answer,) = self.call("update", VMID, "1", self.images["1"].digest)
        self.assertEqual(code, 1)
        self.assertIn("running", answer["error"])

    def test_unit_that_does_not_start_ends_untouched(self):
        self.fault(**{"systemd-run": True})
        code, (answer,) = self.call("update", VMID, "2", self.new)
        self.assertEqual(code, 1)
        self.assertEqual([o.outcome for o in ops.every(self.host.state)], ["untouched"])

    def test_launch_that_worked_but_answered_late_is_not_called_a_failure(self):
        self.fault(launch="lost")
        code, (answer,) = self.call("update", VMID, "2", self.new)
        self.assertEqual(code, 0)
        self.assertIsNone(ops.Operation.load(self.host.state, answer["operation"]).outcome)

    def test_the_unit_recovers_only_its_own_operation(self):
        op = self.call("update", VMID, "2", self.new)[1][0]["operation"]
        self.assertIn(f"--property=ExecStopPost=/usr/local/sbin/oci-console recover {op}", self.calls("systemd-run")[0])

    def test_recover_at_boot_does_not_race_with_a_new_reservation(self):
        self.reserve()
        with ops.lock(self.host.state, "reserve"):
            self.assertEqual(self.call("recover")[1], [{"recovered": []}])

    def test_an_operation_that_ended_does_not_run_again(self):
        op, before = self.update(), len(self.calls())
        self.assertEqual(self.call("run", op.id)[0], 1)
        self.assertEqual((self.reload(op).outcome, self.calls()[before:]), ("updated", []))

    def test_run_while_the_host_is_busy_ends_untouched(self):
        op = self.reserve()
        with ops.lock(self.host.state):
            self.call("run", op.id)
        self.assertEqual(self.reload(op).outcome, "untouched")

    def test_remote_rejects_anything_outside_the_list(self):
        good = f"update {VMID} 2 {self.new}"
        for bad in ("", "sh", "bash -i", f"{good}; id", f"{good} extra", "update ../x 2 " + self.new, f"update {VMID} 2",
                    f"update {VMID} $(id) {self.new}", f"update {VMID} --help {self.new}", f"check {VMID} 2 3",
                    f"update {VMID} 2 {self.new}\nid", "follow ../../etc", "apps now", "remote", "apps\n"):
            with self.subTest(bad=bad):
                code, (answer,) = self.call(remote=bad)
                self.assertEqual((code, list(answer)), (2, ["error"]))
        self.assertEqual(self.calls("systemd-run"), [])

    def test_local_commands_are_refused_remotely(self):
        for bad in (f"adopt {VMID} 1 {self.new}", "recover", "resolve aaaaaaaaaa", "run aaaaaaaaaa",
                    f"update {VMID} 2 {self.new} --fail-at sync"):
            self.assertEqual(self.call(remote=bad)[0], 2, bad)

    def test_vmid_without_an_app_file_is_refused(self):
        code, (answer,) = self.call(remote=f"update 202 2 {self.new}")
        self.assertEqual(code, 1)
        self.assertIn("not listed", answer["error"])

    def test_tag_digest_and_operation_formats_are_validated(self):
        for args in (("update", VMID, "-x", self.new), ("update", VMID, "2", "sha256:short"), ("follow", "x"),
                     ("follow", "aaaaaaaaaa", "-1")):
            self.assertEqual(self.call(*args)[0], 2, args)

    def test_adopt_records_what_is_installed(self):
        (self.host.state / "installed/9901.json").unlink()
        self.assertEqual(self.call("adopt", VMID, "1", self.images["1"].digest)[0], 0)
        self.assertEqual(image.installed(self.host.state, VMID)["defaults"], self.defaults("1"))

    def test_resolve_lets_the_app_be_updated_again(self):
        self.fault(rsync="fails", rollback="refused")
        op = self.update()
        before = self.conf_file.read_text()
        code, (answer,) = self.call("resolve", op.id)
        self.assertEqual((code, answer["left"]), (0, []))
        self.assertEqual((self.stages(), list((self.dir / "cache").iterdir())), ([], []))
        self.assertEqual(self.conf_file.read_text(), before)
        self.assertEqual(ops.unfinished(self.host.state), [])
        self.assertEqual(self.call("resolve", op.id)[0], 1)

    def test_follow_resumes_from_an_event_number(self):
        op = self.update()
        _, events = self.call("follow", op.id, 3)
        self.assertEqual(events[0]["n"], 3)
        self.assertEqual(events[-1]["kind"], "end")

    def test_follow_ends_without_an_end_event(self):
        op = self.killed("sync")
        _, events = self.call("follow", op.id)
        self.assertEqual(events[-1]["step"], "sync")

    def test_follow_always_ends_with_the_result(self):
        op = self.update()
        log = op.folder / "events.jsonl"
        log.write_text("".join(line + "\n" for line in log.read_text().splitlines()[:-1]))
        _, events = self.call("follow", op.id)
        self.assertEqual((events[-1]["kind"], events[-1]["text"]), ("end", "updated: demo is now on 2."))

    def test_follow_shows_events_as_they_happen(self):
        op = self.reserve()
        unit = self.dir / "units" / runner.unit(op.id)
        unit.write_text("active")

        def later():
            time.sleep(0.3)
            op.step("check")
            op.finish("untouched", "")
        thread = threading.Thread(target=later)
        thread.start()
        _, events = self.call("follow", op.id)
        thread.join()
        self.assertEqual([e["kind"] for e in events], ["step", "end"])

    def test_planned_failures_need_the_laboratory(self):
        args = ("update", VMID, "2", self.new, "--fail-at", "sync")
        self.assertEqual(self.call(*args)[0], 2)
        self.keep("OCI_CONSOLE_LAB")
        os.environ["OCI_CONSOLE_LAB"] = "1"
        self.assertEqual(self.call(remote=" ".join(map(str, args)))[0], 2)
        op = self.call(*args)[1][0]["operation"]
        self.assertEqual(self.calls("systemd-run")[0][-4:], ["run", op, "--fail-at", "sync"])
        self.call("run", op, "--fail-at", "sync")
        self.assertEqual(ops.Operation.load(self.host.state, op).outcome, "rolled-back")


class InstallTest(HostCase):
    def script(self, name, *args):
        return subprocess.run(["bash", HOST / name, *args], env={**os.environ, "DESTDIR": str(self.dir / "root")},
                              capture_output=True, text=True, timeout=30)

    def tree(self):
        root = self.dir / "root"
        return {str(p.relative_to(root)): p.read_bytes() for p in root.rglob("*") if p.is_file()}

    def test_install_twice_then_uninstall(self):
        key = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIexample console"
        first = self.script("install.sh", "--key", key)
        self.assertEqual(first.returncode, 0, first.stderr)
        tree = self.tree()
        line = f'restrict,command="/usr/local/sbin/oci-console remote" {key}\n'
        self.assertEqual(tree["root/.ssh/authorized_keys"].decode(), line)
        self.assertIn("usr/local/lib/oci-console/oci_console/engine.py", tree)
        self.assertIn("etc/systemd/system/oci-console-recover.service", tree)
        self.assertEqual(self.script("install.sh", "--key", key).returncode, 0)
        self.assertEqual(self.tree(), tree)
        (self.dir / "json.py").write_text("raise SystemExit('planted')")
        launched = subprocess.run([self.dir / "root/usr/local/sbin/oci-console"], capture_output=True, text=True,
                                  cwd=self.dir, env={**os.environ, "PYTHONPATH": str(self.dir)})
        self.assertEqual(launched.returncode, 2, launched.stderr)
        self.assertEqual(self.script("uninstall.sh").returncode, 0)
        self.assertEqual([p for p in self.tree() if "oci-console" in p and not p.startswith("var/")], [])
        self.assertEqual(self.tree()["root/.ssh/authorized_keys"], b"")

    def test_install_refuses_a_key_with_options_or_several_lines(self):
        for bad in ('command="x" ssh-ed25519 AAAA', "ssh-ed25519 AAAA x\nssh-ed25519 BBBB", "nonsense"):
            self.assertNotEqual(self.script("install.sh", "--key", bad).returncode, 0)
        self.assertNotIn("root/.ssh/authorized_keys", self.tree())

    def test_other_keys_survive_and_one_without_limits_is_refused(self):
        keys = self.dir / "root/root/.ssh/authorized_keys"
        keys.parent.mkdir(parents=True)
        keys.write_text("ssh-ed25519 AAAAother admin")
        self.assertEqual(self.script("install.sh", "--key", "ssh-ed25519 AAAAmine console").returncode, 0)
        self.assertEqual(self.script("uninstall.sh").returncode, 0)
        self.assertEqual(keys.read_text(), "ssh-ed25519 AAAAother admin\n")
        refused = self.script("install.sh", "--key", "ssh-ed25519 AAAAother console")
        self.assertNotEqual(refused.returncode, 0)
        self.assertIn("already", refused.stderr)

    def test_a_new_key_replaces_the_consoles_earlier_one(self):
        keys = self.dir / "root/root/.ssh/authorized_keys"
        keys.parent.mkdir(parents=True)
        keys.write_text("ssh-ed25519 AAAAother admin")
        for key in ("ssh-ed25519 AAAAone console", "ssh-ed25519 AAAAtwo console"):
            self.assertEqual(self.script("install.sh", "--key", key).returncode, 0)
        self.assertEqual([line.split()[-2] for line in keys.read_text().splitlines()], ["AAAAother", "AAAAtwo"])

    def test_a_program_that_does_not_start_changes_nothing(self):
        self.assertEqual(self.script("install.sh").returncode, 0)
        before = self.tree()
        other = self.dir / "other"
        shutil.copytree(HOST, other, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        (other / "oci_console/cli.py").write_text("import nothing_like_this\n")
        done = subprocess.run(["bash", other / "install.sh"], env={**os.environ, "DESTDIR": str(self.dir / "root")},
                              capture_output=True, text=True, timeout=30)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("Nothing was changed", done.stderr)
        self.assertEqual(self.tree(), before)

    def test_a_cut_at_any_step_leaves_a_program_that_starts(self):
        new = self.dir / "new"  # another version of every file
        shutil.copytree(HOST, new, ignore=shutil.ignore_patterns("tests", "__pycache__"))
        (new / "oci_console/__init__.py").write_text('VERSION = "99.0.0"\n')
        for name in ("bin/oci-console", "bin/oci-console-set-options", "units/oci-console-recover.service"):
            with (new / name).open("a") as file:
                file.write("# 99\n")
        marks = self.dir / "marks"
        marks.mkdir()
        # Each command that writes ends the installation just before it runs, one after another.
        for name in ("rm", "install", "mv", "sync"):
            (marks / name).write_text('#!/bin/bash\nn=$(($(cat "$COUNT") - 1)); echo $n >"$COUNT"; [ $n -gt 0 ] || kill -9 $PPID\n'
                                      f'[ $n -gt 0 ] && exec {shutil.which(name)} "$@"\n')
            (marks / name).chmod(0o755)
        env = {**os.environ, "DESTDIR": str(self.dir / "root"), "PATH": f"{marks}:{os.environ['PATH']}", "COUNT": str(self.dir / "count")}
        cuts = 0
        for step in range(1, 60):
            self.assertEqual(self.script("install.sh").returncode, 0)
            (self.dir / "count").write_text(str(step))
            done = subprocess.run(["bash", new / "install.sh"], env=env, capture_output=True, text=True, timeout=30)
            launched = subprocess.run([self.dir / "root/usr/local/sbin/oci-console", "version"], capture_output=True, text=True)
            told = json.loads(launched.stdout)["version"]
            self.assertIn((launched.returncode, told), ((0, VERSION), (0, "99.0.0")), step)
            if told != VERSION:  # it says that it is the new one only when all the rest is too
                tree = self.tree()
                for name in ("usr/local/sbin/oci-console", "usr/local/sbin/oci-console-set-options", "etc/systemd/system/oci-console-recover.service"):
                    self.assertTrue(tree[name].endswith(b"# 99\n"), (step, name))
            if done.returncode == 0:
                break
            cuts += 1
        self.assertGreater(cuts, 10)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual([p for p in self.tree() if "/new/" in p or p.endswith(".new")], [])

    def test_install_refuses_during_an_update(self):
        self.script("install.sh")
        state = self.dir / "root/var/lib/oci-console"
        with ops.lock(state):
            self.assertNotEqual(self.script("install.sh").returncode, 0)
        ops.Operation.create(state, 9901, "update", {})
        self.assertNotEqual(self.script("install.sh").returncode, 0)
        self.assertIn("usr/local/lib/oci-console/oci_console/engine.py", self.tree())

    def test_uninstall_refuses_while_an_operation_is_unfinished(self):
        self.script("install.sh")
        ops.Operation.create(self.dir / "root/var/lib/oci-console", 9901, "update", {})
        done = self.script("uninstall.sh")
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("usr/local/sbin/oci-console", self.tree())
