// Practice data: the size of a real lab, with addresses that lead nowhere. Sizes in MB unless they say otherwise.
const GB = 1e9;
const drive = (name, model, size, ssd) => ({ name, model, size: size * GB, ssd });

export const machines = {
  pve1: { os: 'Proxmox VE 9.3.1', ip: '192.0.2.5', cores: 8, cpu: 0.14, memory: [31850, 67130], days: 42 },
  pve2: { os: 'Proxmox VE 9.3.1', ip: '192.0.2.8', cores: 6, cpu: 0.11, memory: [18420, 33560], days: 19 },
  media: { os: 'Debian GNU/Linux 13 (trixie)', ip: '192.0.2.20', cores: 6, cpu: 0.19, memory: [4700, 12880], days: 21, layers: 2138, unused: 3117 },
  edge: { os: 'Debian GNU/Linux 13 (trixie)', ip: '192.0.2.6', cores: 4, cpu: 0.06, memory: [2250, 6240], days: 14, layers: 836, unused: 2868 },
  services: { os: 'Debian GNU/Linux 13 (trixie)', ip: '192.0.2.30', cores: 4, cpu: 0.09, memory: [2040, 8590], days: 35, layers: 610, unused: 420 },
};
export const disks = {
  pve1: [
    { id: 'sda', names: ['hdd1'], drives: [drive('sda', 'ST2000NM012B', 2000, false)], total: 2000 * GB, used: 712 * GB },
    { id: 'sdb', names: ['hdd2'], drives: [drive('sdb', 'ST2000NM012B', 2000, false)], total: 2000 * GB, used: 10.2 * GB },
    { id: 'sdc', names: ['ssd2'], drives: [drive('sdc', 'SSD 2.5 480G', 480, true)], total: 480 * GB, used: 72.4 * GB },
    { id: 'sdd', names: ['local', 'local-lvm'], drives: [drive('sdd', 'SSD 2.5 480G', 480, true)], total: 480 * GB, used: 57.3 * GB },
  ],
  pve2: [
    { id: 'nvme0n1', names: ['nvme1'], drives: [drive('nvme0n1', 'NVMe SSD 1TB', 1000, true)], total: 1000 * GB, used: 148 * GB },
    { id: 'sda', names: ['local', 'local-lvm'], drives: [drive('sda', 'SSD 2.5 480G', 480, true)], total: 480 * GB, used: 42.5 * GB },
  ],
  media: [
    { id: '/dev/sda1', names: ['/'], drives: [drive('sda', 'QEMU HARDDISK', 43, true)], total: 42.1 * GB, used: 25.3 * GB },
    { id: '/dev/sdb', names: ['/data'], drives: [drive('sdb', 'QEMU HARDDISK', 1288, false)], total: 1267 * GB, used: 664.1 * GB },
  ],
  edge: [{ id: '/dev/nvme0n1p2', names: ['/'], drives: [drive('nvme0n1', 'INTEL HBRPEKNX0101AH', 256, true)], total: 241.6 * GB, used: 17.9 * GB }],
  services: [
    { id: '/dev/sda1', names: ['/'], drives: [drive('sda', 'QEMU HARDDISK', 42, true)], total: 41.5 * GB, used: 15.8 * GB },
    { id: '/dev/sdb', names: ['/data'], drives: [drive('sdb', 'QEMU HARDDISK', 214, true)], total: 210 * GB, used: 35.2 * GB },
  ],
};

// system and data: [storage, MB, where the app sees it]
export const ocis = [
  { server: 'pve1', vmid: 202, name: 'vaultwarden', image: 'docker.io/vaultwarden/server', tag: '1.38.0', update: '1.38.2', ip: '192.0.2.12', port: 80, memory: 148, most: 512, cpu: 0.008, system: ['hdd2', 652], data: ['hdd2', 64, '/data'] },
  { server: 'pve1', vmid: 905, name: 'pihole2', image: 'docker.io/pihole/pihole', tag: '2026.12.0', ip: '192.0.2.7', port: 80, memory: 92, most: 256, cpu: 0.007, system: ['hdd2', 214], data: ['hdd2', 54, '/etc/pihole'] },
  { server: 'pve1', vmid: 304, name: 'router-acs', image: 'ghcr.io/example/router-acs', tag: '0.9.4', ip: '192.0.2.14', port: 8080, memory: 112, most: 256, cpu: 0.011, system: ['hdd2', 127], data: ['hdd2', 83, '/data'] },
  { server: 'pve1', vmid: 9902, name: 'oci-lab-new', image: 'docker.io/henrygd/beszel', tag: '0.21.2', ip: '192.0.2.21', port: 8090, memory: 68, most: 256, cpu: 0.004, system: ['hdd2', 125], data: ['hdd2', 73, '/beszel_data'] },
  { server: 'pve1', vmid: 131, name: 'tandem', status: 'stopped', image: 'ghcr.io/serversathome/tandem', tag: '0.49.2', ip: '192.0.2.18', port: 8080, memory: 0, most: 256, cpu: 0, system: ['hdd2', 335], data: ['hdd2', 68, '/data'] },
  { server: 'pve1', vmid: 9910, name: 'photos-demo', image: 'docker.io/example/photos', tag: '1.0.0', ip: '192.0.2.29', port: 8000, memory: 180, most: 512, cpu: 0.005, system: ['ssd2', 450], data: ['hdd1', 12288, '/photos'] },
];

