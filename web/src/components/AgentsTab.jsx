import React, { useCallback, useEffect, useRef, useState } from 'react';
import { api } from '../lib/api.js';
import {
  ERROR_PREVIEW_LEN,
  MAX_AGENT_NAME_LEN,
  TARGET_PREVIEW_LEN,
  buildClaudeMcpCommand,
  formatAgentTime,
  formatAgentTool,
  formatLastUsed,
  tokenSummary,
  truncateText,
  validateAgentName,
} from '../lib/agents.js';
import { DASH } from '../lib/format.js';
import { Icon } from './Icons.jsx';
import { Banner, CopyButton, EmptyState, Modal, Spinner } from './Ui.jsx';

function ExpandableText({ value, maxLen, className = '', isExpanded, onToggle }) {
  if (value === null || value === undefined || value === '') {
    return <span className="muted">{DASH}</span>;
  }
  const { text, truncated, full } = truncateText(value, maxLen);
  return (
    <span className={`agent-text-cell${className ? ` ${className}` : ''}`} title={truncated ? full : undefined}>
      <span className="break-all">{isExpanded ? full : text}</span>
      {truncated && (
        <button type="button" className="agent-expand-btn" onClick={onToggle}>
          {isExpanded ? 'Show less' : 'Show full'}
        </button>
      )}
    </span>
  );
}

