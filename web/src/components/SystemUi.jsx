import React, { useEffect, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { DASH, fmtTime, orDash } from '../lib/format.js';
import {
  systemCountParts,
  systemPath,
  systemRestartDetails,
  systemRestartWarning,
  systemRunsSelf,
  systemStatus,
} from '../lib/systems.js';
import { Icon } from './Icons.jsx';
import { Banner, Modal, Spinner } from './Ui.jsx';

export function SystemStatusPill({ system }) {
  const st = systemStatus(system);
  const cls = st.tone === 'off' ? 'off' : st.tone;
  return <span className={`pill ${cls}`}>{st.label}</span>;
}

export function SystemCountText({ system }) {
  const parts = systemCountParts(system);
  if (parts.waiting > 0) {
    return (
      <span className="sys-counts">
        <span>{parts.mainText}</span>
        {parts.securityText && (
          <>
            <span className="muted" aria-hidden="true"> · </span>
            <span className="sys-sec">{parts.securityText}</span>
          </>
        )}
      </span>
    );
  }
  if (!parts.checked) {
    return <span className={system?.error ? 'sys-warn-text' : 'muted'}>{parts.mainText}</span>;
  }
  if (system?.broken) {
    return <span className="sys-sec">{parts.mainText}</span>;
  }
  return <span className="muted">{parts.mainText}</span>;
}

export function SystemRestartBanner({ system, version = null, isAdmin = false, busy = false, onRestart = null, onOpen = null }) {
  if (!system?.restart) return null;
  const details = systemRestartDetails(system.restart);
  const st = systemStatus(system);
  const isHost = Boolean(system.host);
  const runsSelf = systemRunsSelf(system, version);
  const title = `${system.name} needs a restart`;
  const action = (
    <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
      {onOpen && (
        <button type="button" className="btn sm ghost" onClick={onOpen}>
          Open system
        </button>
      )}
      {isAdmin && onRestart && (
        <button type="button" className="btn sm warn" disabled={busy || !st.canRestart} onClick={onRestart}>
          {busy ? <><Spinner size={13} /> Restarting…</> : 'Restart'}
        </button>
      )}
    </div>
  );

  return (
    <Banner tone="warn" title={title} action={action}>
      <p>Updates were installed, but {system.name} was not restarted. Restart it to finish using them.</p>
      {details.length > 0 && (
        <ul className="sys-restart-list">
          {details.map((line) => <li key={line}>{line}</li>)}
        </ul>
      )}
      {isHost && (
        <p className="small muted mt-8">
          Restarting stops all containers on {system.name} while it comes back.
          {runsSelf ? ' Nucleus runs on this host and will briefly go offline.' : ' If Nucleus runs here, it will briefly go offline.'}
        </p>
      )}
    </Banner>
  );
}

export function RestartSystemModal({ open, system, version = null, busy = false, error = '', onClose, onConfirm }) {
  const [confirmText, setConfirmText] = useState('');

  useEffect(() => {
    if (open) setConfirmText('');
  }, [open, system?.id]);

  if (!system) return null;
  const details = systemRestartDetails(system.restart);
  const warnings = systemRestartWarning(system, version);
  const matches = confirmText === system.name;

  const submit = (e) => {
    e?.preventDefault();
    if (!matches || busy) return;
    onConfirm?.(confirmText);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      closeDisabled={busy}
      title={`Restart ${system.name}?`}
      subtitle={system.host ? 'Docker host restart' : 'Debian container restart'}
      footer={(
        <>
          <button type="button" className="btn" disabled={busy} onClick={onClose}>Cancel</button>
          <button
            type="button"
            className="btn danger primary"
            disabled={!matches || busy}
            onClick={submit}
          >
            {busy ? <><Spinner size={14} /> Restarting…</> : `Restart ${system.name}`}
          </button>
        </>
      )}
    >
      <form className="field-stack" onSubmit={submit}>
        <Banner tone="warn" title="This interrupts running services">
          {warnings.map((w) => <p key={w}>{w}</p>)}
        </Banner>
        {details.length > 0 && (
          <ul className="sys-restart-list">
            {details.map((line) => <li key={line}>{line}</li>)}
          </ul>
        )}
        {error && <Banner tone="bad">{error}</Banner>}
        <div className="field">
          <label htmlFor="sys-restart-confirm">
            Type <strong className="mono">{system.name}</strong> to confirm
          </label>
          <input
            id="sys-restart-confirm"
            type="text"
            autoComplete="off"
            data-autofocus
            value={confirmText}
            onChange={(e) => setConfirmText(e.target.value)}
            placeholder={system.name}
            disabled={busy}
          />
        </div>
      </form>
    </Modal>
  );
}

export function DockerSystemCard({ system, version = null, isAdmin = false, navigate, onNotify, onRefresh }) {
  const [checking, setChecking] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restartError, setRestartError] = useState('');

  if (!system) return null;
  const st = systemStatus(system);
  const to = systemPath(system.id);
  const busy = checking || updating || restarting;

  const checkNow = async () => {
    if (!isAdmin || busy || !st.canCheck) return;
    setChecking(true);
    try {
      await api.post('/api/systems/check', { system: system.id });
      onNotify?.(`Checked Debian updates on ${system.name}.`, 'good');
      await onRefresh?.();
    } catch (err) {
      onNotify?.(err.message, 'bad');
    } finally {
      setChecking(false);
    }
  };

  const startUpdate = async () => {
    if (!isAdmin || busy || !st.canUpdate) return;
    const opId = makeOpId();
    setUpdating(true);
    try {
      await api.post(`/api/systems/${encodeURIComponent(system.id)}/update`, { id: opId });
      await onRefresh?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
      setUpdating(false);
    }
  };

  const confirmRestart = async (confirm) => {
    if (!isAdmin || restarting) return;
    const opId = makeOpId();
    setRestarting(true);
    setRestartError('');
    try {
      await api.post(`/api/systems/${encodeURIComponent(system.id)}/restart`, { id: opId, confirm });
      setRestartOpen(false);
      await onRefresh?.();
      navigate(`/operations/${opId}`);
    } catch (err) {
      setRestartError(err.message);
      setRestarting(false);
    }
  };

  return (
    <>
      <section className="panel sys-host-card" aria-label={`Debian system updates for ${system.name}`}>
        <div className="panel-head">
          <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
            <h2 style={{ margin: 0 }}>Debian updates</h2>
            <span className="pill sys-badge">Debian</span>
            <SystemStatusPill system={system} />
          </div>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            <a
              className="btn sm ghost"
              href={to}
              onClick={(e) => { e.preventDefault(); navigate(to); }}
            >
              View packages
            </a>
            {isAdmin && (
              <>
                <button
                  type="button"
                  className="btn sm"
                  disabled={busy || !st.canCheck}
                  onClick={checkNow}
                >
                  {checking ? <><Spinner size={13} /> Checking…</> : <><Icon.Refresh /> Check now</>}
                </button>
                <button
                  type="button"
                  className="btn sm primary"
                  disabled={busy || !st.canUpdate}
                  onClick={startUpdate}
                >
                  {updating ? <><Spinner size={13} /> Starting…</> : 'Update'}
                </button>
              </>
            )}
          </div>
        </div>

        <div className="sys-host-meta">
          <div className="sys-host-counts">
            <SystemCountText system={system} />
          </div>
          <span className="small muted">
            {orDash(system.os)} · Last checked {system.checkedAt ? fmtTime(system.checkedAt) : DASH}
          </span>
        </div>

        {st.op && system.operation?.id && (
          <div className="mt-12">
            <Banner
              tone="info"
              title={system.operation.kind === 'system-restart' ? 'Restart in progress' : 'Update in progress'}
              action={(
                <button type="button" className="btn sm" onClick={() => navigate(`/operations/${system.operation.id}`)}>
                  View log
                </button>
              )}
            >
              Follow the live progress in Activity.
            </Banner>
          </div>
        )}

        {!st.running && (
          <div className="mt-12">
            <Banner tone="info" title={`${system.name} is stopped`}>
              Turn it on to check for updates, install packages, or restart.
            </Banner>
          </div>
        )}

        {st.broken && (
          <div className="mt-12">
            <Banner tone="bad" title="An update was left halfway">
              Click Update to finish installing the interrupted packages.
            </Banner>
          </div>
        )}

        {st.error && (
          <div className="mt-12">
            <Banner tone={st.checked ? 'warn' : 'bad'} title="Last package check failed">
              {st.error}
              {system.triedAt ? ` (Tried ${fmtTime(system.triedAt)}.)` : ''}
              {system.checkedAt ? ' Counts shown are from the last successful check.' : ''}
            </Banner>
          </div>
        )}

        {system.restart && (
          <div className="mt-12">
            <SystemRestartBanner
              system={system}
              version={version}
              isAdmin={isAdmin}
              busy={busy}
              onRestart={() => { setRestartError(''); setRestartOpen(true); }}
            />
          </div>
        )}
      </section>

      <RestartSystemModal
        open={restartOpen}
        system={system}
        version={version}
        busy={restarting}
        error={restartError}
        onClose={() => { if (!restarting) setRestartOpen(false); }}
        onConfirm={confirmRestart}
      />
    </>
  );
}
