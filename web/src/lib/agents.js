import { DASH, fmtTime } from './format.js';

export const MAX_AGENT_TOKENS = 20;
export const MAX_AGENT_NAME_LEN = 40;
export const TARGET_PREVIEW_LEN = 72;
export const ERROR_PREVIEW_LEN = 96;

// Matches server/agents.js validation rules.
const AGENT_NAME_RE = /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,39}$/u;

export function validateAgentName(raw) {
  const name = typeof raw === 'string' ? raw.trim() : '';
  if (!name) return { valid: false, name: '', error: 'Enter a name for this agent.' };
  if (!AGENT_NAME_RE.test(name)) {
    return {
      valid: false,
      name,
      error: 'Use a name of up to 40 letters, numbers, spaces, dots or dashes.',
    };
  }
  return { valid: true, name, error: '' };
}

export function buildClaudeMcpCommand(token, origin) {
  const base = String(origin || '').trim().replace(/\/+$/, '');
  const safeToken = String(token || '');
  return `claude mcp add --transport http nucleus "${base}/mcp" --header "Authorization: Bearer ${safeToken}"`;
}

export const AGENT_TOOL_LABELS = {
  // Looking
  list_apps: 'List apps',
  list_servers: 'List servers',
  app_details: 'View app details',
  app_history: 'View app history',
  app_logs: 'Read app logs',
  app_versions: 'List app versions',
  list_backups: 'List backups',
  list_variables: 'List variable names',
  list_systems: 'List Debian systems',
  system_details: 'View system details',
  list_operations: 'List operations',
  operation: 'Check operation',
  storage: 'View storage',
  memory_usage: 'View memory usage',
  nucleus_version: 'Check Nucleus version',
  list_unused: 'List unused data',
  list_importable: 'List importable apps',
  identify_importable: 'Identify importable app',
  find_installed_version: 'Find installed version',
  search_images: 'Search images',
  image_details: 'View image details',
  create_options: 'View create options',
  review_update: 'Review update',
  review_rollback: 'Review rollback',
  look_at_new_server: 'Inspect new server',
  // Changes
  check_updates: 'Check updates',
  update_app: 'Update app',
  cancel_queued_update: 'Cancel queued update',
  rollback_app: 'Roll back app',
  power_app: 'Change app power',
  run_command: 'Run command',
  set_variables: 'Change variables',
  update_system: 'Update Debian system',
  restart_system: 'Restart Debian system',
  measure_storage: 'Measure storage',
  import_app: 'Import app',
  stop_managing_app: 'Stop managing app',
  create_app: 'Create app',
  delete_app: 'Delete app',
  remove_unused: 'Remove unused data',
  connect_server: 'Connect server',
  remove_server: 'Remove server',
};

export function formatAgentTool(tool) {
  if (typeof tool !== 'string' || !tool.trim()) return DASH;
  const key = tool.trim();
  if (Object.hasOwn(AGENT_TOOL_LABELS, key)) return AGENT_TOOL_LABELS[key];
  const words = key.replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  return words ? words[0].toUpperCase() + words.slice(1) : DASH;
}

export function formatAgentTime(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return DASH;
  return fmtTime(ms);
}

export function formatLastUsed(ms) {
  if (ms === null || ms === undefined) return 'Never used';
  return formatAgentTime(ms);
}

export function truncateText(value, maxLen = TARGET_PREVIEW_LEN) {
  if (value === null || value === undefined || value === '') {
    return { text: '', truncated: false, full: '' };
  }
  const full = String(value);
  const limit = Math.max(4, maxLen);
  if (full.length <= limit) return { text: full, truncated: false, full };
  return { text: `${full.slice(0, limit - 1).trimEnd()}…`, truncated: true, full };
}

export function tokenSummary(tokens) {
  const list = Array.isArray(tokens) ? tokens : [];
  return list.map(({ id, name, created, lastUsed = null }) => ({ id, name, created, lastUsed }));
}
