# API of the console

JSON over HTTP. Every write needs the headers `Content-Type: application/json` and `X-OCI-Console: 1`. An error is `{"error": "<text for the person>"}`. Sizes are bytes, times are ISO 8601 in UTC, CPU is 0–1. `null` means unknown: show a dash, never zero. Role `viewer` may call every `GET` not marked *admin*.

## Session

| Request | Answer |
|---|---|
| `GET /api/state` (open) | `{setup, setupOpen, user: {name, role, twoFactor, created, lastSeen} \| null, servers: [{id, name, connected}], docker, secure}`. `docker`: how many Docker hosts there are. `setup`: no account yet. `servers`, the Proxmox ones, only when signed in. `secure`: the page came over HTTPS |
| `POST /api/setup` (open) `{name, password}` | `{user}`. Password of 10–200 characters |
| `POST /api/login` (open) `{name, password}` | `{user}`, or `{needCode: true, token}`; then `{token, code}` |
| `POST /api/logout` | `{ok}` |
| `POST /api/account/password` `{current, password}` | `{ok}`; every session of the account ends |
| `POST /api/account/totp` | `{secret, uri}` |
| `POST /api/account/totp/confirm` `{code}` · `DELETE /api/account/totp` `{password}` | `{ok}` |
| `GET/POST /api/users`, `PUT/DELETE /api/users/:name` *admin* | `[user]`. `POST {name, password, role}`, `PUT {role?, password?, resetTwoFactor?}` |

Status `401`: sign in. `403`: not allowed. `409`: the host refused, show the text. `429`: locked for a while. `503`: something does not answer.

## AI agents *admin*

| Request | Answer |
|---|---|
| `GET /api/agents` | `{tokens: [{id, name, created, lastUsed}], activity: [{at, agent, tool, target, error}]}`. Times are in milliseconds here, and `lastUsed` may be up to an hour old, or `null`. `activity` has the last 200 changes that agents asked for, newest first; `error` is `null` when it was accepted |
| `POST /api/agents` `{name}` | `{id, name, created, lastUsed, token}`. The only time that `token` is given. `400` if the name is taken or not valid |
| `DELETE /api/agents/:id` | The same as `GET`. The token stops working at once |

`POST /mcp` is the Model Context Protocol, with `Authorization: Bearer <token>`: JSON-RPC 2.0, one JSON answer, no streams and no sessions. `tools/list` describes each tool. They make the requests of this page as an admin called `agent:<name>`. A token is good for nothing else.

## Version

| Request | Answer |
|---|---|
| `GET /api/version` | `{current, enabled, everyHours, latest, available, notes, url, checkedAt, error, programs, self}` |
| `POST /api/version/check` `{}` or `{program: false}` *admin* | Looks now, and the same answer. With `program: false`, the programs on the Proxmox servers are left as they are |

- `latest`, `notes` and `url` come from the releases of the project. `notes` is plain text with Markdown marks: never show it as HTML.
- `programs`: by the ID of each Proxmox server, `{version, state, error}` of the program on it, or `null`. `state`: `current`, `waiting` (something is changing), `updating`, `failed` or `by-hand` (too old to update itself).
- `self`: `{host, name, image, tag, ready}`, the container of this console when its host is one of the Docker hosts. With `ready: true` it is updated like any other app, with the requests of Docker. The console goes away for a moment and the host ends the work.

## Proxmox servers *admin*

Each server has an `id` that never changes, made from its first name: letters, numbers and dashes. An app is always told by its server and its number, because two servers may have the same number.

| Request | Answer |
|---|---|
| `GET /api/servers` | `[{id, name, url, host, port, certificate, hostKey, connected, only}]` |
| `POST /api/servers/probe` `{url, port}` | `{url, host, port, certificate: {fingerprint, name, until}, hostKey, publicKey, command}`. Nothing is sent to the host; the person confirms both, and runs `command` there once, as root. It lets that key in for 20 minutes; here it is good for 15 |
| `POST /api/servers` `{url, port, certificate, hostKey, publicKey, id?}` | `{ok, id, name, warnings: [text]}`. Adds a server; with the `id` of one of the list, connects that one again. `409` if that machine is already there with another ID, or if `id` is not that machine: a server never turns into another one. Only one server of each Proxmox cluster can be connected, because they share the keys. Usually takes less than a minute, and 5 at most. The key of the command is used once and taken out of the server, also when something fails, and a warning says it if that could not be done; the one that stays can only talk to the program. `409` if the command was not run there yet: it can be tried again with the same key. `400` if that key is too old, was already used or was offered for something else: start again with `probe` |
| `DELETE /api/servers/:server` | `{ok, command}`. Its containers go on, and the console takes its key and its token out. `command` is what to run there by hand if it did not answer, or `null`. `409` while something is running or waiting there. The same machine gets its `id` back if it is added again |

