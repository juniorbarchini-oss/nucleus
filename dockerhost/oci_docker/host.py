"""What the program asks of the machine it runs on. The tests put another one in its place."""
import base64
import contextlib
import ctypes
import fcntl
import http.client
import json
import os
import shutil
import socket
import subprocess
import time
import urllib.parse
from pathlib import Path

from .gate import DOCKER, Gate

ENV = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "HOME": "/root", "LC_ALL": "C.UTF-8"}


def sync(folder):
    descriptor = os.open(folder, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


HERE, NO_REPLACE, EXCHANGE = -100, 1, 2
A_FOLDER = 1 << 31  # how Docker says that something is a folder


def rename(old, new, how):
    """What os.rename cannot do: never replace anything, or exchange two names at once."""
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renameat2(HERE, os.fsencode(old), HERE, os.fsencode(new), how):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code), str(new))


STARTS = tuple(map(Path, ("/etc/systemd/system", "/etc/crontab", "/etc/cron.d", "/var/spool/cron/crontabs", "/etc/fstab", "/etc/exports", "/etc/rc.local")))


def listed(folder):
    try:
        return list(folder.iterdir())
    except OSError:
        return []


def unit(op_id):
    return f"oci-console-{op_id}"


class Failed(Exception):
    """A command that did not end well. What it said may carry values of variables, so it is not here."""

    def __init__(self, args, reason):
        words = [a for a in args[:3] if not a.startswith("-")]
        super().__init__(f"{' '.join(words)} {reason}")


class Said(Failed):
    """A command that did not end well, with the words of Docker, for the administrator who asked for it."""

    def __init__(self, words):
        Exception.__init__(self, words)


class Busy(Exception):
    """Somebody else is changing the containers of this host."""


