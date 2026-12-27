"""Docker's own socket, seen through a door that signs what is made. Compose does not say which
containers it made and which were already there, so what it asks goes through here: each container
that it makes gets a label, which Compose does not look at, and its ID is written down at once."""
import contextlib
import json
import os
import socket
import threading
import urllib.parse
from pathlib import Path

LABEL = "io.oci-console.operation"
DOCKER = "/var/run/docker.sock"
MOST = 64 << 20


class Gate:
    """`book` keeps what is made: label() before each one, made(label, id) or none(label) after it,
    owns(id), and volumes(name), the {folder: volume} that a container has to get. What it does not own is not touched through here, not even started."""

    def __init__(self, path, book, docker=DOCKER, patience=600):
        self.path, self.book, self.docker, self.patience = Path(path), book, docker, patience
        self.lock, self.open, self.workers, self.closed = threading.Lock(), set(), [], False

    def __enter__(self):
        self.path.unlink(missing_ok=True)  # of a cut
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(str(self.path))
        os.chmod(self.path, 0o600)
        self.server.listen(64)
        self.door = threading.Thread(target=self.serve, daemon=True)
        self.door.start()
        return {"DOCKER_HOST": f"unix://{self.path}"}

    def __exit__(self, *_):
        """Nothing goes on, or is written down, after this."""
        with self.lock:
            self.closed = True
            waiting = [self.server, *self.open]
        for one in waiting:
            with contextlib.suppress(OSError):
                one.shutdown(socket.SHUT_RDWR)
        self.door.join()
        for worker in self.workers:
            worker.join()
        self.server.close()
        self.path.unlink(missing_ok=True)

    def serve(self):
        while True:
            try:
                client, _ = self.server.accept()
            except OSError:
                return
            worker = threading.Thread(target=self.one, args=(client,), daemon=True)
            self.workers.append(worker)
            worker.start()

    @contextlib.contextmanager
    def using(self, *sockets):
        with self.lock:
            if self.closed:
                raise OSError("closed")
            self.open.update(sockets)
        try:
            yield
        finally:
            with self.lock:
                self.open.difference_update(sockets)

    def one(self, client):
        """One request for each connection. Anything odd closes it, and Compose fails."""
        with client, socket.socket(socket.AF_UNIX) as docker:
            try:
                with self.using(client, docker):
                    client.settimeout(self.patience)
                    self.answer(client, docker, *read_request(client.makefile("rb")))
            except (OSError, ValueError, TypeError, KeyError):
                return

    def answer(self, client, docker, method, path, headers, body):
        words = urllib.parse.urlsplit(path).path.split("/")
        what = words[words.index("containers") + 1:] if "containers" in words[:3] else []
        making = method == "POST" and what == ["create"]
        if what and not making and method not in ("GET", "HEAD") and not self.book.owns(what[0]):
            said = json.dumps({"message": "somebody else made that container"}).encode()
            return client.sendall(b"HTTP/1.1 409 Conflict\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: %d\r\n\r\n" % len(said) + said)
        if making:
            wanted = json.loads(body)
            name = urllib.parse.parse_qs(urllib.parse.urlsplit(path).query).get("name", [""])[0]
            give(wanted, self.book.volumes(name))
            label = self.book.label()
            wanted["Labels"] = {**(wanted.get("Labels") or {}), LABEL: label}
            body = json.dumps(wanted).encode()
        docker.settimeout(30)
        docker.connect(self.docker)
        kept = [f"{k}: {v}" for k, v in headers if k.lower() not in ("connection", "content-length", "transfer-encoding", "expect")]
        docker.sendall("\r\n".join([f"{method} {path} HTTP/1.1", *kept, "Connection: close", f"Content-Length: {len(body)}", "", ""]).encode("latin-1") + body)
        if not making:
            docker.settimeout(None)  # Compose may listen for long, and closing ends it
            while part := docker.recv(65536):
                client.sendall(part)
            return
        docker.settimeout(self.patience)
        line, headers, body = read_answer(docker.makefile("rb"))
        if line.split()[1] == "201":
            self.book.made(label, json.loads(body)["Id"])
        else:
            self.book.none(label)
        kept = [f"{k}: {v}" for k, v in headers if k.lower() not in ("connection", "content-length", "transfer-encoding")]
        client.sendall("\r\n".join([line, *kept, "Connection: close", f"Content-Length: {len(body)}", "", ""]).encode("latin-1") + body)


def give(wanted, volumes):
    """The volumes without a name that the container had, unless something else goes there now."""
    settings = wanted.get("HostConfig") or {}
    mounts = [{**m, "Source": volumes[m["Target"]]} if m.get("Type") == "volume" and not m.get("Source") and m["Target"] in volumes else m
              for m in settings.get("Mounts") or []]
    taken = {m["Target"] for m in mounts} | {bind.split(":")[1] for bind in settings.get("Binds") or [] if ":" in bind}
    mounts += [{"Type": "volume", "Source": volume, "Target": target} for target, volume in volumes.items() if target not in taken]
    if mounts:
        wanted["HostConfig"] = {**settings, "Mounts": mounts}


def read_answer(stream):
    """As long as it says, without waiting for Docker to hang up."""
    line = stream.readline(65536).decode("latin-1").strip()
    if len(line.split()) < 2:
        raise ValueError("Docker hung up")
    headers = read_headers(stream)
    return line, headers, read_body(stream, headers)


def read_request(stream):
    method, path, _ = stream.readline(65536).decode("latin-1").split()
    headers = read_headers(stream)
    if any(k.lower() == "upgrade" for k, _ in headers):
        raise ValueError("nothing that Compose does here needs it")
    return method, path, headers, read_body(stream, headers)


def read_body(stream, headers):
    known = {k.lower(): v for k, v in headers}
    if "chunked" in known.get("transfer-encoding", "").lower():
        return read_chunks(stream)
    return read_all(stream, int(known.get("content-length") or 0))


def read_headers(stream):
    found = []
    while line := stream.readline(65536).decode("latin-1").strip():
        name, _, value = line.partition(":")
        found.append((name.strip(), value.strip()))
    return found


def read_all(stream, size):
    if not 0 <= size <= MOST:
        raise ValueError("too large")
    data = stream.read(size)
    if len(data) != size:
        raise ValueError("cut short")
    return data


def read_chunks(stream):
    data = b""
    while size := int(stream.readline(1024).split(b";")[0], 16):
        data += read_all(stream, size)
        stream.readline(16)
        if len(data) > MOST:
            raise ValueError("too large")
    read_headers(stream)
    return data