## Apps

`GET /api/overview`

```json
{
  "servers": [{"id": "pve1", "name": "pve1", "version": "9.3.1", "uptime": 3628800,
    "host": {"cpu": 0.14, "cores": 8, "load": [0.78, 0.64, 0.59],
             "memory": {"used": 31851184128, "total": 67128918016},
             "storages": [{"name": "hdd2", "type": "lvmthin", "used": 9878424780, "total": 1979120929996}]}}],
  "apps": [{
    "kind": "oci", "server": "pve1", "vmid": 9901, "uid": "mq6vmnlxcmlmg2q4twoj", "name": "oci-lab-beszel", "status": "running", "listed": true, "allowed": true,
    "ip": "192.0.2.240", "url": "http://192.0.2.240:8090/", "image": "docker.io/henrygd/beszel",
    "tag": "0.21.1", "digest": "sha256:…",
    "memory": {"used": 9302016, "total": 268435456}, "cpu": 0.003, "cores": 1, "net": {"in": 4900, "out": 2000},
    "uptime": 528, "spark": [0.002, null, 0.004],
    "disks": [{"key": "rootfs", "path": "/", "volume": "hdd2:vm-9901-disk-0", "used": 34308096, "total": 1073741824, "backup": true}],
    "update": {"tag": "0.21.2", "digest": "sha256:…"}, "checkedAt": "2026-12-23T22:00:00Z", "checkError": null,
    "lastBackup": "2026-12-23T21:47:47Z",
    "operation": {"id": "abcdefghij", "kind": "update", "step": "sync", "outcome": null}
  }],
  "sources": {"proxmox": {"pve1": {"proxmox": {"asOf": "…", "error": null, "late": false}, "host": {"asOf": "…", "error": null, "late": false}}}, "docker": {}},
  "queue": [{"id": "abcdefghij", "server": "pve1", "vmid": 9901, "name": "oci-lab-beszel", "tag": "0.21.2", "state": "running"}]
}
```

- `sources`, also those of the Docker hosts: with an `error`, `late: true` means that the source is only slow. It answered less than a minute before, at `asOf`, and those figures still hold. With `late: false` it is down.
- `status`: `running` or `stopped`. `net` is bytes per second. `spark` is CPU over 24 hours, up to 48 points, oldest first.
- An app with `listed: false` can be adopted when `allowed` is true. Its `image`, `tag`, `disks` and `update` are `null`.
- An app with `listed: true` and `image: null` was added without an image. Power, terminal, history, disks and `lastBackup` work; its list of `backups` is empty, and updating, going back, variables, `tags` and `check` answer `409`.
- `update` is `null` when there is nothing newer. `operation` is the one in progress, or one that ended as `needs-attention`.
- `queue[].state` is `waiting`, `running`, the outcome, `refused` (with `error`) or `skipped` (an earlier one did not end well).
- A source with an `error` keeps its last figures, dated by `asOf`. In `sources.proxmox.<server>`, `host` covers `image`, `disks` and `operation`; the rest is `proxmox`. `host` of a server is `null` until it answers for the first time.
- Each server has its own turn in the queue. One that does not answer, or an update that does not end well there, does not hold the others.

