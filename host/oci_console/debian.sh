# The updates of one Debian: what is waiting, installing it, and whether a restart is pending.
# The console runs it on its Docker hosts, and this program inside the containers: sh -c <this> debian <verb> ...
set -u
export LC_ALL=C.UTF-8 DEBIAN_FRONTEND=noninteractive PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
folder=/var/lib/nucleus unit=nucleus-update

busy() {
	case $(systemctl show --property=ActiveState --value "$unit.service") in
	active | activating | deactivating | reloading) return 0 ;;
	esac
	return 1
}
# One request at a time, whoever asks. It lasts until this script ends.
turn() { exec 9>/run/nucleus-update.lock && flock -w "$1" 9; }
free() { ! busy && [ -z "$(find /run/nucleus-restarting -mmin -3 2>/dev/null)" ]; }
# Another one after each start: a container shares the kernel of its host, but not its first process.
boot() {
	echo "boot $(cat /proc/sys/kernel/random/boot_id)-$(sed 's/.*) //' /proc/1/stat | cut -d' ' -f20)"
}
# Programs that still run with files that an update replaced. Those of Docker's containers are not of this Debian.
stale() {
	for process in /proc/[0-9]*; do
		grep -qE 'docker|containerd|/lxc' "$process/cgroup" 2>/dev/null && continue
		grep -qE ' /usr/(lib|bin|sbin|libexec)/.* \(deleted\)$' "$process/maps" 2>/dev/null && cat "$process/comm" 2>/dev/null
	done | sort -u | sed 's/^/stale /'
}

case $1 in
look)
	if ! command -v apt-get >/dev/null || ! command -v systemctl >/dev/null || [ ! -e /etc/debian_version ]; then
		echo other
		exit 0
	fi
	(. /etc/os-release && echo "os $PRETTY_NAME")
	boot
	if busy || { [ "$2" = fresh ] && ! { turn 5 && free; }; }; then
		echo busy
	elif [ "$2" = fresh ]; then
		said=$(apt-get -o DPkg::Lock::Timeout=60 -o APT::Update::Error-Mode=any update -qq 2>&1 >/dev/null) || echo "failed $(printf '%s\n' "$said" | grep -m1 '^E:' || echo 'The lists could not be read.')"
	fi
	if waiting=$(apt-get -s -o Debug::NoLocking=1 --with-new-pkgs upgrade 2>/dev/null); then
		printf '%s\n' "$waiting" | grep '^Inst '
		# What Debian would not install without removing something else.
		printf '%s\n' "$waiting" | awk '/kept back:$/ { on = 1; next } on && /^ / { for (i = 1; i <= NF; i++) print "kept " $i; next } { on = 0 }'
	else
		echo broken
	fi
	if ! systemd-detect-virt --container --quiet; then
		newest=$(ls /boot/vmlinuz-* 2>/dev/null | sort -V | tail -n1)
		[ -z "$newest" ] || [ "$newest" = "/boot/vmlinuz-$(uname -r)" ] || echo "kernel ${newest#/boot/vmlinuz-}"
	fi
	[ ! -e /run/reboot-required ] || echo asked
	stale
	echo end
	;;
update)
	turn 60 || { echo busy; exit 0; }
	# The same request twice starts it once.
	if [ "$(cat "$folder/id" 2>/dev/null)" = "$2" ]; then
		echo started
		exit 0
	fi
	free || { echo busy; exit 0; }
	mkdir -p -m 700 "$folder" && rm -f "$folder/result" && : >"$folder/log" && echo "$2" >"$folder/id" || exit 1
	# In a unit of its own: it goes on if the connection drops, and if it is Docker that is updated.
	systemd-run --quiet --collect --unit="$unit" --description="Nucleus: updates of Debian" \
		--setenv=DEBIAN_FRONTEND=noninteractive --setenv=LC_ALL=C.UTF-8 /bin/sh -c '
		cd /var/lib/nucleus || exit 1
		{
			apt="apt-get -o DPkg::Lock::Timeout=300 -o Dpkg::Use-Pty=0"
			dpkg --configure -a
			# One source that does not answer does not hold the updates of the others, but it is not a good end.
			$apt -o APT::Update::Error-Mode=any update
			lists=$?
			$apt -y --with-new-pkgs -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold upgrade
			code=$?
			[ $code -ne 0 ] || [ $lists -eq 0 ] || code=99
			echo $code >result.new
		} >>log 2>&1 </dev/null
		mv result.new result' || { rm -f "$folder/id"; exit 1; }
	echo started
	;;
status)
	[ "$(cat "$folder/id" 2>/dev/null)" = "$2" ] || { echo unknown; exit 0; }
	# Asked in this order: a result that appears in between is read the next time.
	if [ -e "$folder/result" ]; then
		echo "ended $(cat "$folder/result")"
	elif busy; then
		echo running
	elif ! turn 5 || busy; then # it is only starting
		echo running
	elif [ -e "$folder/result" ]; then
		echo "ended $(cat "$folder/result")"
	else
		echo cut
	fi
	tail -c "+$3" "$folder/log" | head -c 131072 | base64 -w0 # so that no character is lost on the way
	;;
restart)
	boot
	turn 60 && free || { echo busy; exit 0; }
	touch /run/nucleus-restarting
	# A moment later, so that this answer arrives.
	systemd-run --quiet --collect --on-active=2 systemctl reboot && echo restarting || rm -f /run/nucleus-restarting
	;;
esac
