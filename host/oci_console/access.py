"""The console's account in Proxmox: it can look at everything and act only on the listed apps."""
import json

from . import listing, ops
from .host import ASK
from .run import run

USER, TOKEN = "oci-console@pve", "console"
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