| Request | Answer |
|---|---|
| `GET /api/servers/:server/apps/:vmid` | The same app plus `{mac, bridge, gateway, health, ephemeral, backup_storage}`. `health` is `null` for a viewer |
| `GET /api/servers/:server/apps/:vmid/history?range=hour\|day\|week\|month` | `{range, points: [{t, cpu, memory, netIn, netOut, disk}]}`. Gaps are `null`. `disk` is the root disk |
| `POST /api/versions/check` `{}`, `{server}`, `{server, vmid}`, `{host}` or `{host, name}` *admin* | `{checked: [{server, vmid, error} \| {host, name, error}]}`; look at the overview again |
| `GET /api/servers/:server/apps/:vmid/tags` *admin* | `{tags: [text]}`, newest first. A registry slower than 5 seconds gives the last list that was read, or `503` if there is none yet: the reading goes on |
| `GET /api/servers/:server/apps/:vmid/check?tag=` *admin* | `{vmid, tag, digest, update, problems: [{code, message}]}`. An empty list means it can be updated |
| `POST /api/servers/:server/apps/:vmid/power` `{action}` *admin* | `{ok}`. `start`, `shutdown`, `stop`, `reboot` |
| `POST /api/servers/:server/apps/:vmid/execute` `{command, timeout?}` *admin* | `{vmid, code, output, cut}`. Runs it with `/bin/sh` as root inside an app that is on and has no operation, for 60 seconds or up to 300. Both outputs together, 64 KiB at most (`cut`). The values of its variables with names such as `PASSWORD` or `TOKEN` are `***`. What it leaves in the background goes on |
| `GET /api/servers/:server/apps/:vmid/backups` *admin* | `{backups: [{volid, time, tag, digest}]}`, newest first |
| `GET /api/servers/:server/apps/:vmid/variables` *admin* | `{revision, env: {NAME: value}, image: [NAME]}`. `image`: names that come from the image |
| `GET /api/servers/:server/candidates` *admin* | `{candidates: [{vmid, name, ip, data_paths, allowed}]}` |
| `GET /api/servers/:server/candidates/:vmid?image=&tag=` *admin* | What the console works out by itself, to import it: `{vmid, name, running, images, image, tags, tag, suggested, digest, differences, problem, health, backup_storage, stage_storage}`. `images`: likely ones, best first. `tag` is `null` unless it was asked or `suggested`: the container's own variables name it and no other published version fits. A person still confirms it, because files changed by hand leave the variables behind. `differences`: what does not fit that version, without values. `problem`: why the registry could not be asked. The last three are ready for `enroll` |
| `GET /api/servers/:server/candidates/:vmid/compare?image=&digest=` *admin* | `{vmid, image, digest, files, changed, extra, names, extra_names}`. Downloads that version and compares its program files with those of the container: how many it has, how many are different or missing, how many the container has besides, and the first 20 of each. `etc`, `root`, the data folders and what changes while running (`var/lib`, `var/log`…) do not count. Up to 2 minutes. It only reads, and the container can be on or off |
| `GET /api/servers/:server/candidates/:vmid/version?image=` *admin* | The published version whose files are those of the container, or the closest one: `{vmid, image, tag, digest}` and the rest of `compare`. `tag` is `null` if none is close. The dates of the files say which versions to compare, 8 at most. Up to 2 minutes |
| `GET /api/images?q=` *admin* | `{images: [{name, description, official}]}`. A search in Docker Hub |
| `GET /api/servers/:server/image?image=&tag=` *admin* | `{image, tag, digest, env, entrypoint, volumes, ports, user, cwd, signal}` |
| `GET /api/servers/:server/options` *admin* | `{storages: [{name, type, free, apps, backups}], bridges: [name], nextVmid, gateway, prefix}`. For the forms |

## Docker

`GET /api/overview` also carries `at`, when it was put together, `docker: [app]` and `sources.docker: {<host>: {asOf, error, late, machine, machineAt}}`. Without a Proxmox server, but with a Docker host, `servers` and `apps` are empty.

```json
{"kind": "docker", "host": "services", "name": "portainer", "project": "tools", "service": "portainer",
 "status": "running", "health": "healthy", "image": "docker.io/portainer/portainer-ce", "tag": "2.40.0", "digest": "sha256:…",
 "ports": [{"public": 9443, "private": 9443}], "memory": {"used": 41943040, "total": 8589934592}, "cpu": 0.01,
 "uptime": null, "self": false, "built": false, "update": null, "checkedAt": null, "checkError": null, "operation": null}
```

