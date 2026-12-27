"""Reserve, run and recover operations, one at a time on the whole host."""
import contextlib

from . import listing, ops
from .create import Create, valid
from .delete import Delete
from .engine import Refused, Rollback, Variables, Work
from .host import ASK, NotListed
from .run import CommandError, StillRunning, run


KINDS = {"update": Work, "rollback": Rollback, "variables": Variables, "create": Create, "delete": Delete}


def work(host, op):
    return KINDS[op.kind](host, op)


def unit(op_id):
    return f"oci-console-{op_id}.service"


def _reserve(host, vmid, kind, data, new):
    app = listing.with_image(host.app(vmid))
    return ops.Operation.create(host.state, app["vmid"], kind, {**data, "name": app["name"], "app": app}, new)


def reserve(host, vmid, tag, digest, new=None):
    return _reserve(host, vmid, "update", {"image": listing.with_image(host.app(vmid))["image"], "tag": tag, "digest": digest}, new)


def reserve_rollback(host, vmid, volid, new=None):
    return _reserve(host, vmid, "rollback", {"from": volid}, new)


def reserve_delete(host, vmid, wanted, new=None):
    app = host.app(vmid)
    if wanted != {"name": app["name"], "uid": app.get("uid")}:  # asked again here, where nothing can change in between
        raise listing.Invalid("That is not the app that was confirmed, so nothing was deleted.")
    return ops.Operation.create(host.state, app["vmid"], "delete", {"name": app["name"], "app": app}, new)


def reserve_variables(host, vmid, wanted, new=None):
    if (set(wanted) != {"revision", "set", "remove"} or not isinstance(wanted["set"], dict)
            or not isinstance(wanted["remove"], list)
            or not all(isinstance(v, str) for v in [wanted["revision"], *wanted["set"].values(), *wanted["remove"]])):
        raise listing.Invalid("The change of variables is not valid.")
    op = _reserve(host, vmid, "variables", {}, new)
    if op.outcome is None:
        op.keep_input(wanted)
    return op


def reserve_create(host, vmid, wanted, new=None):
    vmid = int(vmid)
    if not host.allowed(vmid):
        raise NotListed(f"This host does not let the console create container {vmid}.")
    app, spec = valid(wanted)
    data = {"image": app["image"], "tag": wanted["tag"], "digest": wanted["digest"], "name": app["name"],
            "app": {"vmid": vmid, **app}, "spec": spec}
    if new:
        with contextlib.suppress(ops.NotFound):
            ops.Operation.load(host.state, new)
            op = ops.Operation.create(host.state, vmid, "create", data, new)
            if op.outcome is None:
                op.keep_input({"set": wanted["env"]})
            return op
    if host.conf(vmid) is not None or (host.pve / "qemu-server" / f"{vmid}.conf").exists():
        raise ops.Busy(f"Number {vmid} is already in use.")
    op = ops.Operation.create(host.state, vmid, "create", data, new)
    op.keep_input({"set": wanted["env"]})
    return op


def perform(host, op, before=lambda step: None):
    with ops.lock(host.state):
        doing = work(host, op)
        try:
            if not doing.permitted():
                raise Refused("The app is no longer as it was when this was requested.")
            doing.forward(before)
        except StillRunning as error:  # nothing is safe to touch while it may be working
            doing.explain()
            op.finish("needs-attention", doing.say(str(error)))
        except Exception as error:  # whatever happened, the app must come back
            reason = str(error) if isinstance(error, (Refused, CommandError)) else f"Unexpected error: {error}."
            doing.undo(doing.say(reason))
    return op


def state(op_id):
    return run(["systemctl", "show", unit(op_id), "--property=ActiveState", "--value"], ASK).strip()


def alive(op):
    # "deactivating" is our own unit after a crash, already without processes, calling recover.
    return state(op.id) in ("active", "activating", "reloading")


def shutting_down():
    try:
        return run(["systemctl", "is-system-running"], ASK).strip() == "stopping"
    except CommandError as error:  # any state other than "running" is an error for systemctl
        return error.tail[-1:] == ["stopping"]


def recover(host, only=None):
    """Finish whatever a crash or a power cut left in the middle."""
    done = []
    if shutting_down():
        return done  # there may be no time; onboot is 0 and the next boot will do it
    try:
        # A new operation exists before its unit does. Holding "reserve" keeps those out of the search.
        with ops.lock(host.state), contextlib.nullcontext() if only else ops.lock(host.state, "reserve"):
            for op in ops.every(host.state):
                if op.outcome is None and only in (None, op.id) and not alive(op):
                    try:
                        work(host, op).undo("The operation was interrupted.")
                    except Exception as error:  # one broken app must not leave the others down
                        op.finish("needs-attention",
                                  f"The operation was interrupted and could not be undone ({type(error).__name__}).")
                    done.append(op)
    except ops.Busy:
        pass
    return done
