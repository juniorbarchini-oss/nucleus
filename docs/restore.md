# Returning an app to an older version by hand

Nucleus returns to the previous version by itself when an update fails. Use this page when an
operation ended as `needs-attention`, or to go back after an update that was already accepted.

Run everything **on the Proxmox host, as root**. The examples use container `9901` and operation
`abcdefghij`. The operation's log shows these same commands with its real values.

## 1. Look before acting

```bash
oci-console follow abcdefghij
pct config 9901
pct listsnapshot 9901
pvesm list pbs --vmid 9901
```

The log names the backup taken just before the update. It is protected, so pruning does not remove it.

## 2. Restore the backup

This **replaces every disk of the container**. Anything written after the backup is lost. If the
container still has something you need, back it up first with `vzdump 9901 --mode stop --storage pbs`.

If `pct config` shows a lock, look for its task before removing it. No task running, no update running:

```bash
pvesh get /nodes/localhost/tasks --source active
oci-console apps
pct unlock 9901      # only if there is a lock and nothing is using it
pct stop 9901        # only if it is running
```

Copy the restore command from the log. It names every disk with its storage and size in GiB, because
otherwise Proxmox puts all of them on `local`, which may not accept containers:

```bash
pct restore 9901 pbs:backup/ct/9901/2026-12-23T18:00:00Z --force 1 \
  --rootfs hdd2:1 --mp0 hdd2:1,mp=/beszel_data,backup=1
```

Run it as root in the host's shell. A restore through an API token drops the `lxc.*` options that
OCI containers need.

## 3. Check it before starting

```bash
pct config 9901
```

- `rootfs` and every `mpN` disk are there.
- `lxc.init.cwd` and `lxc.signal.halt` are there if the app had them.
- `net0` has the same address and MAC.

Then return it to normal. The backup was taken with `onboot: 0`, so restore the original value, and start it only if it was on (the log ends with both commands):

```bash
pct set 9901 --onboot 1
pct start 9901
```

## 4. Tell Nucleus

```bash
oci-console resolve abcdefghij             # only for 'needs-attention'
oci-console adopt 9901 <old tag> <old digest>   # only if the update had been accepted
```

`resolve` also removes the operation's temporary container and download. It does not touch the app.
The backup stays protected: release it from the Proxmox web when you no longer need it.
