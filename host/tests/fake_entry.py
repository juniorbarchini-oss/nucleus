"""Where every fake tool starts: note the call, and answer the questions the engine asks most.

They are half of all calls, and answering them without the imports of fake_tool.py takes a
third of the time. That is why this file has no json, re or pathlib.
"""
import os
import sys
from _json import encode_basestring_ascii as quoted

ROOT = os.path.dirname(os.path.dirname(sys.argv[0]))


def main():
    name, args = os.path.basename(sys.argv[0]), sys.argv[1:]
    with open(f"{ROOT}/calls.jsonl", "a") as log:
        log.write(f"[{', '.join(map(quoted, [name, *args]))}]\n")
    if name == "pct" and args[0] == "status":
        if not os.path.exists(f"{ROOT}/pve/lxc/{args[1]}.conf"):
            print(f"Configuration file 'nodes/fake/lxc/{args[1]}.conf' does not exist", file=sys.stderr)
            sys.exit(2)
        print("status: " + ("running" if os.path.exists(f"{ROOT}/run/{args[1]}") else "stopped"))
    elif name == "pct" and args[0] == "list":
        print("VMID       Status     Lock         Name                ")
        for file in sorted(os.listdir(f"{ROOT}/pve/lxc")):
            vmid = file.removesuffix(".conf")
            print(f"{vmid:<10} {'running' if os.path.exists(f'{ROOT}/run/{vmid}') else 'stopped':<10} {'':<12} demo")
    elif name == "pvesm" and args[0] == "path":
        print(f"{ROOT}/vols/{args[1].split(':')[1]}")
    elif name == "findmnt" and "--mountpoint" in args:
        if not os.path.islink(args[-1]):
            sys.exit(1)
        print(os.path.realpath(args[-1]))
    else:
        from tests import fake_tool
        fake_tool.main()