- `status`: `running`, `stopped`, `restarting` or `paused`. `health`: `healthy`, `unhealthy`, `starting`, or `null` when the image has no check. `cpu` is the share of the whole machine, known from the second reading.
- `project` and `service` are `null` without Docker Compose. `self`: the console's own container; it is not switched from here. `built`: Docker says that the image was made on that host, so there are no versions to look for. Before Docker 29.2 it is always `false`.
- `uptime` is `null` in the list. `update` is the newest version of the same kind and major version, or the same tag when it was built again. A local image, or one held to a digest, is never looked up.
- In this list `update` also has `blocked: [{code, message}]`: what stops it from being done here, as the review would say. An empty list means it can be done, and `null` that it could not be known.
- `machine` is the host itself, renewed every 30 seconds, as it was at `machineAt`: `{os, uptime, cores, load, cpu, memory: {used, total}, storages: [{name, used, total}]}`. `storages` are its own disks by where they are mounted, not network folders. It is `null` until it is known, and when the host does not say it.
- `asOf` is when the host was asked, here and in the detail, so the later of the two is the one to believe.
- A host with an `error` keeps its last containers, dated by `asOf`.

| Request | Answer |
|---|---|
| `GET /api/docker/hosts` *admin* | `[{name, address, port, hostKey, from, connected, error}]`. `from`: the only address its key is good from |
| `POST /api/docker/hosts/probe` `{address, port?}` *admin* | `{hostKey, name, publicKey, command}`. `name` is a suggestion, or empty. The person confirms `hostKey` and pastes `command` on the host. Good for 15 minutes |
| `POST /api/docker/hosts` `{name, address, port?, hostKey, publicKey}` *admin* | The host. It limits the key to this console's address, and stores nothing unless Docker and Compose answer |
| `DELETE /api/docker/hosts/:host` *admin* | `{ok, command}`. `command` is `null` when the key was taken off the host; if not, the person runs it there |
| `GET /api/docker/:host/:name` | The app with its `uptime`, plus `{asOf, mounts: [{type, source, target, readOnly}], networks: [{name, ip}]}` |
| `GET /api/docker/:host/:name/logs?lines=&covered=` *admin* | `{lines: [{t, stream, text}]}`, 200 by default and 2000 at most. An app may print its own secrets there; `covered=1` hides the values of its variables with names such as `PASSWORD` |
| `GET /api/docker/:host/:name/tags` *admin* | `{tags}`: the installed one and those of the same kind and major version, the newest first. 409 for a local image or one held to a digest. A slow registry, as in `/api/servers/:server/apps/:vmid/tags` |
| `GET /api/docker/:host/:name/review?tag=` *admin* | What the update would do, without changing anything. The build that the last check found is taken as it is; the registry is asked only about another `tag`, or if that check is more than a day old: `{host, name, revision, services: [{project, service, container, id, ref, to, image_id, restart}], from, to: {ref, tag, digest}, saved: [{source, target, bytes}], outside: [{source, target, reason}], changed: [path], needs, free, ports, problems: [{code, message}]}`. `outside` is not saved: `reason` is `network`, `large`, `shared`, `mount` or `system`. `changed`: files inside the container that an update loses. `services` has every container that runs the same build under the same name, also in other Compose projects: they are updated, and go back, together. `helpers: [{project, service, container, id, ref, image_id, restart, data}]` has the other containers of the project when it has a database: they stop, are saved and start again with the app, and keep their version. `data` is only in the database: where its data is on the host. `version: {project, name, path, services}` is the variable that sets the version, or `null`: the services that follow it change together, each to its own `to` |
| `POST /api/docker/:host/:name/power` `{action}` *admin* | `{ok}`. `start`, `stop`, `restart`. It answers when Docker ends. 409 while an operation touches the container or is beginning on that host. 502 or 503 when the host did not say if it did it: look before trying again |

| `GET /api/docker/:host/:name/review?save=` *admin* | The same review, of going back to a save. It reads the whole save, so it may take minutes; `damaged-save` if it is not as it was made |
| `GET /api/docker/:host/:name/saves` *admin* | `{saves: [{id, time, tag, digest, bytes}], kept: [{operation, path}]}`, newest first. `kept` are folders that may have data that is not in the app: only a person removes them |

## Changes *admin*

Each one starts an operation and answers `{operation}`, its ID. The page makes the ID: 10 characters of `a-z2-7`. Sending the same ID again is safe.