class Host:
    saves = Path("/var/backups/oci-console")
    lock = Path("/run/homelab-container-update.lock")

    def run(self, args, timeout=60, log=None, env=None):
        """The output of a command. With `log`, all it says is also kept there, for a person on the host."""
        try:
            done = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, env={**ENV, **(env or {})}, check=False)
        except subprocess.TimeoutExpired:
            raise Failed(args, f"took more than {timeout} s") from None
        except OSError as error:
            raise Failed(args, f"could not start ({error.strerror})") from None
        if log:
            descriptor = os.open(log, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
            with os.fdopen(descriptor, "ab") as file:
                file.write(f"$ {' '.join(args[:4])}\n".encode() + done.stdout + done.stderr)
        if done.returncode:
            raise Failed(args, f"exited with {done.returncode}")
        return done.stdout.decode("utf-8", "replace")

    def point(self):
        """Called before and after everything that lasts, so that the tests can cut there."""

    def rename(self, old, new):
        """FileExistsError if there is something with the new name."""
        self.point()
        rename(old, new, NO_REPLACE)
        sync(Path(new).parent)
        self.point()

    def exchange(self, one, other):
        """Each one gets the name of the other, and nothing is lost if they are not what was thought."""
        self.point()
        rename(one, other, EXCHANGE)
        sync(Path(other).parent)
        self.point()

    def making(self, op, book):
        """While this lasts, what Compose makes with these variables is signed and told."""
        return Gate(op.folder / "docker.sock", book)

    def start_work(self, op_id):
        """The work belongs to systemd, so it goes on when the connection that asked for it drops."""
        program = Path(__file__).resolve().parents[1] / "run.py"
        self.run(["systemd-run", "--quiet", "--collect", f"--unit={unit(op_id)}", "python3", "-I", str(program), "work", op_id])

    def working(self, op_id):
        state = self.run(["systemctl", "show", "-p", "ActiveState", "--value", unit(op_id)]).strip()
        return state not in ("inactive", "failed")

    @contextlib.contextmanager
    def locked(self):
        """A lock that other updaters on the host may take too. Gives False when somebody else has it."""
        descriptor = os.open(self.lock, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                yield False
            else:
                yield True
        finally:
            os.close(descriptor)

    @contextlib.contextmanager
    def reserved(self, shared=False, patience=20):
        """Who may begin what. An operation is written with this for itself alone; starting or stopping
        a container shares it, so neither begins without seeing the other."""
        if not self.saves.is_dir():
            self.saves.mkdir(parents=True, exist_ok=True, mode=0o700)
            sync(self.saves.parent)
        descriptor = os.open(self.saves / ".lock", os.O_RDWR | os.O_CREAT, 0o600)
        try:
            end = self.monotonic() + patience
            while True:
                try:
                    fcntl.flock(descriptor, (fcntl.LOCK_SH if shared else fcntl.LOCK_EX) | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if self.monotonic() >= end:
                        raise Busy("The containers of this host are changing right now. Try again in a moment") from None
                    self.sleep(0.2)
            yield
        finally:
            os.close(descriptor)

    def tell(self, args, timeout):
        """Do something that an administrator is waiting for."""
        try:
            done = subprocess.run(args, stdin=subprocess.DEVNULL, capture_output=True, timeout=timeout, env=ENV, check=False)
        except (subprocess.TimeoutExpired, OSError):
            raise Failed(args, "did not end") from None
        if done.returncode:
            words = done.stderr.decode("utf-8", "replace").strip().splitlines() or [""]
            raise Said("Docker answered: " + words[0].removeprefix("Error response from daemon: ")[:300])

    def free(self, path):
        path = Path(path)
        while not path.exists():
            path = path.parent
        return shutil.disk_usage(path).free

    def capacity(self, path):
        """(bytes of a file system, bytes in use), or None."""
        try:
            whole = shutil.disk_usage(path)
        except OSError:
            return None
        return whole.total, whole.used

    def weigh(self, paths, patience=600):
        """{path: bytes on its disk}. A file is counted once, for the first path that has it, so the inner
        folders go first. Without the path if it could not be known; files that come and go do not matter."""
        if not paths:
            return {}
        gently = [word for tool in (["nice", "-n", "19"], ["ionice", "-c", "3"]) if shutil.which(tool[0], path=ENV["PATH"]) for word in tool]
        try:
            said = subprocess.run([*gently, "du", "-0", "-s", "-x", "-B1", "--", *paths], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                  stderr=subprocess.DEVNULL, timeout=patience, env=ENV, check=False).stdout
        except subprocess.TimeoutExpired as late:
            said = late.stdout or b""
        except OSError as error:
            raise Failed(["du"], f"could not start ({error.strerror})") from None
        rows = (row.partition(b"\t") for row in said.split(b"\0") if b"\t" in row)
        found = {os.fsdecode(path): int(size) for size, _, path in rows}
        if not found:
            raise Failed(["du"], "could not measure any folder")
        return found

    def docker(self, path):
        """An answer of Docker that its command only gives rounded."""
        line = http.client.HTTPConnection("docker", timeout=120)
        try:
            line.sock = socket.socket(socket.AF_UNIX)
            line.sock.settimeout(120)
            line.sock.connect(DOCKER)
            line.request("GET", path)
            answer = line.getresponse()
            said = json.loads(answer.read())
        except (OSError, ValueError, http.client.HTTPException):
            raise Failed(["docker"], "did not answer") from None
        finally:
            line.close()
        if answer.status != 200:
            raise Failed(["docker"], f"answered with {answer.status}")
        return said

    def same_disk(self, one, other):
        found = []
        for path in map(Path, (one, other)):
            while not path.exists():
                path = path.parent
            found.append(path.stat().st_dev)
        return found[0] == found[1]

    def answers(self, address, port):
        """Whether something accepts connections there."""
        address = {"": "127.0.0.1", "0.0.0.0": "127.0.0.1", "::": "::1"}.get(address, address)
        try:
            socket.create_connection((address, port), 2).close()
            return True
        except OSError:
            return False

    def held(self):
        """Whether a program has the lock of the updates. Looking does not take it."""
        try:
            found = self.lock.stat()
        except FileNotFoundError:
            return False
        name = f"{os.major(found.st_dev):02x}:{os.minor(found.st_dev):02x}:{found.st_ino}"
        return any("->" not in line and name in line.split() for line in Path("/proc/locks").read_text().splitlines())

    monotonic = staticmethod(time.monotonic)
    sleep = staticmethod(time.sleep)

    def is_same(self, pid, target, source):
        """Whether a running container has, at `target`, what the host has now at `source`."""
        try:
            return os.path.samestat(os.stat(f"/proc/{pid}/root{target}"), os.stat(source))
        except OSError:
            return False

    def works_in(self, container, programs):
        """The folder where the main process of a running container is, if it is one of these programs: a
        database stays in the one of its data. A script that started it could be anywhere."""
        process = Path(f"/proc/{container.state.get('Pid') or 0}")
        try:
            return os.readlink(process / "cwd") if (process / "comm").read_text().strip() in programs else None
        except OSError:
            return None

    def leads_away(self, folder):
        """Whether a database keeps a part of its data out of its folder: a link, or a table that is elsewhere."""
        def unknown(error):
            raise error
        try:
            for place, folders, files in os.walk(folder, onerror=unknown):
                if any(name.endswith(".isl") or os.path.islink(os.path.join(place, name)) for name in (*folders, *files)):
                    return True
        except OSError:
            return True
        return False

    def busy(self, folders):
        """Which of these folders a program is working in, or the system starts something from."""
        found, inside = set(), lambda path: {f for f in folders if path == f or path.startswith(f + "/")}
        if not folders:
            return found
        for process in Path("/proc").iterdir():
            if process.name.isdigit():
                for link in (process / "cwd", process / "exe", *listed(process / "fd")):
                    with contextlib.suppress(OSError):
                        found |= inside(os.readlink(link))
        for place in STARTS:
            for path in (place, *listed(place)) if place.is_dir() else (place,):
                with contextlib.suppress(OSError):
                    text = path.read_text("utf-8", "replace")
                    found |= {f for f in folders if f in text}
        return found

    def is_folder(self, container, path):
        """Whether a path of a container is a folder. Docker knows it also when the container is off."""
        line = http.client.HTTPConnection("docker", timeout=30)
        try:
            line.sock = socket.socket(socket.AF_UNIX)
            line.sock.settimeout(30)
            line.sock.connect(DOCKER)
            line.request("HEAD", f"/containers/{container}/archive?{urllib.parse.urlencode({'path': path})}")
            answer = line.getresponse()
            said = json.loads(base64.b64decode(answer.getheader("X-Docker-Container-Path-Stat") or "bnVsbA=="))
            return answer.status == 200 and bool(said) and bool(said["mode"] & A_FOLDER)
        except (OSError, ValueError, KeyError, TypeError, http.client.HTTPException):
            return False
        finally:
            line.close()
