// Who uses the memory: the OCI apps, and the containers of the Docker hosts.

// The same figure as `docker stats`: without the file cache that the kernel can drop.
export function memoryOf(stats) {
  const { usage, stats: detail } = stats?.memory_stats ?? {};
  if (!Number.isFinite(usage)) return null;
  // Only cgroup v1 has the total_ figure; there, inactive_file leaves out the children.
  const inactive = [detail?.total_inactive_file, detail?.inactive_file].find((n) => n < usage);
  return inactive === undefined ? usage : usage - inactive;
}

const largest = (a, b) => (b.memory ?? -1) - (a.memory ?? -1);

// librenms_db -> db. A name that would be left without a word stays whole.
function partName(name, project) {
  const rest = project && /^[-_]/.test(name.slice(project.length)) && name.startsWith(project) ? name.slice(project.length + 1) : '';
  return /[a-z]/i.test(rest) ? rest : name;
}

export function group(docker, oci) {
  const groups = oci.flatMap(({ name: where, apps }) => apps.map(({ name, memory }) => ({ name, kind: 'oci', where, memory, single: false, parts: [{ name, memory }] })));
  for (const { endpoint, containers } of docker) {
    const projects = new Map();
    for (const { name, project, memory } of containers) {
      // Without a project, a container is a group of its own, even if a project has its name.
      const key = project ?? Symbol(name);
      if (!projects.has(key)) projects.set(key, { name: project ?? name, parts: [] });
      projects.get(key).parts.push({ name: partName(name, project), memory });
    }
    for (const { name, parts } of projects.values()) {
      const memory = parts.some((p) => p.memory !== null) ? parts.reduce((sum, p) => sum + (p.memory ?? 0), 0) : null;
      groups.push({ name, kind: 'docker', where: endpoint, memory, single: parts.length === 1, parts: parts.sort(largest) });
    }
  }
  return {
    groups: groups.sort(largest),
    sources: [...oci.map(({ name, error }) => ({ name, error })), ...docker.map(({ endpoint, error }) => ({ name: endpoint, error }))],
  };
}

export function makeUsage({ docker, oci }) {
  return {
    async read() {
      const [containers, apps] = await Promise.all([docker(), oci()]);
      return group(containers, apps);
    },
  };
}