export const extraOcis = [
  // Deliberately reuses vmid 202 from pve1 with a different name so collisions are obvious.
  { server: 'pve2', vmid: 202, name: 'paperless', image: 'ghcr.io/paperless-ngx/paperless-ngx', tag: '2.14.0', update: '2.14.3', ip: '192.0.2.42', port: 8000, memory: 420, most: 1024, cpu: 0.015, system: ['nvme1', 980], data: ['nvme1', 2048, '/usr/src/paperless/data'] },
  { server: 'pve2', vmid: 410, name: 'gitea', image: 'docker.io/gitea/gitea', tag: '1.23.1', ip: '192.0.2.45', port: 3000, memory: 164, most: 512, cpu: 0.009, system: ['nvme1', 310], data: ['nvme1', 512, '/data'] },
];

const on = (host, project, list) => list.map((c) => ({ host, project, ...c }));
export const containers = [
  ...on('media', 'immich', [
    { name: 'immich_server', image: 'ghcr.io/immich-app/immich-server', tag: 'v3.4.3', update: 'v3.4.4', health: 'healthy', port: 2283, memory: 1220, cpu: 0.042, size: 685 },
    { name: 'immich_machine_learning', image: 'ghcr.io/immich-app/immich-machine-learning', tag: 'v3.4.3', update: 'v3.4.4', health: 'healthy', memory: 380, cpu: 0.021, size: 874 },
    { name: 'immich_postgres', image: 'ghcr.io/immich-app/postgres', tag: '14-vectorchord0.4.3', health: 'healthy', memory: 540, cpu: 0.013, size: 989, database: 'postgres', local: true },
    { name: 'immich_redis', image: 'docker.io/valkey/valkey', tag: '9', health: 'healthy', memory: 28, cpu: 0.002, size: 169, layer: 11, database: 'redis', local: true },
  ]),
  ...on('media', 'media', [
    { name: 'jellyfin', image: 'docker.io/jellyfin/jellyfin', tag: '10.11.4', health: 'healthy', port: 8096, memory: 620, cpu: 0.084, size: 2372 },
    { name: 'radarr', image: 'lscr.io/linuxserver/radarr', tag: '5.21.1', update: '5.22.0', port: 7878, memory: 214, cpu: 0.009, size: 288 },
    { name: 'sonarr', image: 'lscr.io/linuxserver/sonarr', tag: '4.0.14', port: 8989, memory: 196, cpu: 0.008, size: 257, layer: 10 },
    { name: 'qbittorrent', image: 'lscr.io/linuxserver/qbittorrent', tag: '5.0.4', port: 8080, memory: 98, cpu: 0.016, size: 302 },
    { name: 'prowlarr', image: 'lscr.io/linuxserver/prowlarr', tag: '1.32.2', health: 'unhealthy', port: 9696, memory: 184, cpu: 0.003, size: 245 },
    { name: 'jellyseerr', image: 'ghcr.io/seerr-team/seerr', tag: '2.5.1', port: 5055, memory: 210, cpu: 0.002, size: 809, layer: 2 },
    { name: 'flaresolverr', image: 'flaresolverr-patched', tag: 'local', port: 8191, memory: 320, cpu: 0.003, size: 1688, layer: 28, local: true },
    { name: 'media-tailscale-proxy', image: 'docker.io/library/nginx', tag: 'alpine', memory: 36, cpu: 0.001, size: 0 },
  ]),
  { host: 'media', name: 'portainer_agent', status: 'stopped', image: 'docker.io/portainer/agent', tag: 'lts', memory: 0, cpu: 0, size: 192 },
  ...on('edge', 'panel', [
    { name: 'lab-panel-web', image: 'panel-web', tag: 'latest', local: true, health: 'healthy', port: 8088, memory: 44, cpu: 0.005, size: 27 },
    { name: 'lab-panel-collector', image: 'docker.io/library/python', tag: '3-alpine', memory: 38, cpu: 0.007, size: 0, layer: 8 },
    { name: 'lab-panel-world', image: 'docker.io/library/python', tag: '3-alpine', memory: 22, cpu: 0.001, size: 0, layer: 3 },
  ]),
  ...on('edge', 'pihole', [{ name: 'pihole', image: 'docker.io/pihole/pihole', tag: '2026.12.0', health: 'healthy', port: 80, memory: 84, cpu: 0.006, size: 137, layer: 65 }]),
  ...on('edge', 'tandem', [{ name: 'tandem', image: 'ghcr.io/serversathome/tandem', tag: '0.49.2', health: 'healthy', port: 8080, memory: 128, cpu: 0.018, size: 8 }]),
  ...on('edge', 'uptime-kuma', [{ name: 'uptime-kuma', image: 'docker.io/louislam/uptime-kuma', tag: '2.31.1', update: '2.31.4', health: 'healthy', port: 3001, memory: 164, cpu: 0.009, size: 2211 }]),
  ...on('edge', 'oci-console', [{ name: 'oci-console', image: 'localhost/oci-console', tag: 'local', self: true, local: true, health: 'healthy', port: 8099, memory: 60, cpu: 0.004, size: 1 }]),
  ...on('services', 'librenms', [
    { name: 'librenms', image: 'docker.io/librenms/librenms', tag: '26.12.2', update: '26.12.5', health: 'healthy', port: 8000, memory: 310, cpu: 0.034, size: 1120, layer: 20 },
    { name: 'librenms_db', image: 'docker.io/library/mariadb', tag: '11.4', memory: 402, cpu: 0.012, size: 330, database: 'mariadb' },
  ]),
  ...on('services', 'syncthing', [{ name: 'syncthing', image: 'docker.io/syncthing/syncthing', tag: '1.29.2', health: 'healthy', port: 8384, memory: 348, cpu: 0.008, size: 42 }]),
  ...on('services', 'couchdb', [{ name: 'notes-couchdb', image: 'docker.io/library/couchdb', tag: '3.4.2', port: 5984, memory: 102, cpu: 0.003, size: 310 }]),
  ...on('services', 'nebula-sync', [{ name: 'nebula-sync', image: 'ghcr.io/lovelaze/nebula-sync', tag: '0.11.0', update: '0.11.2', blocked: 'Its version is written in a file that other projects use too, so it has to be changed by hand.', memory: 14, cpu: 0.001, size: 24 }]),
  { host: 'services', name: 'portainer', image: 'docker.io/portainer/portainer-ce', tag: '2.40.0', port: 9443, memory: 48, cpu: 0.002, size: 290 },
];

