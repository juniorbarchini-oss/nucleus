# Nucleus

One web console for the containers of your homelab: OCI application containers on Proxmox VE, and Docker containers on
your other machines.

- **A page for each server**: CPU, memory, storage, its apps and what was done on it.
- **Updates with one button**: it saves the app first, shows each step live, and goes back by itself if the new version does not work.
- **Apps with a database** are stopped, saved and updated together with it.
- **Debian updates**: what is waiting on your Docker hosts and in the Proxmox containers with a whole Debian inside, installed when you say so.
- **Storage**: how much each app takes, and on which disk.
- **Unused**: the images and volumes that nothing uses any more, removed only when you choose them.
- **For AI agents**: Claude, Codex and others can look and work through it, each with its own token.
- **It updates itself**: it says when a new version is out, and one button installs it.

> **Status: young.** It is used every day on the servers of its author. Keep backups that do not depend on it.

## Run the console

It runs in Docker, on a machine that stays on when the Proxmox host is off. Copy [compose.yaml](compose.yaml) to a folder there:

```bash
docker compose up -d
```

1. Open `http://<address>:8090` **within 15 minutes** and create the admin account. After that, restart it to try again.
2. Enter the address of your Proxmox host and confirm its two fingerprints.
3. Paste the command shown there on the host, as `root`. It lets the console in for 20 minutes, to install the program
   below. That key is then taken out, and no password is ever asked for.

More servers are added in the same way, in **Settings → Servers**. Taking one out leaves its containers as they are.

To open the console by name, put the name in `ALLOWED_HOSTS`. Without HTTPS in front, the password of your account
crosses your network unencrypted between your browser and the console.

**What the console can do on the host.** Its Proxmox token can look at everything, and switch and open only
the apps you listed. Its SSH key cannot open a shell: it can only send the requests of the program. To limit
which containers it may ever touch, write numbers or ranges in `/etc/oci-console/only`, such as `9900-9999`.

The settings, with the key and the token, are in the `data` volume. Protect its backups.

## Docker hosts

Nothing is installed on them. In **Settings → Docker hosts**, type the address, confirm the host's fingerprint
and paste the command shown there once, as root. It authorizes the console's SSH key, only from the console's
address. Containers appear by themselves, and can be started, stopped, restarted and their logs read.

**That key is root on the Docker host**: protect the console's `data` volume. Removing the host from Settings
takes the key off it; if the host does not answer, the console shows the command to run there.

**Update** works on apps made with Docker Compose whose file is on the host. The console shows what will change
and what cannot be saved, and asks before going on. Then the host does the work, even if the connection drops:

1. Downloads the new version while the app is still running.
2. Stops the app and saves its data in `/var/backups/oci-console/`.
3. Writes the new version in the Compose file and creates the container.
4. Checks that it stays up and healthy. If not, the version and data from before return.

Containers that run the same image and version, also in other Compose projects, are updated together. If one of them
fails, all of them go back.

The host needs Docker Compose, Python 3 with PyYAML, and systemd to update. Without them its apps can still be managed.

Apps with their own PostgreSQL, MariaDB, Redis or Valkey are stopped, saved, updated and brought back together with it.
The database keeps its version. A version written in the `.env` file is changed there, if nothing else uses that line. Volumes without a name go to the new container.

Not updated from here: major versions, apps with other databases, and containers without their Compose file on
the host. The review says why. Network folders, shared ones and those over 5 GB are not saved: the review lists them
under Details.

If the host loses power halfway, the console finishes or undoes the operation when it connects again.

## Debian systems

An image brings its own system. Your Docker hosts do not, nor do the Proxmox containers with a whole Debian or Ubuntu inside.
**Updates → Debian systems** lists them, with the security updates in red. No agent is installed on them: the console
enters the Docker hosts by SSH, and the containers through their Proxmox server. New containers appear by themselves.

The lists of packages are read every 12 hours and with **Check all**. Nothing is installed until you press **Update**:

1. A container gets a snapshot, so its storage must support them. It is removed after three days, or by the next update.
   A Docker host gets none.
2. The updates are installed with the log on screen. The work goes on even if the connection drops.
3. If a restart is needed, the system says so until it is restarted. **Restart** asks for its name first. On a Docker
   host, all its containers stop meanwhile, the console too if it runs there.

Moving to another release, such as Debian 13 to 14, is not done from here. Proxmox VE itself is not updated either.

With a Discord webhook in **Settings → Notifications**, you get one message when new security updates appear, and one
when a new container is found.

## AI agents

