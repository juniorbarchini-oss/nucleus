#!/usr/bin/env bash
# Install or upgrade the OCI Console host program. Run as root on the Proxmox host.
#   ./install.sh [--key "ssh-ed25519 AAAA... name"] [--token]
# --token creates the console's account in Proxmox and prints its new token, once.
# DESTDIR installs into a folder instead, without touching services.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=${DESTDIR:-}
key= token=
while [[ $# -gt 0 ]]; do
	case $1 in
	--key) key=${2:?--key needs a public key}; shift 2 ;;
	--token) token=yes; shift ;;
	*) echo "Usage: $0 [--key \"<public key>\"] [--token]" >&2; exit 1 ;;
	esac
done
if [[ -n $key && ( $key == *$'\n'* || ! $key =~ ^(ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp[0-9]+)\ [A-Za-z0-9+/=]+(\ .*)?$ ) ]]; then
	echo "That is not one plain public key." >&2
	exit 1
fi

if [[ -z $root ]]; then
	[[ $EUID -eq 0 ]] || { echo "Run this as root." >&2; exit 1; }
	command -v pct >/dev/null || { echo "This is not a Proxmox VE host." >&2; exit 1; }
	for tool in skopeo rsync python3; do
		command -v "$tool" >/dev/null || { echo "Missing: $tool. Install it with: apt install $tool" >&2; exit 1; }
	done
fi

state=$root/var/lib/oci-console
install -d -m 755 "$root/usr/local/lib/oci-console" "$root/usr/local/sbin" "$root/etc/systemd/system"
install -d -m 700 "$root/etc/oci-console" "$root/etc/oci-console/apps" "$state"

# Keep updates from starting or running while the program is replaced.
exec 8>"$state/reserve" 9>"$state/lock"
if ! flock -n 8 || ! flock -n 9; then
	echo "An update is running. Try again when it ends." >&2
	exit 1
fi
lib=$root/usr/local/lib/oci-console/oci_console
if [[ -d $lib ]] && ! python3 -I -B - "$(dirname "$lib")" "$state" <<'PY'
import sys
sys.path.insert(0, sys.argv[1])
from oci_console import ops
sys.exit(any(op.outcome is None for op in ops.every(sys.argv[2])))
PY
then
	echo "An update was interrupted. Run 'oci-console recover' first." >&2
	exit 1
fi

if [[ -n $key ]]; then
	install -d -m 700 "$root/root/.ssh"
	touch "$root/root/.ssh/authorized_keys"
	keys=$(readlink -f "$root/root/.ssh/authorized_keys") # on Proxmox, a link into /etc/pve
	line="restrict,command=\"/usr/local/sbin/oci-console remote\" $key"
	blob=$(cut -d' ' -f2 <<<"$key")
	if grep -F -- "$blob" "$keys" | grep -qvF 'command="/usr/local/sbin/oci-console remote"'; then
		echo "That key is already allowed for root without limits. Create one only for the console." >&2
		exit 1
	fi
	# The servers of a cluster share the keys and the token, so a second one would cut the first one off.
	if [[ -e $root/etc/pve/corosync.conf && ! -e $root/etc/oci-console/token ]] && grep -qF 'command="/usr/local/sbin/oci-console remote"' "$keys"; then
		echo "Another server of this cluster is already connected. Only one of each cluster can be." >&2
		exit 1
	fi
fi

# A cut at any moment leaves a program that works, the one from before or the new one: everything is
# written apart and tried first, and then takes its place in one step.
new=$(dirname "$lib")/new
rm -rf "$new" "$lib.new" "$lib.old"
install -d -m 755 "$new/oci_console"
install -m 644 "$here"/oci_console/*.py "$here"/oci_console/*.sh "$new/oci_console/"
python3 -I -B - "$new" >/dev/null <<'PY' || { rm -rf "$new"; echo "The new program does not start here. Nothing was changed." >&2; exit 1; }
import sys
sys.path.insert(0, sys.argv[1])
from oci_console.cli import main
sys.exit(main(["version"]))
PY
put() { # <mode> <file> <folder>
	local to=$3/$(basename "$2")
	install -m "$1" "$2" "$to.new"
	sync "$to.new"
	mv -f "$to.new" "$to"
}
# The program itself goes last: it tells the version, so an installation that was cut is still the old
# version and can be asked again. That is why these files must also work with the program from before.
put 755 "$here/bin/oci-console" "$root/usr/local/sbin"
put 755 "$here/bin/oci-console-set-options" "$root/usr/local/sbin"
put 644 "$here/units/oci-console-recover.service" "$root/etc/systemd/system"
if [[ -z $root ]]; then
	systemctl daemon-reload
	systemctl enable --quiet oci-console-recover.service
fi
sync -f "$new"
if [[ -d $lib ]]; then
	python3 -I -B - "$new/oci_console" "$lib" <<'PY'
import ctypes, os, sys
libc = ctypes.CDLL(None, use_errno=True)
AT_FDCWD, EXCHANGE = -100, 2
if libc.renameat2(AT_FDCWD, os.fsencode(sys.argv[1]), AT_FDCWD, os.fsencode(sys.argv[2]), EXCHANGE):
    sys.exit(f"The program could not be replaced: {os.strerror(ctypes.get_errno())}. The one from before stays.")
PY
else
	mv "$new/oci_console" "$lib"
fi
sync -f "$lib"
rm -rf "$new"
echo "Installed the program in $root/usr/local/lib/oci-console and $root/usr/local/sbin/oci-console."

if [[ -n $key ]]; then
	if grep -qxF -- "$line" "$keys"; then
		echo "The console's key was already allowed."
	else
		# The new key replaces the console's earlier one. Any other key stays, also one written just now.
		done= old=$(mktemp)
		for _ in 1 2 3 4 5; do
			cat "$keys" >"$old"
			next=$(mktemp "$keys.oci-console-XXXXXX")
			{ grep -vF 'command="/usr/local/sbin/oci-console remote"' "$old" || true; printf '%s\n' "$line"; } >"$next"
			chmod 600 "$next" 2>/dev/null || true # /etc/pve sets its own modes
			if cmp -s "$keys" "$old"; then mv "$next" "$keys"; done=yes; break; fi
			rm -f "$next"
			sleep 1
		done
		rm -f "$old"
		[[ -n $done ]] || { echo "Something else keeps writing $keys. Try again." >&2; exit 1; }
		echo "Allowed the console's key for root, limited to 'oci-console remote'."
	fi
fi

if [[ -z $root ]]; then
	echo "Enabled oci-console-recover.service."
	echo "List an app by creating /etc/oci-console/apps/<vmid>.json, then run: oci-console adopt <vmid> <tag> <digest>"
fi

if [[ -n $token ]]; then
	exec 8>&- 9>&-
	"$root/usr/local/sbin/oci-console" token
fi
