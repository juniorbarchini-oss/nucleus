import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_AGENT_NAME_LEN,
  buildClaudeMcpCommand,
  formatAgentTime,
  formatAgentTool,
  formatLastUsed,
  tokenSummary,
  truncateText,
  validateAgentName,
} from '../src/lib/agents.js';
import { DASH } from '../src/lib/format.js';

test('validateAgentName mirrors server naming constraints', () => {
  assert.deepEqual(validateAgentName('  Claude  '), { valid: true, name: 'Claude', error: '' });
  assert.deepEqual(validateAgentName('agy-home_1.0'), { valid: true, name: 'agy-home_1.0', error: '' });
  assert.deepEqual(validateAgentName('Codex 2'), { valid: true, name: 'Codex 2', error: '' });
  assert.equal(validateAgentName('A'.repeat(MAX_AGENT_NAME_LEN)).valid, true);

  assert.equal(validateAgentName('').valid, false);
  assert.equal(validateAgentName('   ').valid, false);
  assert.equal(validateAgentName('-bad').valid, false);
  assert.equal(validateAgentName('bad/name').valid, false);
  assert.equal(validateAgentName('A'.repeat(MAX_AGENT_NAME_LEN + 1)).valid, false);
  assert.equal(validateAgentName(null).valid, false);
});

test('buildClaudeMcpCommand quotes the URL and strips trailing slashes including IPv6 origins', () => {
  assert.equal(
    buildClaudeMcpCommand('nucleus_abc123', 'https://nucleus.example.com'),
    'claude mcp add --transport http nucleus "https://nucleus.example.com/mcp" --header "Authorization: Bearer nucleus_abc123"',
  );
  assert.equal(
    buildClaudeMcpCommand('nucleus_xyz', 'http://192.0.2.10:8080///'),
    'claude mcp add --transport http nucleus "http://192.0.2.10:8080/mcp" --header "Authorization: Bearer nucleus_xyz"',
  );
  assert.equal(
    buildClaudeMcpCommand('nucleus_v6', 'http://[::1]:8080'),
    'claude mcp add --transport http nucleus "http://[::1]:8080/mcp" --header "Authorization: Bearer nucleus_v6"',
  );
});

test('formatAgentTool maps known MCP tools to plain words and falls back cleanly', () => {
  assert.equal(formatAgentTool('update_app'), 'Update app');
  assert.equal(formatAgentTool('run_command'), 'Run command');
  assert.equal(formatAgentTool('delete_app'), 'Delete app');
  assert.equal(formatAgentTool('remove_unused'), 'Remove unused data');
  assert.equal(formatAgentTool('custom_action_here'), 'Custom action here');
  assert.equal(formatAgentTool(''), DASH);
  assert.equal(formatAgentTool(null), DASH);
  assert.equal(formatAgentTool('toString'), 'ToString');
});

test('formatAgentTime and formatLastUsed handle null, 0, and ms timestamps', () => {
  assert.equal(formatLastUsed(null), 'Never used');
  assert.equal(formatLastUsed(undefined), 'Never used');
  assert.equal(formatAgentTime(null), DASH);
  assert.equal(formatAgentTime(Number.NaN), DASH);
  const sample = Date.UTC(2027, 0, 1, 12, 30, 0);
  assert.notEqual(formatAgentTime(sample), DASH);
  assert.notEqual(formatLastUsed(sample), 'Never used');
  assert.notEqual(formatLastUsed(sample), DASH);
});

test('truncateText keeps full text intact and marks overflow accurately', () => {
  assert.deepEqual(truncateText(null, 20), { text: '', truncated: false, full: '' });
  assert.deepEqual(truncateText('', 20), { text: '', truncated: false, full: '' });
  assert.deepEqual(truncateText('short', 20), { text: 'short', truncated: false, full: 'short' });
  const exact = 'a'.repeat(20);
  assert.deepEqual(truncateText(exact, 20), { text: exact, truncated: false, full: exact });

  const long = 'x'.repeat(30);
  const out = truncateText(long, 12);
  assert.equal(out.truncated, true);
  assert.equal(out.full, long);
  assert.equal(out.text.endsWith('…'), true);
  assert.equal(out.text.length <= 12, true);
});

test('tokenSummary strips secret token fields so state list never retains them', () => {
  const input = [{ id: '1', name: 'Claude', created: 1000, lastUsed: null, token: 'nucleus_secret' }];
  const out = tokenSummary(input);
  assert.deepEqual(out, [{ id: '1', name: 'Claude', created: 1000, lastUsed: null }]);
  assert.equal('token' in out[0], false);
  assert.deepEqual(tokenSummary(null), []);
});
