"""One command inside a listed app, as root there. An agent asks for it; a person has the terminal."""
import re

from .host import ASK
from .listing import Invalid
from .ops import Busy
from .run import CommandError, run

MOST = 64 << 10  # bytes of output
LONGEST = 300
SECRET = re.compile(r"PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|DSN|DATABASE|_URL|_URI", re.IGNORECASE)
# Both outputs together and never more than MOST, then a line with the code of the command.
SCRIPT = f"""{{ code=$( {{ {{ (eval "$1") 2>&1 3>&- 4>&-; echo $? >&4; }} </dev/null | head -c {MOST + 1} >&3; }} 4>&1 ); }} 3>&1
printf '\\n%s' "$code"
"""


def secrets(conf):
    """Values of the variables that look like a secret, longest first: one may be part of another."""
    return sorted({v for k, v in conf.env().items() if SECRET.search(k) and len(v) >= 6}, key=len, reverse=True)


def execute(host, vmid, wanted):
    command, timeout = wanted.get("command"), wanted.get("timeout", 60)
    if set(wanted) - {"command", "timeout"} or not isinstance(command, str) or not command.strip() or "\0" in command or len(command) > 16000:
        raise Invalid("The command is not valid.")
    if type(timeout) is not int or not 1 <= timeout <= LONGEST:
        raise Invalid(f"The time for the command must be between 1 and {LONGEST} seconds.")
    app = host.app(vmid)
    if not host.running(app["vmid"]):
        raise Busy("The container is off. Start it first.")
    hidden = secrets(host.conf(vmid))
    try:
        said = run(["pct", "exec", app["vmid"], "--", "/bin/sh", "-c", SCRIPT, "sh", command], timeout, secrets=hidden)
    except CommandError as error:
        if error.code == 127:
            raise Invalid("This image has no shell, so no command can run in it.") from None
        if error.code is None:
            raise Busy(f"The command did not end in {timeout} seconds and was stopped.") from None
        raise Busy("Proxmox could not run the command in the container.") from None  # its words would repeat the command
    output, _, code = said.rpartition("\n")
    cut = len(output.encode()) > MOST
    for value in hidden:
        output = output.replace(value, "***")
    return {"vmid": app["vmid"], "code": int(code) if code.isdigit() else None, "output": output[:MOST], "cut": cut}
