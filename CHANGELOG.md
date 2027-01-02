# Changelog

## Unreleased

- **AI agents**: Claude, Codex and any other agent that speaks MCP can look and work through Nucleus. Each one has its own token, made in Settings, and every change that it asks for is listed there with its name.
- An agent does what an admin does, except for accounts, tokens and the values of variables. To create or delete something, it is told to ask you first.
- An agent can run a command inside an OCI app.
- Many requests at once to a Docker host are no longer reported as a leak of connections, and the date of the storage is read well on small screens.

## 1.3.0

- Nucleus also looks after the Debian systems that no image updates: your Docker hosts and the Proxmox containers with a whole Debian inside. It shows what is waiting, with the security updates in red, and installs it when you say so, with the log on screen.
- A container gets a snapshot before its updates.
- A system that needs a restart says so until it is restarted, and there is a button for it.
- New containers with Debian are found by themselves.
- Settings has a place for a Discord webhook: you are told about new security updates, once.

## 1.2.0

- **Add server**, in Settings, connects another Proxmox server. You confirm its identity and paste one command there. That key works for 20 minutes and is taken out as soon as the program is installed.
- Nucleus no longer asks for the password of `root`, neither for the first server nor to connect one again.
- **Remove** takes a Proxmox server out of Nucleus, with its key and its token. Its containers are not touched, and if the server is off you get the command to finish by hand.
- A new app and an import let you choose the Proxmox server.

## 1.1.0

- Nucleus can now keep several Proxmox servers apart: each one with its own apps, versions, terminal and queue of updates, even when two of them use the same number for a container. One that is off neither hides nor holds the others. The button to add them comes in the next version.
- Every app has the address of its server, such as `/servers/proxmox/pve1/apps/9901`. The old addresses still work while there is only one Proxmox server.
- What was kept about your server is converted by itself the first time. To go back to an earlier version, use the backup that the update makes.
- When a server is connected again during an update, the update is followed to its end.

## 1.0.5

- Proxmox is no longer shown as disconnected for a few seconds when it closes an idle connection, nor in Settings when it is only slow to answer.
- **Check all**, in Updates, also looks for a new version of Nucleus, and that page shows which one you have and the button to update it.
- The Portainer connection is gone from Settings. Resources reads the Docker hosts directly, so it is no longer needed; a saved Portainer key is deleted.

## 1.0.4

- Importing an OCI container no longer needs you to know the name of its image. When the file that Proxmox downloaded is still on the server, Nucleus compares it with the container, checks it against the published version, and fills in the image and the version for you to confirm.
- If it cannot be sure, it says so, and you can search for the image, type it, or import the container only to manage it.

## 1.0.3

- The list of OCI containers opens again; it was a black page. A page that fails now says so and leaves the menu in place.
- The button that looks for a new version says what it covers: **Check this container** on the page of one, **Check all** in Updates.
- A stack with only one container opens that container directly.
- A new container on a Docker host is measured soon after it appears, instead of up to 6 hours later.
- The version is shown next to the name, and the watermark is on every page.

## 1.0.2

- **Check for updates** on the page of each app looks for a new version of that one only.
- Updating a Docker app installs the version that the last check found. The registry is no longer asked again just before, so a busy one does not stop you there.
- New versions of the apps are looked for every 12 hours, instead of every 6, and whenever you ask.

## 1.0.1

- When a registry is busy ("too many requests"), Nucleus waits a few seconds and asks again, twice. If it still cannot, it says so plainly, and that nothing was changed.
- Images built on the host itself say "Built locally". Nucleus no longer looks for new versions of them, nor shows an error. It needs Docker 29.2 or later on that host, which is what tells where an image came from.

## 1.0.0

The first release.

- A page for each server: CPU, memory, storage, apps and activity.
- OCI containers on Proxmox VE: create, import, update, go back and delete, with a backup and a snapshot before each change.
- Docker containers on other machines: update, go back, start, stop and logs, together with their database when they have one.
- Updates for all the servers in one place, and the images and volumes that nothing uses any more.
- How much each app takes on each disk.
- The console says when a new version is out, looks every 12 hours or when you ask, and updates itself with one button.