const inside = (host, disk, list) => list.map(([source, size, users, at]) => ({ host, disk, source, size, users, at }));
export const folders = [
  ...inside('media', '/dev/sdb', [
    ['/data/immich/library', 281445, ['immich_server'], '/data'], ['/data/media/movies', 211787, ['jellyfin', 'radarr'], '/movies'], ['/data/media/tv', 153810, ['jellyfin', 'sonarr'], '/tv'],
    ['/data/media', 14422, ['jellyfin'], '/media'], ['/data/downloads', 2628, ['qbittorrent', 'radarr', 'sonarr'], '/downloads'],
  ]),
  ...inside('media', '/dev/sda1', [
    ['/opt/stacks/immich/postgres', 1033, ['immich_postgres'], '/var/lib/postgresql/data'], ['immich_model-cache', 2097, ['immich_machine_learning'], '/cache'],
    ['/opt/stacks/media/appdata/jellyfin', 560, ['jellyfin'], '/config'], ['25ee2cf1c601ca1db12cc788394846f9170d45ce96b7107c30403224c4b82f85', 83, ['jellyfin'], '/cache'],
    ['/opt/stacks/media/appdata/radarr', 149, ['radarr'], '/config'], ['/opt/stacks/media/appdata/sonarr', 80, ['sonarr'], '/config'], ['/opt/stacks/media/appdata/prowlarr', 75, ['prowlarr'], '/config'],
    ['/opt/stacks/media/appdata/qbittorrent', 9, ['qbittorrent'], '/config'], ['/opt/stacks/media/appdata/jellyseerr', 8, ['jellyseerr'], '/app/config'], ['/opt/stacks/media/tailscale-proxy.conf', 0.004, ['media-tailscale-proxy'], '/etc/nginx/conf.d/default.conf'],
  ]),
  ...inside('media', null, [['/mnt/nas/backups', null, ['jellyfin'], '/backups']]),
  ...inside('edge', '/dev/nvme0n1p2', [
    ['/opt/stacks/pihole/etc-pihole', 187, ['pihole'], '/etc/pihole'], ['/opt/stacks/uptime-kuma/data', 82, ['uptime-kuma'], '/app/data'], ['/opt/stacks/tandem/data', 9.7, ['tandem'], '/data'],
    ['panel_panel-data', 0.1, ['lab-panel-collector', 'lab-panel-web', 'lab-panel-world'], '/data'], ['/opt/stacks/panel/web', 0.7, ['lab-panel-web'], '/srv/web'], ['oci-console_data', 0.04, ['oci-console'], '/data'],
  ]),
  ...inside('services', '/dev/sdb', [
    ['/data/syncthing', 31744, ['syncthing'], '/var/syncthing'], ['/data/librenms/db', 794, ['librenms_db'], '/var/lib/mysql'], ['/data/librenms/data', 640, ['librenms'], '/data'], ['/data/couchdb', 380, ['notes-couchdb'], '/opt/couchdb/data'],
  ]),
  ...inside('services', '/dev/sda1', [['portainer_data', 140, ['portainer'], '/data']]),
];
