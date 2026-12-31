"""The console's account in Proxmox: it can look at everything and act only on the listed apps."""
import json
import os
import tempfile
import time
from pathlib import Path

from . import listing, ops
from .host import ASK
from .run import run

USER, TOKEN = "oci-console@pve", "console"
LIMITS = 'command="/usr/local/sbin/oci-console remote"'  # what marks the console's key
ROLES = {"OCIConsole": "VM.Audit,Datastore.Audit,Sys.Audit,SDN.Audit",
         "OCIConsoleApp": "VM.Audit,VM.PowerMgmt,VM.Console"}


def token(host):
    """Create the account and a new token. Its secret is returned once and kept nowhere."""
    have = {role["roleid"] for role in host.api("/access/roles")}
    for role, privileges in ROLES.items():
        run(["pveum", "role", "modify" if role in have else "add", role, "--privs", privileges], ASK)
    if USER not in {user["userid"] for user in host.api("/access/users")}:
        run(["pveum", "user", "add", USER, "--comment", "OCI Console"], ASK)
    elif TOKEN in {t["tokenid"] for t in host.api(f"/access/users/{USER}/token")}:
        run(["pveum", "user", "token", "remove", USER, TOKEN], ASK)
    made = json.loads(run(["pveum", "user", "token", "add", USER, TOKEN, "--privsep", "1",
                           "--output-format", "json"], ASK))
    name = f"{USER}!{TOKEN}"
    run(["pveum", "acl", "modify", "/", "--roles", "OCIConsole", "--users", USER, "--tokens", name], ASK)
    (ops.private_folder(host.etc) / "token").write_text(name + "\n")
    for file in sorted((host.etc / "apps").glob("*.json")):
        if host.allowed(file.stem) and host.conf(file.stem) is not None:
            listing.grant(host, file.stem)
    return f"{name}={made['value']}"


def leave(host):
    """The console goes away: its token and its key are taken out. The program, the list of apps and the history stay."""
    with ops.lock(host.state, "reserve"), ops.lock(host.state):
        if any(op.outcome is None for op in ops.every(host.state)):
            raise ops.Busy("An operation is not finished on this host.")
        if USER in {user["userid"] for user in host.api("/access/users")} \
                and TOKEN in {t["tokenid"] for t in host.api(f"/access/users/{USER}/token")}:
            run(["pveum", "user", "token", "remove", USER, TOKEN], ASK)
        (host.etc / "token").unlink(missing_ok=True)
        forget_key(host.keys.resolve())  # on Proxmox, a link into /etc/pve


def forget_key(keys):
    """Take the console's key out. Every other one stays, also one that somebody writes meanwhile."""
    for _ in range(5):
        old = keys.read_text() if keys.exists() else ""
        lines = old.splitlines(keepends=True)
        if not any(LIMITS in line for line in lines):
            return
        descriptor, new = tempfile.mkstemp(prefix=keys.name + ".oci-console-", dir=keys.parent)
        try:
            with os.fdopen(descriptor, "w") as file:
                file.write("".join(line for line in lines if LIMITS not in line))
            if keys.read_text() == old:
                return os.replace(new, keys)
        finally:
            Path(new).unlink(missing_ok=True)
        time.sleep(1)
    raise ops.Busy("Something else keeps writing the keys of root. Try again.")
