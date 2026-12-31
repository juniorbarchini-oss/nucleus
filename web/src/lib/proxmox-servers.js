// Shared helpers for adding, reconnecting, and removing Proxmox servers.

export const PROXMOX_CMD_NOTE = 'Valid for 20 minutes. Run it once as root on that server (the Proxmox Shell works). The key removes itself when done.';
export const PROXMOX_REMOVE_NOTE = 'Its containers keep running. Nucleus stops showing them and removes its key and token. The program and history stay on the server.';

export function classifyConnectError(err) {
  const status = err?.status;
  const message = err?.message || 'Could not connect to the Proxmox server.';
  if (status === 400) {
    return {
      action: 'restart',
      message: `${message} Probe the server again to generate a new command.`,
    };
  }
  if (status === 409) {
    return {
      action: 'retry',
      message,
    };
  }
  return {
    action: 'retry',
    message,
  };
}

export function buildConnectPayload({ probe, port, targetId = null }) {
  if (!probe) return null;
  const payload = {
    url: probe.url,
    port: Number(port || probe.port || 22),
    certificate: probe.certificate.fingerprint,
    hostKey: probe.hostKey,
    publicKey: probe.publicKey,
  };
  if (targetId) payload.id = targetId;
  return payload;
}

export function proxmoxFormMeta(editingServer) {
  if (editingServer) {
    return {
      mode: 'reconnect',
      title: `Reconnect ${editingServer.name}`,
      subtitle: 'Replaces the connection for this server. Confirm its identity and run the new command once as root.',
      submitLabel: 'Reconnect server',
      badge: 'Reconnect',
    };
  }
  return {
    mode: 'add',
    title: 'Add a Proxmox server',
    subtitle: 'Connects another Proxmox VE server with a one-time setup command. No root password is needed.',
    submitLabel: 'Connect',
    badge: 'New server',
  };
}
