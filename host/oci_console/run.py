"""Run commands with a deadline, live output and redaction."""
import ctypes
import os
import selectors
import signal
import subprocess
import tempfile
import time

ENV = {"PATH": "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C.UTF-8"}
TAIL = 20
GRACE, LAST_WAIT = 3, 10
PR_SET_CHILD_SUBREAPER = 36
PIPE = 32 << 10  # a new pipe takes 64 KiB


class CommandError(Exception):
    def __init__(self, command, code, tail, reason=""):
        self.command, self.code, self.tail = command, code, tail
        what = reason or f"exited with {code}"
        last = f": {tail[-1]}" if tail else ""
        super().__init__(f"{' '.join(command[:2])} {what}{last}")


class StillRunning(Exception):
    """Something we launched could not be stopped, so nobody knows what it will still change."""


def _descendants():
    children = {}
    for name in os.listdir("/proc"):
        if name.isdigit():
            try:
                with open(f"/proc/{name}/stat") as file:
                    state, parent = file.read().rsplit(")", 1)[1].split()[:2]
            except OSError:
                continue
            if state != "Z":
                children.setdefault(int(parent), []).append(int(name))
    found, look = set(), [os.getpid()]
    while look:
        new = set(children.get(look.pop(), [])) - found
        found |= new
        look += new
    return found


def _stop(process, others):
    """End everything a command started. Proxmox runs its workers in a session of their own, but
    as this process adopts orphans they are still found among its descendants."""
    started = time.monotonic()
    while left := _descendants() - others:
        waited = time.monotonic() - started
        if waited > GRACE + LAST_WAIT:
            raise StillRunning("A Proxmox task could not be stopped.")
        for pid in left:
            try:
                os.kill(pid, signal.SIGTERM if waited < GRACE else signal.SIGKILL)
            except ProcessLookupError:
                pass
        process.poll()
        time.sleep(0.1)
    process.wait()


def run(args, timeout, on_line=None, secrets=(), stdin=None, piped=False):
    """Run args without a shell and return its stdout. Both outputs go to on_line as they arrive.
    `piped` is for a short stdin that a container reads: it may not be let into a file of the host."""
    hidden = sorted({s for s in secrets if s}, key=len, reverse=True)

    def clean(text):
        for secret in hidden:
            text = text.replace(secret, "***")
        return text

    command = [clean(str(a)) for a in args]
    ctypes.CDLL(None).prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0)
    others = _descendants()
    source = None
    if piped:
        data = stdin.encode()
        if len(data) > PIPE:
            raise ValueError("Too long for a pipe.")
        reading, writing = os.pipe()
        source = os.fdopen(reading, "rb")
        os.set_blocking(writing, False)  # nobody reads yet: it fits whole, or it is not sent
        try:
            sent = os.write(writing, data)
        except BlockingIOError:
            sent = 0
        finally:
            os.close(writing)
        if sent != len(data):
            source.close()
            raise CommandError(command, 1, [], "could not get what it reads")
    elif stdin is not None:
        source = tempfile.TemporaryFile()  # never blocks, whatever the size, and has no name on disk
        source.write(stdin.encode())
        source.seek(0)
    try:
        process = subprocess.Popen(
            [str(a) for a in args], stdin=source or subprocess.DEVNULL, stdout=subprocess.PIPE,
            stderr=subprocess.PIPE, env=ENV, start_new_session=True)
    except OSError as error:
        raise CommandError(command, None, [], f"could not start ({error.strerror})") from None
    finally:
        if source:
            source.close()

    deadline = time.monotonic() + timeout
    whole, tail = bytearray(), []
    pending = {process.stdout: bytearray(), process.stderr: bytearray()}

    def emit(raw):
        text = clean(raw.decode("utf-8", "replace")).strip()
        if text:
            tail.append(text)
            del tail[:-TAIL]
            if on_line:
                on_line(text)

    def take(stream, chunk):
        if stream is process.stdout:
            whole.extend(chunk)
        *lines, rest = (bytes(pending[stream]) + chunk.replace(b"\r", b"\n")).split(b"\n")
        pending[stream] = rest
        for line in lines:
            emit(line)

    try:
        with selectors.DefaultSelector() as selector:
            for stream in pending:
                selector.register(stream, selectors.EVENT_READ)
            while selector.get_map():
                left = deadline - time.monotonic()
                if left <= 0:
                    raise TimeoutError
                for key, _ in selector.select(left):
                    chunk = os.read(key.fd, 65536)
                    if chunk:
                        take(key.fileobj, chunk)
                    else:
                        selector.unregister(key.fileobj)
        code = process.wait(max(0.1, deadline - time.monotonic()))
    except (TimeoutError, subprocess.TimeoutExpired):
        _stop(process, others)
        raise CommandError(command, None, tail, f"timed out after {timeout:g} s") from None
    except BaseException:
        _stop(process, others)
        raise
    finally:
        process.stdout.close()
        process.stderr.close()
    for rest in pending.values():
        emit(rest)
    if code:
        raise CommandError(command, code, tail)
    return whole.decode("utf-8", "replace")