| Request | Body |
|---|---|
| `POST /api/queue` | `{items: [{id, server, vmid, tag, digest}]}` → `{queue, operations}`, with the ID that does each one: if the same build was already waiting, it is that one. One at a time on each server, which stops at its first that does not end as `updated` |
| `DELETE /api/queue/:id` | Only what is still waiting |
| `POST /api/servers/:server/apps/:vmid/rollback` | `{id, volid, confirm}`. `confirm` is the app's name, typed. **It returns the data too** |
| `POST /api/servers/:server/apps/:vmid/delete` | `{id, uid, confirm}`. `uid` is the one of the app shown, from `GET /api/servers/:server/apps/:vmid`; `confirm` is its name, typed. 409 while it is on, or if the number now belongs to another app. **Erases the container and its disks**, after a protected backup of all of them; backups stay. Ends as `untouched` if it has snapshots or anything else a backup would not hold, or if the app was listed long ago without its identity (adopt it again). Do not change the container from Proxmox meanwhile. Also for apps without an image |
| `POST /api/servers/:server/apps/:vmid/variables` | `{id, revision, set: {NAME: value}, remove: [NAME]}` |
| `POST /api/servers/:server/apps` | `{id, vmid, name, image, tag, digest, storage, rootfs_gb, memory_mb, cores, bridge, ip, gateway, env, mounts: [{path, gb}], ephemeral: [path], stateless, backup_storage, health}`. `ip` as `192.0.2.20/24` |
| `POST /api/docker/:host/:name/update` | `{id, tag, digest, revision, accept: {outside: [source], changed: [path]}}`, all from the review. `accept` names everything that will not be saved |
| `POST /api/docker/:host/:name/rollback` | `{id, save, confirm, revision, accept}`. `confirm` is the app's name, typed. **It returns the data too** |
| `POST /api/servers/:server/apps/:vmid/enroll` | `{image, tag, digest, backup_storage, stage_storage, health}` → the app. Immediate |
| The same, for an app whose image is in no registry | `{image: null, backup_storage, health}`, exactly these three. Sending the full details later turns it into a normal app |
| `DELETE /api/servers/:server/apps/:vmid/enroll` | Stops managing it; the container is not touched. Immediate |

`health` is `{type: "http", url, expect?}`, `{type: "tcp", host, port}` or `{type: "running"}`, and must ask the app's own address.

## Debian systems

The Docker hosts themselves (`docker.<host>`) and the Proxmox containers with a whole Debian inside (`lxc.<server>.<vmid>`): what no image updates. New containers appear by themselves. The lists of packages are read twice a day, and nothing is installed unless a person asks.

`System`: `{id, name, host?, server?, vmid?, running, os, waiting, security, kept, broken, restart, error, checkedAt, triedAt, foundAt, operation}`

- `host` for a Docker host; `server` and `vmid` for a container.
- `waiting`: updates to install, of which `security` are of security. `checkedAt` is `undefined` until the first check that worked; `error` says why the last one did not.
- `restart`: `null`, or `{kernel, programs: [name], asked}` while a restart is pending: the new kernel that waits, the programs that still run with replaced files, and whether Debian itself asks for it. It stays until the system restarts.
- `broken`: an installation was left halfway. Updating again finishes it.
- `kept`: names of packages that Debian does not install because that would remove others. Almost always empty.
- `operation`: the update or restart that is running, or `null`.

| Request | Answer |
|---|---|
| `GET /api/systems` | `{systems: [System]}`, also as `systems` in the overview |
| `GET /api/systems/:system` | The same system plus `updates: [{name, from, to, security}]`, security first. `from` is `null` for a package that comes new |
| `POST /api/systems/check` `{}` or `{system}` *admin* | Looks now: `{systems}` |
| `POST /api/systems/:system/update` `{id}` *admin* | `{operation}`. Installs everything that waits. A container gets a snapshot first, `nucleus-<id>`, which goes away after three days or with the next update |
| `POST /api/systems/:system/restart` `{id, confirm}` *admin* | `{operation}`. `confirm` is its name, typed. On a Docker host, all its containers stop meanwhile; if the console is one of them, it comes back and goes on |
| `GET /api/notifications` *admin* | `{discord: true \| false}` |
| `POST /api/notifications` `{discord}` *admin* | The address of a Discord webhook. A message is sent to try it before it is saved, and it is never shown again |
| `POST /api/notifications/test` · `DELETE /api/notifications` *admin* | `{ok}` · `{discord: false}` |

