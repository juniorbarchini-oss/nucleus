#!/usr/bin/env bash
# Remove the host program. Containers, backups and the history in /var/lib/oci-console stay.
set -euo pipefail
root=${DESTDIR:-}
[[ -n $root || $EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }

lib=$root/usr/local/lib/oci-console
state=$root/var/lib/oci-console
if [[ -d $lib && -d $state ]]; then
	exec 8>"$state/reserve" 9>"$state/lock"
	flock -n 8 && flock -n 9 || { echo "An update is running. Try again when it ends." >&2; exit 1; }
	python3 -I -B - "$lib" "$state" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from oci_console import ops
left = ops.unfinished(sys.argv[2])
if left:
    sys.exit("Unfinished operations: " + ", ".join(f"{o.id} (container {o.vmid})" for o in left)
             + ". Resolve them before removing the program.")
PY
fi

[[ -n $root ]] || systemctl disable --quiet oci-console-recover.service 2>/dev/null || true
rm -rf "$lib"
rm -f "$root"/usr/local/sbin/oci-console "$root"/usr/local/sbin/oci-console-set-options \
	"$root"/etc/systemd/system/oci-console-recover.service
[[ -n $root ]] || systemctl daemon-reload

limits='command="/usr/local/sbin/oci-console remote"'
keys=$(readlink -f "$root/root/.ssh/authorized_keys" || true) # on Proxmox, a link into /etc/pve
if [[ -f $keys ]] && grep -qF "$limits" "$keys"; then
	{ grep -vF "$limits" "$keys" || true; } >"$keys.oci-console"
	chmod 600 "$keys.oci-console" 2>/dev/null || true
	mv "$keys.oci-console" "$keys"
	echo "Removed the console's key."
fi
rm -f "$root/etc/oci-console/token"
if [[ -z $root ]] && pveum user list --output-format json | grep -q '"oci-console@pve"'; then
	pveum user delete oci-console@pve # its token and permissions go with it
	pveum role delete OCIConsole
	pveum role delete OCIConsoleApp
	echo "Removed the console's account."
fi
echo "Removed the program. App list and history were kept in /etc/oci-console and /var/lib/oci-console."
