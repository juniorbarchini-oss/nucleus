"""One command inside a listed app, as root there. An agent asks for it; a person has the terminal."""
import re

from .listing import Invalid, must_be_idle
from .ops import Busy
from .run import CommandError, run

MOST = 64 << 10  # bytes of output
SPARE = 8 << 10  # read besides, so that a secret is never cut in two before it is covered
LONGEST = 300
SECRET = re.compile(r"PASS|SECRET|TOKEN|KEY|CREDENTIAL|AUTH|DSN|DATABASE|_URL|_URI", re.IGNORECASE)
# The command comes on stdin, so that no list of processes shows it. Both outputs go together and never
# beyond the limit, then a line with the code of the command.
SCRIPT = f"""for tool in cat head; do command -v $tool >/dev/null || exit 127; done
command=$(cat)
{{ code=$( {{ {{ (eval "$command") 2>&1 3>&- 4>&-; echo $? >&4; }} </dev/null | head -c {MOST + SPARE} >&3; }} 4>&1 ); }} 3>&1
printf '\\n%s' "$code"
"""


def secrets(conf):
    """Values of the variables that look like a secret, longest first: one may be part of another."""
    values = {v for k, v in conf.env().items() if SECRET.search(k)}
    return sorted({part for v in values for part in (v, *v.splitlines()) if len(part) >= 4}, key=len, reverse=True)


def execute(host, vmid, wanted):
    command, timeout = wanted.get("command"), wanted.get("timeout", 60)
    if set(wanted) - {"command", "timeout"} or not isinstance(command, str) or not command.strip() or "\0" in command or len(command.encode()) > 16000:
        raise Invalid("The command is not valid.")
    if type(timeout) is not int or not 1 <= timeout <= LONGEST:
        raise Invalid(f"The time for the command must be between 1 and {LONGEST} seconds.")
    app = host.app(vmid)
    must_be_idle(host, vmid)
    if not host.running(app["vmid"]):
        raise Busy("The container is off. Start it first.")
    hidden = secrets(host.conf(vmid))
    try:
        said = run(["pct", "exec", app["vmid"], "--", "/bin/sh", "-c", SCRIPT], timeout, stdin=command, piped=True)
    except CommandError as error:
        if error.code == 127:
            raise Invalid("This image has no shell, or lacks cat and head, so no command can run in it.") from None
        if error.code is None:
            raise Busy(f"The command did not end in {timeout} seconds and was stopped.") from None
        raise Busy("Proxmox could not run the command in the container.") from None  # its words may have a secret
    output, _, code = said.rpartition("\n")
    full = len(output.encode()) >= MOST + SPARE
    for value in hidden:
        output = output.replace(value, "***")
    raw = output.encode()
    return {"vmid": app["vmid"], "code": int(code) if code.isdigit() else None,
            "output": raw[:MOST].decode("utf-8", "ignore"), "cut": full or len(raw) > MOST}