export function AgentsTab({ onNotify }) {
  const [tokens, setTokens] = useState([]);
  const [activity, setActivity] = useState([]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [name, setName] = useState('');
  const [creating, setCreating] = useState(false);
  // Lives strictly in component state; cleared on dismiss, removal, or leaving this tab.
  const [createdToken, setCreatedToken] = useState(null);
  const [removing, setRemoving] = useState(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [expanded, setExpanded] = useState(() => new Set());
  const [error, setError] = useState('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const applyData = useCallback((data) => {
    setTokens(tokenSummary(data?.tokens));
    setActivity(Array.isArray(data?.activity) ? data.activity : []);
    setExpanded(new Set());
  }, []);

  const load = useCallback(async ({ quiet = false } = {}) => {
    if (quiet) setRefreshing(true);
    else setLoading(true);
    setError('');
    try {
      const data = await api.get('/api/agents');
      applyData(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, [applyData]);

  useEffect(() => {
    load();
  }, [load]);

  const toggleExpanded = (key) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const createToken = async (e) => {
    e.preventDefault();
    if (creating) return;
    const check = validateAgentName(name);
    if (!check.valid) {
      setError(check.error);
      return;
    }
    setCreating(true);
    setError('');
    try {
      const made = await api.post('/api/agents', { name: check.name });
      if (!mountedRef.current) {
        if (made?.id) api.del(`/api/agents/${encodeURIComponent(made.id)}`).catch(() => {});
        return;
      }
      setName('');
      setCreatedToken({
        id: made.id,
        name: made.name,
        created: made.created,
        lastUsed: made.lastUsed ?? null,
        token: made.token,
      });
      setTokens((prev) => [
        ...prev,
        { id: made.id, name: made.name, created: made.created, lastUsed: made.lastUsed ?? null },
      ]);
      onNotify?.(`Token created for ${made.name}.`, 'good');
    } catch (err) {
      if (mountedRef.current) setError(err.message);
    } finally {
      if (mountedRef.current) setCreating(false);
    }
  };

  const confirmRemove = async () => {
    if (!removing || removeBusy) return;
    const target = removing;
    setRemoveBusy(true);
    setError('');
    try {
      const data = await api.del(`/api/agents/${encodeURIComponent(target.id)}`);
      applyData(data);
      setCreatedToken((prev) => (prev && prev.id === target.id ? null : prev));
      setRemoving(null);
      onNotify?.(`Removed ${target.name}.`, 'good');
    } catch (err) {
      setError(err.message);
      setRemoving(null);
    } finally {
      setRemoveBusy(false);
    }
  };

  const origin = typeof window !== 'undefined' ? window.location.origin : '';
  const claudeCommand = createdToken ? buildClaudeMcpCommand(createdToken.token, origin) : '';

  return (
    <div className="field-stack agents-tab">
      {error && <Banner tone="bad">{error}</Banner>}

      {createdToken && (
        <div className="panel agent-secret-panel" role="region" aria-label="New agent token">
          <div className="panel-title">
            <span className="row" style={{ gap: 8 }}>
              <span className="tag good">Token created</span>
              <strong style={{ color: 'var(--ink)', fontSize: 14, textTransform: 'none', letterSpacing: 0 }}>{createdToken.name}</strong>
            </span>
            <button type="button" className="btn sm" onClick={() => setCreatedToken(null)}>Done</button>
          </div>
          <p className="small muted mb-12">
            This token is shown only once. Copy it now — closing this card or leaving this tab clears it.
          </p>

          <div className="field-stack">
            <div className="field">
              <label>Token</label>
              <div className="agent-token-row">
                <div className="fingerprint-box agent-token-box">{createdToken.token}</div>
                <CopyButton value={createdToken.token} label="Copy token" onNotify={onNotify} />
              </div>
            </div>

            <div className="cmd-block" style={{ marginTop: 0 }}>
              <div className="cmd-block-head">
                <span>Claude Code command</span>
                <CopyButton value={claudeCommand} label="Copy command" className="cmd-copy-btn" onNotify={onNotify} />
              </div>
              <pre>{claudeCommand}</pre>
            </div>
          </div>
        </div>
      )}

      <div className="card-grid">
        <div className="panel">
          <div className="panel-title">
            <span>Agent tokens</span>
            {!loading && <span className="tag">{tokens.length}</span>}
          </div>

          <p className="small muted mb-12">
            An agent can do everything an admin can, except manage accounts, tokens, or variable values.
            To create or delete anything, it is instructed to ask for your OK first (this is an instruction, not a lock).
          </p>

          {loading ? (
            <div className="agent-loading">
              <Spinner size={16} />
              <span className="small muted">Loading tokens…</span>
            </div>
          ) : tokens.length === 0 ? (
            <div className="agent-inline-empty">
              <p className="small muted">No agent tokens yet. Create one to connect an AI agent over MCP.</p>
            </div>
          ) : (
            <div className="table-wrap table-inline responsive-cards">
              <table className="t cards">
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Created</th>
                    <th>Last used</th>
                    <th className="r">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {tokens.map((t) => (
                    <tr key={t.id} className="no-chk">
                      <td className="agent-name-cell"><strong>{t.name}</strong></td>
                      <td data-label="Created" className="small muted">{formatAgentTime(t.created)}</td>
                      <td data-label="Last used" className="small muted">{formatLastUsed(t.lastUsed)}</td>
                      <td className="actions-cell">
                        <div className="row-actions">
                          <button type="button" className="btn sm danger" onClick={() => setRemoving(t)}>
                            Remove
                          </button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="panel">
          <div className="panel-title">Create token</div>
          <p className="small muted mb-12">
            Give each agent its own token so you can see its actions and revoke it on its own.
          </p>
          <form className="field-stack" onSubmit={createToken}>
            <div className="field" style={{ maxWidth: 360 }}>
              <label htmlFor="agent-token-name">Agent name</label>
              <input
                id="agent-token-name"
                type="text"
                placeholder="Claude"
                maxLength={MAX_AGENT_NAME_LEN}
                autoComplete="off"
                spellCheck={false}
                value={name}
                onChange={(e) => setName(e.target.value)}
                disabled={creating}
                required
              />
              <span className="help">Up to 40 letters, numbers, spaces, dots or dashes.</span>
            </div>
            <div className="row">
              <button type="submit" className="btn primary" disabled={creating || !name.trim()}>
                {creating ? <><Spinner size={13} /> Creating…</> : 'Create token'}
              </button>
            </div>
          </form>
        </div>
      </div>

      <div className="panel">
        <div className="panel-title">
          <span className="row" style={{ gap: 8 }}>
            <span>Recent activity</span>
            {!loading && activity.length > 0 && <span className="tag">{activity.length}</span>}
          </span>
          <button type="button" className="btn sm" disabled={loading || refreshing} onClick={() => load({ quiet: true })}>
            <Icon.Refresh className={refreshing ? 'spin' : ''} />
            {refreshing ? 'Refreshing…' : 'Refresh'}
          </button>
        </div>

        {loading ? (
          <div className="agent-loading">
            <Spinner size={16} />
            <span className="small muted">Loading activity…</span>
          </div>
        ) : activity.length === 0 ? (
          <EmptyState
            icon={<Icon.Activity />}
            title="No agent activity yet"
            message="Changes requested by AI agents appear here, newest first (up to 200 entries)."
          />
        ) : (
          <div className="table-wrap table-inline responsive-cards">
            <table className="t cards agent-activity-table">
              <thead>
                <tr>
                  <th>Date</th>
                  <th>Agent</th>
                  <th>Action</th>
                  <th>Target</th>
                  <th>Result</th>
                </tr>
              </thead>
              <tbody>
                {activity.map((entry, idx) => {
                  const targetKey = `${idx}-target`;
                  const errorKey = `${idx}-error`;
                  return (
                    <tr key={`${entry.at}-${entry.agent}-${entry.tool}-${idx}`} className="no-chk">
                      <td data-label="Date" className="small muted agent-date-cell">{formatAgentTime(entry.at)}</td>
                      <td data-label="Agent" className="agent-who-cell"><strong>{entry.agent || DASH}</strong></td>
                      <td data-label="Action" className="agent-action-cell" title={entry.tool || undefined}>
                        {formatAgentTool(entry.tool)}
                      </td>
                      <td data-label="Target" className="mono small agent-target-cell">
                        <ExpandableText
                          value={entry.target}
                          maxLen={TARGET_PREVIEW_LEN}
                          isExpanded={expanded.has(targetKey)}
                          onToggle={() => toggleExpanded(targetKey)}
                        />
                      </td>
                      <td data-label="Result" className="small agent-result-cell">
                        {entry.error ? (
                          <ExpandableText
                            value={entry.error}
                            maxLen={ERROR_PREVIEW_LEN}
                            className="agent-error-text"
                            isExpanded={expanded.has(errorKey)}
                            onToggle={() => toggleExpanded(errorKey)}
                          />
                        ) : (
                          <span className="status good">OK</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      <Modal
        open={Boolean(removing)}
        onClose={() => { if (!removeBusy) setRemoving(null); }}
        closeDisabled={removeBusy}
        title={removing ? `Remove ${removing.name}?` : 'Remove token?'}
        subtitle="This agent will lose access immediately."
        footer={(
          <>
            <button type="button" className="btn" disabled={removeBusy} onClick={() => setRemoving(null)}>Cancel</button>
            <button type="button" className="btn danger primary" disabled={removeBusy} onClick={confirmRemove}>
              {removeBusy ? <><Spinner size={13} /> Removing…</> : 'Remove token'}
            </button>
          </>
        )}
      >
        <p className="small muted">
          Requests using this token will be rejected right away. You can create a new token at any time.
        </p>
      </Modal>
    </div>
  );
}