Discord gets one message when new security updates appear in a system, and one when a new container is found.

## Operations

`GET /api/operations` → `{operations: [Operation], sources: {proxmox: {<server>: error}, docker: {<host>: error}}}`, newest first; a source that does not answer is named there and the others still come. `GET /api/operations/:id?from=1` → `Operation` plus `events`.

`Operation`: `{id, kind, server, vmid, name, tag, created, step, outcome, detail, resolved}`. `Event`: `{n, t, step, kind, text}`, with `kind` `step`, `line` or `end`.

| Kind | Steps | Good outcome |
|---|---|---|
| `update` | check image stage stop backup snapshot sync configure start health commit cleanup | `updated` |
| `rollback` | check stage stop backup snapshot sync configure start health commit cleanup | `restored` |
| `variables` | check stop backup snapshot configure start health commit cleanup | `changed` |
| `create` | check image create variables start health publish cleanup | `created` |
| `delete` | check backup destroy cleanup | `deleted` |
| `docker-update` | checking pulling stopping saving saved writing starting testing tidying | `updated` |
| `docker-rollback` | checking pulling stopping saving saved writing restoring starting testing tidying | `restored` |
| `system-update` | install | `updated`, or `failed` |
| `system-restart` | restart | `restarted`, or `failed` |

An operation of Docker has no `server`, `vmid: null`, `app: {host, name}`, `from` (the version before), `containers` (all it touches) and `kept`. A return shows `undoing` and `undo-restoring`. Everything it did stays on the host, in `/var/backups/oci-console/<id>/`.

Others: `untouched` (nothing changed), `rolled-back`, `removed` (a creation that failed left nothing), `needs-attention`. A return shows the extra step `rollback` or `remove`. A deletion cut short before `destroy` ends as `untouched`; after it, it is finished. The app is gone from the overview once it is `deleted`, and `detail` names the backup. The app is off from `stop` to `start`. After `needs-attention`, a person runs on the host the command that the log shows.

`GET /api/live` is a stream of Server-Sent Events:

| Event | Data |
|---|---|
| `overview` | The whole overview, every 5 seconds while someone looks |
| `operation` | `Operation`, when it starts, changes step or ends |
| `log` | `{operation, event}` |

After a cut the browser reconnects by itself and gets what it missed; it may get an event twice, so keep them by `n`. If the console itself restarted, an operation that ended meanwhile does not come: ask for it with `GET /api/operations/:id` on `open`.

## Who uses what

`GET /api/usage` → `{groups: [{name, kind, where, memory, single, parts: [{name, memory}]}], sources: [{name, error}]}`. `kind` is `oci` or `docker`; `where` is the host or the virtual machine. `single`: a Docker app of one container, which could move to OCI. Largest first.

## Storage

`GET /api/storage` → `{servers: [Server]}`: the Proxmox servers first, then each Docker host.

```json
{"id": "docker/media", "kind": "docker", "name": "media", "at": "2026-12-27T06:00:00.000Z", "measuring": false, "error": null, "unused": {"images": 3, "volumes": 1, "bytes": 1700000000},
 "total": 1267123429376, "used": 664095911936, "apps": 664093000000, "other": 2911936, "free": 603027517440, "unplaced": 0,
 "disks": [{"id": "/dev/sdb", "names": ["/data"], "drives": [{"name": "sdb", "model": "ST2000NM012B", "size": 1288490188800, "ssd": false}],
            "total": 1267123429376, "used": 664095911936, "apps": 664093000000, "other": 2911936, "free": 603027517440}],
 "parts": [{"kind": "data", "type": "bind", "source": "/data/media/movies", "disk": "/dev/sdb", "bytes": 211787313152, "users": ["jellyfin", "radarr"]}]}
```

