import os
import sys
import time
import unittest

from oci_console.run import CommandError, run


def alive(pid):
    try:
        with open(f"/proc/{pid}/stat") as f:
            return f.read().rsplit(")", 1)[1].split()[0] != "Z"
    except FileNotFoundError:
        return False


class RunTest(unittest.TestCase):
    def test_returns_output(self):
        self.assertEqual(run(["printf", "a\nb"], 5), "a\nb")

    def test_warnings_do_not_mix_with_the_result(self):
        seen = []
        self.assertEqual(run(["sh", "-c", "echo careful >&2; echo '{}'"], 5, on_line=seen.append), "{}\n")
        self.assertEqual(sorted(seen), ["careful", "{}"])

    def test_stdin_reaches_the_command(self):
        self.assertEqual(run(["cat"], 5, stdin="x" * 200000), "x" * 200000)

    def test_arguments_are_never_interpreted_by_a_shell(self):
        self.assertEqual(run(["printf", "%s", "$(id); x"], 5), "$(id); x")

    def test_timeout_kills_the_whole_process_group(self):
        seen = []
        started = time.monotonic()
        with self.assertRaises(CommandError) as caught:
            run(["sh", "-c", "sleep 60 & echo $!; wait"], 0.5, on_line=seen.append)
        self.assertLess(time.monotonic() - started, 10)
        self.assertIn("timed out", str(caught.exception))
        time.sleep(0.1)
        self.assertFalse(alive(int(seen[0])))

    def test_a_worker_in_its_own_session_does_not_outlive_the_timeout(self):
        """Proxmox runs its workers in another session, out of reach of the process group."""
        seen = []
        with self.assertRaises(CommandError):
            run(["sh", "-c", "setsid sh -c 'echo $$; exec sleep 60' & wait"], 0.8, on_line=seen.append)
        self.assertFalse(alive(int(seen[0])))

    def test_a_background_child_holding_the_output_does_not_outlive_the_timeout(self):
        started = time.monotonic()
        with self.assertRaises(CommandError):
            run(["sh", "-c", "sleep 60 & exit 0"], 0.5)
        self.assertLess(time.monotonic() - started, 10)

    def test_secrets_are_redacted_in_lines_and_errors(self):
        seen = []
        with self.assertRaises(CommandError) as caught:
            run(["sh", "-c", "echo value=hunter22; exit 3"], 5, on_line=seen.append, secrets=["hunter22"])
        self.assertEqual(seen, ["value=***"])
        self.assertEqual(caught.exception.code, 3)
        self.assertNotIn("hunter22", str(caught.exception))
        self.assertNotIn("hunter22", repr(caught.exception.command))

    def test_lines_arrive_while_the_command_runs(self):
        times = []
        run([sys.executable, "-u", "-c", "import time;print(1);time.sleep(.6);print(2)"], 5,
            on_line=lambda _: times.append(time.monotonic()))
        self.assertGreater(times[1] - times[0], 0.4)

    def test_carriage_returns_split_progress_into_lines(self):
        seen = []
        run(["printf", "10%%\r20%%\rdone\n"], 5, on_line=seen.append)
        self.assertEqual(seen, ["10%", "20%", "done"])

    def test_missing_program_is_a_command_error(self):
        with self.assertRaises(CommandError):
            run(["no-such-program-here"], 5)

    def test_output_language_is_fixed(self):
        os.environ["LC_ALL"] = "es_ES.UTF-8"
        self.addCleanup(os.environ.pop, "LC_ALL")
        self.assertEqual(run(["sh", "-c", "printf $LC_ALL"], 5), "C.UTF-8")