Nucleus is also an [MCP](https://modelcontextprotocol.io) server, at `http://<address>:8090/mcp`. Make a token for each agent in
**Settings → AI agents**; it is shown once. In Claude Code, for example, with the token in the variable `NUCLEUS_TOKEN`:

```bash
claude mcp add --transport http nucleus http://<address>:8090/mcp --header "Authorization: Bearer $NUCLEUS_TOKEN"
```

**A token does what an admin does**: look at everything, update, go back, switch apps on and off, change variables, and run
commands inside OCI apps. Give it only to agents that you would let do that. Three things are different:

- Accounts and tokens cannot be seen or changed.
- The values of variables are not given. A new secret is made by Nucleus, and you read it in the page of the app. In logs
  and in the output of a command, only the values of variables with names such as `PASSWORD` or `TOKEN` are covered: other
  secrets may still be there, and a shell can always find them.
- Tools that create or delete say that the agent must ask you first, every time. **This is an instruction to the agent, not a
  lock**: Nucleus cannot know what you answered.

An update or a return needs its review first, and does exactly what the review said. Every change is listed in the same page
with the name of the agent. Docker apps cannot be created or deleted from Nucleus.

## New versions of the console

Every version is a [release](https://github.com/juniorbarchini-oss/nucleus/releases) with its notes. The console asks GitHub
**every 12 hours**, and whenever you press **Check now** in **Settings → About**. Nothing about your installation is sent.
`UPDATE_CHECK=false` turns the 12 hours off.

- **With the button**: add the machine where the console runs in **Settings → Docker hosts**. The console is then updated like
  any other app: its data is saved, and if the new version does not start, the one from before returns.
- **By hand**: write the new version in `compose.yaml`, then `docker compose pull && docker compose up -d`.

The program on the Proxmox server follows by itself. The console can only tell it a version number: the program downloads
that release from this project, checks it and installs it.

## Storage

Every server shows how much of its disks the apps take, where the image and the data of each one are, and which folders
several containers share. What is not of an app is **Other**. Each byte is counted once.

It is measured every 6 hours, after each operation, and with **Measure again**. It only reads, gives way to updates, and
does not enter network folders. Proxmox servers need the program of this version; the console says so if it is older.

## The engine for OCI containers

A small program that runs on the Proxmox host and updates one app **in place**:

1. Downloads the new image by digest and checks it.
2. Stops the app and backs it up.
3. Takes a snapshot.
4. Replaces the root filesystem with the one of the new image. Data disks are not touched.
5. Merges the image's new defaults with your own variables and start command.
6. Starts the app and checks that it answers.

If any step fails, or the power goes out, the app returns to its previous version. The original
container is never destroyed. If a return cannot be completed safely, nothing is deleted and the log
shows [how to restore it by hand](docs/restore.md).

Anything written to the app while the new version is being checked is lost if the update is undone.

When importing an existing OCI container, Nucleus can prefill the image and version from an OCI archive in the
host's local template cache. It uses a versioned Docker Hub, GHCR or Quay reference in the archive, or checks GHCR
using GitHub source and version labels. It compares the container's program files with the archive and verifies the
image at the registry. If it cannot confirm a match, you can enter the image yourself or import for management only.

## Requirements

Proxmox VE 9.1 or later, with `skopeo` and `rsync`. The app must be an unprivileged container, on
storage with snapshots, with its data on its own disks and those disks included in backups.

## Install the program by hand

The console does this for you. To do it yourself, on the Proxmox host, as root:

```bash
host/install.sh [--key "ssh-ed25519 AAAA... console"] [--token]
```

`--token` creates the console's Proxmox account and shows its token once. `host/uninstall.sh` removes everything
except the containers, their backups and the history.

Each app has a file in `/etc/oci-console/apps/<vmid>.json`, which the console writes. Containers without a file are
never touched:

```json
{
  "vmid": 9901,
  "name": "beszel",
  "image": "docker.io/henrygd/beszel",
  "data_paths": ["/beszel_data"],
  "backup_storage": "pbs",
  "stage_storage": "hdd2",
  "health": {"type": "http", "url": "http://192.0.2.10:8090/", "expect": "Beszel", "timeout": 120}
}
```

While an app is being updated, do not change its container in Proxmox or with other tools.

`health.type` is `http`, `tcp` (with `host` and `port`) or `running`.

## Commands

| Command | What it does |
|---|---|
| `oci-console apps` | Lists the apps and their state |
| `oci-console check <vmid> [tag]` | Finds the version behind a tag and what would prevent the update |
| `oci-console update <vmid> <tag> <digest>` | Starts the update and returns its ID |
| `oci-console backups <vmid>` | Lists the backups it can go back to |
| `oci-console rollback <vmid> <backup> <operation>` | Goes back to a backup, **data included** |
| `oci-console terminal <vmid>` | Makes the container's console a shell, if its image has one |
| `oci-console exec <vmid>` | Runs a command inside an app that is on. It reads `{"command", "timeout"}` from its input |
| `oci-console follow <operation> [event]` | Shows the log live, from an event on |
| `oci-console adopt <vmid> <tag> <digest>` | Records which image an existing container has (host only) |
| `oci-console resolve <operation>` | Marks a `needs-attention` operation as solved (host only) |
| `oci-console finish <operation>` | Ends a deletion that was cut and stayed in `needs-attention`, after checking again that it is the same container (host only) |
| `oci-console systems` | Lists the containers with a whole Debian, each with its `uid` |
| `oci-console system-look <vmid> <uid> [fresh]` | Shows the updates waiting in one; `fresh` reads the lists of packages again |
| `oci-console recover` | Finishes interrupted operations. Runs at boot (host only) |

## Try it without a server

```bash
(cd web && npm ci && npm run build)
(cd server && npm ci && node dev/showcase.js 8097 ../web/dist)
```

Opens a lab with invented data at `http://127.0.0.1:8097`, user `admin`, password `demo-password`. Nothing real is touched.

## Tests

```bash
(cd host && python3 -m tests)
(cd server && npm ci && npm test)
(cd dockerhost && python3 -m tests)   # needs PyYAML
```

They use simulated hosts and never touch a real one. The console's API is in [docs/api.md](docs/api.md).

To build the image yourself: `docker compose -f compose.yaml -f compose.dev.yaml up -d --build`.

## Credits and license

[MIT](LICENSE). The sign-in, the check for new versions and part of the styles are adapted from
[Tandem](https://github.com/serversathome/tandem), by Servers@Home. The terminal is [xterm.js](https://xtermjs.org), the pages are
[React](https://react.dev), and the connections use [ssh2](https://github.com/mscdex/ssh2) and [ws](https://github.com/websockets/ws).
Every project, with its license, is in [THIRD_PARTY.md](THIRD_PARTY.md).

Proxmox and Docker are trademarks of their owners. Nucleus is independent and not affiliated with them.