- `id` is `proxmox/<server>` or `docker/<host>`. `apps`, `other` and `free` always add up to `total`, for the server and for each disk. `other` is everything that is not an app: virtual machines, the system, backups.
- `unused` is how much a person could remove from a Docker host, as of the last measure or of the last look at it. The images kept to go back and the volumes that cannot be removed are not counted. `null`: not known, or a Proxmox server.
- A disk of Proxmox is one drive, or several that work together, and `names` are the storages on it. A disk of Docker is a file system, and `names` is where it is mounted.
- Every byte is in one part only. `bytes` is `null` when it could not be measured, and `disk` when it is not on a disk of that list: a folder of the network (`network: true`, never read) or a disk that could not be told. Neither is in the sums; `unplaced` is what was measured without knowing its disk.
- Docker says the size of its images its own way, a little different from the disk, so `apps` is never shown above `used`.
- `at` is when it was measured: every 6 hours, and soon after an operation there or when a new container appears. `null`: never yet, and then it starts by itself. With an `error` the last figures stay. While `measuring` is `true`, ask again every few seconds; a server with many files takes minutes.

| `kind` of a part | In | What it is |
|---|---|---|
| `system`, `data` | Proxmox | A disk of the app `vmid`: `{vmid, key, path, volume}`. `path` is where the app sees it. If two apps have the same one, it counts for the first, and the others say `same: <vmid>` with `bytes: null`. A folder of the host, or an app kept in a folder instead of a disk, is not measured |
| `data` | Docker | A folder (`type` `bind`) or a volume (`volume`): `source` is its path or its name, as in the detail of the app. `users`: every container that sees it. A folder inside another one is a part of its own, not counted in the outer one |
| `image` | Docker | What only the image `source` has. `users`: the containers made with it |
| `layer` | Docker | What the one container in `users` wrote outside its folders |
| `layers` | Docker | What several images have in common. No `users` |
| `unused` | Docker | Images and build cache that no container uses. No `users` |

`POST /api/storage/measure` `{server?}` *admin* → `{measuring: [id]}`. It starts measuring, one server or all, and does not wait. A server with an operation running is left out, or `409` if there is no other.

## What is not used on a Docker host

`GET /api/docker/hosts/:host/unused` *admin* → `{at, place, images, volumes}`. `place` tells this machine from another with the same name. It looks every time, which may take a while with many files. Nothing is ever removed by itself.

- `images`: `{id, tags, names, created, size, own, keeps: [{operation, app, saved, also, with}], revision}`, for images without any container, not even a stopped one. `own` is what is surely free when it goes; the rest is shared with others. Without `tags` it has no name any more. `created` is in seconds. `keeps` says which app could go back to its earlier version with it, `saved` how many bytes of its data are kept with it, and `also` the names of other images that are kept only for that and go too (`with`: their IDs).
- `volumes`: `{name, anonymous, project, created, watchers, bytes, files, newest, inside, revision}`. `inside` are the first names in it and `newest` the date of its latest file, in seconds. One with its data somewhere else, such as a server of files or of backups, is not told: it is not a leftover. `watchers`: containers that have the folder of all the volumes of the host and only read it, or also talk to Docker, such as an agent. Any other that reaches it by its path makes it used.
- The `revision` of an image covers its names, its digests and the saves it is kept for, with their other images. The one of a volume covers the names, sizes and dates of everything in it, so it changes with any usual change; it is not a copy of the content. `null`: it could not be read whole, or has another disk inside, so it cannot be removed from here.

`POST /api/docker/hosts/:host/unused/remove` `{kind, items, place}` *admin* → `{removed: [id], failed: [{id, error}]}`. `kind` is `images` (up to 200: `{id, revision}`) or `volumes` (one: `{name, revision}`), as they were seen: what changed since then, or is used now, stays and is told in `failed`. Removing an image that an app keeps to go back also removes the data saved with it, first of all. If the answer is lost, look again: what is not listed any more was removed, or is used now. `409` while something is running there, or if the host is not the machine of `place` any more.

## Console

WebSocket `GET /api/servers/:server/apps/:vmid/console` *admin*. Binary frames carry the terminal both ways. Text frames are JSON: from the page `{resize: [cols, rows]}`; to the page `{state: "ready" | "closed" | "error", message}`. It is a shell inside the container; an image without one ends as `error` and says so. The first time, the container's console mode in Proxmox changes to `shell`, without a restart.
