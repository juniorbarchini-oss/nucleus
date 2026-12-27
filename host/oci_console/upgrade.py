"""Replace this program with a newer release of the project.

The console's key can ask for a version and nothing else. What is installed always comes from the releases of the
project, over HTTPS, so whoever holds that key cannot put a program of their own on this host."""
import hashlib
import re
import subprocess
import tarfile
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

from . import VERSION

RELEASES = "https://github.com/juniorbarchini-oss/nucleus/releases/download"
PATTERN = r"\d{1,4}\.\d{1,4}\.\d{1,4}"
MOST = 4 << 20  # bytes


class UpgradeError(Exception):
    pass


def numbers(version):
    return tuple(int(n) for n in version.split("."))


def _get(url, most):
    try:
        with urllib.request.urlopen(url, timeout=60) as answer:  # it follows GitHub to where it keeps the files
            if not answer.url.startswith("https://"):
                raise UpgradeError("The download left HTTPS.")
            raw = answer.read(most + 1)
    except urllib.error.HTTPError as error:
        error.close()
        raise UpgradeError("That release does not have the program of the host." if error.code == 404
                           else f"GitHub answered with an error ({error.code}).") from None
    except OSError:
        raise UpgradeError("GitHub does not answer from the Proxmox server.") from None
    if len(raw) > most:
        raise UpgradeError("The download is larger than expected.")
    return raw


def upgrade(version, get=_get):
    if not re.fullmatch(PATTERN, version, re.ASCII):
        raise UpgradeError("That is not a version.")
    if version == VERSION:
        return version
    if numbers(version) < numbers(VERSION):
        raise UpgradeError(f"The program is already newer: {VERSION}.")
    name = f"nucleus-host-{version}.tar.gz"
    raw = get(f"{RELEASES}/v{version}/{name}", MOST)
    listed = get(f"{RELEASES}/v{version}/{name}.sha256", 1024).decode("ascii", "replace").split()
    if not listed or listed[0] != hashlib.sha256(raw).hexdigest():
        raise UpgradeError("The download is damaged. Try again.")
    with tempfile.TemporaryDirectory(prefix="nucleus-") as folder:
        file = Path(folder, name)
        file.write_bytes(raw)
        inside = Path(folder, "program")
        try:
            with tarfile.open(file) as archive:
                archive.extractall(inside, filter="data")
            found = re.search(r'^VERSION = "([^"]+)"', (inside / "oci_console/__init__.py").read_text(), re.M)
        except (OSError, tarfile.TarError):
            raise UpgradeError("The download could not be opened.") from None
        if not found or found[1] != version:
            raise UpgradeError("The download is not the version that was asked.")
        # Its own session: if the connection is lost, it still ends.
        done = subprocess.run(["/bin/bash", str(inside / "install.sh")], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, start_new_session=True, timeout=240, text=True)
    if done.returncode:
        raise UpgradeError(f"It could not be installed: {done.stdout.strip().splitlines()[-1] if done.stdout.strip() else done.returncode}")
    return version
