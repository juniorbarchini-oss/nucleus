import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { COPY_FAILED_MSG, copyText } from '../lib/clipboard.js';
import {
  COPY_FRESH_MS, DASH, DOWNTIME_STEPS, OP_STEPS, OUTCOME_TONE, RETURN_STEPS, decideRecoveryCopy, extractRecoveryCommands, fmtClock, fmtDurationSec, fmtOpKind, fmtOpOutcome, fmtOpStep, fmtTime, offlineTime, pageOfOp, placeOfOp, shouldShowQueue,
} from '../lib/format.js';
import { systemNeedsRestartAfterOp, systemStatus } from '../lib/systems.js';
import { Icon } from '../components/Icons.jsx';
import { RestartSystemModal, SystemRestartBanner } from '../components/SystemUi.jsx';
import { Banner, CopyButton } from '../components/Ui.jsx';
import { isSelfUpdateTarget } from '../lib/version.js';

export function OperationPage({ opId, overview, version, liveBus, user, navigate, onNotify, onRefreshOverview, onSelfOpSeen, onSelfOpDone, isSystemSelfHost }) {
  const isAdmin = user?.role === 'admin';
  const [op, setOp] = useState(null);
  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [nowTick, setNowTick] = useState(Date.now());
  const [checkingCmds, setCheckingCmds] = useState(false);
  const [copiedCmds, setCopiedCmds] = useState(false);
  const [lastVerifiedAt, setLastVerifiedAt] = useState(null);
  const [readyToCopy, setReadyToCopy] = useState(false);
  const [restartOpen, setRestartOpen] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [restartError, setRestartError] = useState('');
  const logRef = useRef(null);
  const cmdCopyBtnRef = useRef(null);
  const eventsMapRef = useRef(new Map());
  const fetchReqRef = useRef(0);
  const copyReqRef = useRef(0);
  const activeOpIdRef = useRef(opId);
  activeOpIdRef.current = opId;
  const copyResetTimerRef = useRef(null);

  const mergeEvents = useCallback((incoming) => {
    if (!Array.isArray(incoming) || !incoming.length) return;
    let changed = false;
    const map = eventsMapRef.current;
    for (const ev of incoming) {
      if (ev && typeof ev.n === 'number' && !map.has(ev.n)) {
        map.set(ev.n, ev);
        changed = true;
      }
    }
    if (changed) {
      setEvents(Array.from(map.values()).sort((a, b) => a.n - b.n));
    }
  }, []);

  const fetchOperation = useCallback(async ({ initial = false } = {}) => {
    const reqId = ++fetchReqRef.current;
    if (initial) {
      setLoading(true);
      setError('');
    }
    try {
      const from = initial ? 1 : Math.max(1, ...Array.from(eventsMapRef.current.keys()), 0);
      const data = await api.get(`/api/operations/${encodeURIComponent(opId)}?from=${from}`);
      if (reqId !== fetchReqRef.current) return;
      const { events: evs, ...rest } = data;
      setOp(rest);
      setLastVerifiedAt(Date.now());
      mergeEvents(evs || []);
    } catch (err) {
      if (initial && reqId === fetchReqRef.current) setError(err.message);
    } finally {
      if (initial && reqId === fetchReqRef.current) setLoading(false);
    }
  }, [opId, mergeEvents]);

  useEffect(() => {
    eventsMapRef.current = new Map();
    setEvents([]);
    setOp(null);
    setCheckingCmds(false);
    setCopiedCmds(false);
    setLastVerifiedAt(null);
    setReadyToCopy(false);
    fetchOperation({ initial: true });
    return () => {
      fetchReqRef.current += 1;
      copyReqRef.current += 1;
      if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
    };
  }, [opId, fetchOperation]);

  // Subscribe synchronously to liveBus so rapid bursts (e.g. 200 log events on reconnect)
  // are never dropped by React state batching.
  useEffect(() => {
    if (!liveBus) return undefined;
    return liveBus.subscribe((type, data) => {
      if (type === 'operation' && data?.id === opId) {
        setOp((prev) => ({ ...(prev || {}), ...data }));
      } else if (type === 'log' && data?.operation === opId && data?.event) {
        mergeEvents([data.event]);
      } else if (type === 'reconnected') {
        fetchOperation({ initial: false });
      }
    });
  }, [liveBus, opId, mergeEvents, fetchOperation]);

  // Auto-scroll log while running
  useEffect(() => {
    if (logRef.current && op && !op.outcome) {
      logRef.current.scrollTop = logRef.current.scrollHeight;
    }
  }, [events.length, op]);

  // Timer tick for offline indicator
  useEffect(() => {
    if (!op || op.outcome) return undefined;
    const t = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(t);
  }, [op]);

  // Track active self-updates (and restarts of Nucleus's own Docker host) so losing connection switches cleanly to the restart screen.
  useEffect(() => {
    if (!op) return;
    if (op.outcome) {
      onSelfOpDone?.(op.id);
    } else if (isSelfUpdateTarget(op, overview, version)) {
      onSelfOpSeen?.({
        opId: op.id,
        host: op.app?.host || version?.self?.host || '',
        name: version?.self?.name || op.name || op.app?.name || '',
        fromVersion: version?.current ?? null,
      });
    } else if (op.kind === 'system-restart' && op.system && isSystemSelfHost?.(op.system)) {
      onSelfOpSeen?.({
        opId: op.id,
        host: version?.self?.host || '',
        name: version?.self?.name || op.name || '',
        fromVersion: version?.current ?? null,
      });
    }
  }, [op, overview, version, onSelfOpSeen, onSelfOpDone, isSystemSelfHost]);

  // While an operation is unresolved needs-attention and the tab is visible,
  // poll GET /api/operations/:id every 5s and immediately when returning to the tab
  // so an external `oci-console resolve` hides stale recovery commands.
  const isUnresolvedAttention = op?.outcome === 'needs-attention' && !op?.resolved && !op?.app && !op?.system;
  useEffect(() => {
    if (!isUnresolvedAttention) return undefined;
    const poll = () => {
      if (document.visibilityState === 'visible') {
        fetchOperation({ initial: false });
      }
    };
    const interval = setInterval(poll, 5000);
    document.addEventListener('visibilitychange', poll);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', poll);
    };
  }, [isUnresolvedAttention, fetchOperation]);

  // Expire "Copy now" prompt if the last verified read goes stale.
  useEffect(() => {
    if (!readyToCopy || lastVerifiedAt === null) return undefined;
    const remaining = COPY_FRESH_MS - (Date.now() - lastVerifiedAt);
    if (remaining <= 0) {
      setReadyToCopy(false);
      return undefined;
    }
    const t = setTimeout(() => setReadyToCopy(false), remaining);
    return () => clearTimeout(t);
  }, [readyToCopy, lastVerifiedAt]);

  const copyRecoveryCommands = () => {
    if (checkingCmds) return;
    const currentCmds = op?.outcome === 'needs-attention' && !op?.resolved ? extractRecoveryCommands(events) : '';
    const decision = decideRecoveryCopy({
      op,
      lastVerifiedAt,
      now: Date.now(),
      hasCommands: Boolean(currentCmds),
    });

    if (decision === 'resolved') {
      setReadyToCopy(false);
      onNotify?.('This operation is already resolved. Recovery commands were not copied.', 'info');
      return;
    }
    if (decision === 'no-commands') {
      setReadyToCopy(false);
      onNotify?.('No recovery commands are available to copy.', 'warn');
      return;
    }
    if (decision === 'copy') {
      // Fresh verified read: copy synchronously inside the click gesture (no await before copyText).
      setReadyToCopy(false);
      copyText(currentCmds).then((ok) => {
        if (ok) {
          setCopiedCmds(true);
          onNotify?.('Copied recovery commands.', 'good');
          if (copyResetTimerRef.current) clearTimeout(copyResetTimerRef.current);
          copyResetTimerRef.current = setTimeout(() => setCopiedCmds(false), 1600);
        } else {
          onNotify?.(COPY_FAILED_MSG, 'warn');
        }
      });
      return;
    }

    // Read is stale or missing: verify only; never copy after await so user gesture stays intact.
    const reqOpId = opId;
    const reqId = ++copyReqRef.current;
    const hadFocus = document.activeElement === cmdCopyBtnRef.current;
    setCheckingCmds(true);
    setReadyToCopy(false);
    (async () => {
      try {
        const data = await api.get(`/api/operations/${encodeURIComponent(reqOpId)}?from=1`);
        if (activeOpIdRef.current !== reqOpId || reqId !== copyReqRef.current) return;
        fetchReqRef.current += 1;
        const { events: evs, ...rest } = data;
        setOp(rest);
        setLastVerifiedAt(Date.now());
        mergeEvents(evs || []);
        if (rest.resolved || rest.outcome !== 'needs-attention') {
          onNotify?.('This operation is already resolved. Recovery commands were not copied.', 'info');
          return;
        }
        const freshCmds = extractRecoveryCommands(evs || []);
        if (!freshCmds) {
          onNotify?.('No recovery commands are available to copy.', 'warn');
          return;
        }
        setReadyToCopy(true);
        onNotify?.('Status verified. Click "Copy now" to copy the commands.', 'info');
      } catch {
        if (activeOpIdRef.current !== reqOpId || reqId !== copyReqRef.current) return;
        onNotify?.('Could not verify operation status. Commands were not copied.', 'bad');
      } finally {
        if (activeOpIdRef.current === reqOpId && reqId === copyReqRef.current) {
          setCheckingCmds(false);
          if (hadFocus) {
            requestAnimationFrame(() => {
              if (cmdCopyBtnRef.current?.isConnected && !cmdCopyBtnRef.current.disabled) {
                cmdCopyBtnRef.current.focus({ preventScroll: true });
              }
            });
          }
        }
      }
    })();
  };

  const cancelQueued = async (id) => {
    try {
      await api.del(`/api/queue/${encodeURIComponent(id)}`);
      onNotify?.('Removed waiting item from queue.', 'good');
    } catch (err) {
      onNotify?.(err.message, 'bad');
    }
  };

  const isDeleteOp = op?.kind === 'delete';
  const isSystemUpdateOp = op?.kind === 'system-update';
  const isSystemRestartOp = op?.kind === 'system-restart';
  const isSystemOp = Boolean(op?.system);
  const isDeleted = isDeleteOp && op?.outcome === 'deleted';
  const sysObj = useMemo(
    () => (op?.system ? (overview?.systems || []).find((s) => s.id === op.system) || null : null),
    [op?.system, overview?.systems],
  );
  const restartAfterUpdate = systemNeedsRestartAfterOp(op, sysObj);
  const baseSteps = OP_STEPS[op?.kind] || OP_STEPS.update;
  const returned = RETURN_STEPS.filter((s) => op?.step === s || events.some((e) => e.step === s)).join(' ');
  const steps = useMemo(() => [...baseSteps, ...returned.split(' ').filter(Boolean)], [baseSteps, returned]);

  const confirmRestart = async (confirm) => {
    if (!isAdmin || !sysObj || restarting) return;
    const newOpId = makeOpId();
    setRestarting(true);
    setRestartError('');
    try {
      await api.post(`/api/systems/${encodeURIComponent(sysObj.id)}/restart`, { id: newOpId, confirm });
      setRestartOpen(false);
      await onRefreshOverview?.();
      navigate(`/operations/${newOpId}`);
    } catch (err) {
      setRestartError(err.message);
      setRestarting(false);
    }
  };

  const seenSteps = useMemo(() => new Set(events.map((e) => e.step)), [events]);
  const curIdx = op?.step ? steps.indexOf(op.step) : -1;
  const progressPct = op?.outcome
    ? 100
    : curIdx >= 0
      ? Math.round(((curIdx + 0.5) / steps.length) * 100)
      : 5;

  const { offline: isOfflineNow, seconds: offlineSec } = op ? offlineTime(op, events, nowTick) : { offline: false, seconds: null };

  const recoveryCmds = useMemo(() => (op?.outcome === 'needs-attention' ? extractRecoveryCommands(events) : ''), [op?.outcome, events]);
  const queue = overview?.queue || [];
  const showQueue = shouldShowQueue(queue, opId);
  const outcomeTone = op?.outcome ? (OUTCOME_TONE[op.outcome] || 'info') : 'info';

  if (loading && !op) {
    return (
      <div className="page-measure">
        <div className="crumb"><a href="/operations" onClick={(e) => { e.preventDefault(); navigate('/operations'); }}>Operations</a> / {opId}</div>
        <div className="skeleton-card"><div className="skel h24" style={{ width: '48%' }} /><div className="skel h44" /></div>
      </div>
    );
  }

  if (error && !op) {
    return (
      <div className="page-measure">
        <div className="crumb"><a href="/operations" onClick={(e) => { e.preventDefault(); navigate('/operations'); }}>Operations</a> / {opId}</div>
        <Banner tone="bad" title="Could not load operation">{error}</Banner>
      </div>
    );
  }

  const stepState = (stepKey, idx) => {
    if ((op.outcome === 'needs-attention' || op.outcome === 'failed') && op.step === stepKey) return 'failed';
    if ((op.outcome === 'rolled-back' || op.outcome === 'removed' || op.outcome === 'reverted') && RETURN_STEPS.includes(stepKey)) return 'rolled';
    if (!op.outcome && op.step === stepKey) return 'active';
    if (op.outcome && seenSteps.has(stepKey)) return 'done';
    if (!op.outcome && curIdx > idx) return 'done';
    return 'pending';
  };

  return (
    <div className="page-measure">
      <div className="crumb">
        <a href="/operations" onClick={(e) => { e.preventDefault(); navigate('/operations'); }}>Operations</a> / <span className="mono">{op.id}</span>
      </div>

      <div className="page-head">
        <div>
          <span className={`eyebrow ${op.outcome ? outcomeTone : ''}`}>
            {fmtOpKind(op.kind)} · {op.outcome ? fmtOpOutcome(op.outcome) : `running: ${fmtOpStep(op.kind, op.step)}`}
          </span>
          <h1>{op.name || op.id}</h1>
          <p className="lede mono small">
            {placeOfOp(op)}{op.tag ? ` · ${op.from && op.from !== op.tag ? `${op.from} → ` : 'target '}${op.tag}` : ''} · started {fmtTime(op.created)}
          </p>
        </div>
        <div className="page-actions">
          {!isDeleteOp && !isSystemUpdateOp && (
            <div className={`downtime-box ${isOfflineNow ? 'offline' : 'online'}`}>
              <Icon.Clock />
              <span>{isOfflineNow ? (isSystemRestartOp ? 'System offline' : 'App offline') : 'Downtime'}</span>
              <span className="mono">{offlineSec !== null ? fmtDurationSec(offlineSec) : op.outcome === 'untouched' ? '0s' : DASH}</span>
            </div>
          )}
          {isDeleted ? (
            <button type="button" className="btn primary" onClick={() => navigate('/')}>Back to Containers</button>
          ) : pageOfOp(op) && (
            <button type="button" className="btn" onClick={() => navigate(pageOfOp(op))}>{isSystemOp ? 'Open system' : 'Open app'}</button>
          )}
        </div>
      </div>

      {op.outcome && (
        <section className={`outcome-hero ${outcomeTone}`}>
          <div className="outcome-icon">
            {outcomeTone === 'good' ? <Icon.Check /> : outcomeTone === 'bad' || outcomeTone === 'warn' ? <Icon.Warn /> : <Icon.Info />}
          </div>
          <div className="outcome-copy">
            <h2>{op.name}: {fmtOpOutcome(op.outcome)}</h2>
            <p>
              {op.detail || `Operation ${op.id} finished as ${fmtOpOutcome(op.outcome)}.`}
              {isDeleted && ' To restore it later, restore the protected backup from Proxmox.'}
              {isDeleteOp && op.outcome === 'untouched' && ' Nothing was deleted; the app is still intact.'}
            </p>
          </div>
          <span className={`tag ${outcomeTone === 'good' ? 'good' : outcomeTone === 'bad' ? 'bad' : outcomeTone === 'warn' ? 'warn' : 'info'}`}>
            {fmtOpOutcome(op.outcome)}
          </span>
        </section>
      )}

      {isSystemUpdateOp && op.outcome === 'updated' && restartAfterUpdate === true && (
        sysObj?.restart ? (
          <div className="mb-12">
            <SystemRestartBanner
              system={sysObj}
              version={version}
              isAdmin={isAdmin}
              busy={restarting}
              onRestart={systemStatus(sysObj).canRestart ? () => { setRestartError(''); setRestartOpen(true); } : null}
              onOpen={pageOfOp(op) ? () => navigate(pageOfOp(op)) : null}
            />
          </div>
        ) : (
          <Banner
            tone="warn"
            title={`${op.name || op.system} was not restarted`}
            action={pageOfOp(op) && <button type="button" className="btn sm warn" onClick={() => navigate(pageOfOp(op))}>Open system</button>}
          >
            Packages were installed, but the system was not restarted automatically. Restart it to finish using the new version.
          </Banner>
        )
      )}

      {isSystemRestartOp && !op.outcome && isSystemSelfHost?.(op.system) && (
        <Banner tone="info" title="Nucleus runs on this host">
          This page will pause briefly while {op.name || op.system} restarts and reconnect when it comes back.
        </Banner>
      )}

      {op.kept?.length > 0 && (
        <Banner tone="warn" title="Folders kept for you to look at">
          They may have data that is not in the app. Nothing removes them but you: <span className="mono break-all">{op.kept.join(', ')}</span>
        </Banner>
      )}

      {op.outcome === 'needs-attention' && !op.resolved && !op.app && !op.system && (
        <div className="panel" style={{ marginBottom: 16 }}>
          <div className="panel-title">Host recovery commands</div>
          <p className="small muted">
            Automatic recovery stopped safely. Run these commands on the Proxmox host as root, then verify the container health before marking resolved.
          </p>
          {recoveryCmds ? (
            <div className="cmd-block">
              <div className="cmd-block-head">
                <span>From operation log</span>
                <button
                  ref={cmdCopyBtnRef}
                  type="button"
                  className="cmd-copy-btn"
                  disabled={checkingCmds}
                  onClick={copyRecoveryCommands}
                >
                  {copiedCmds ? <Icon.Check /> : <Icon.Copy />}
                  {checkingCmds ? 'Checking…' : copiedCmds ? 'Copied' : readyToCopy ? 'Copy now' : 'Copy commands'}
                </button>
              </div>
              <pre>{recoveryCmds}</pre>
            </div>
          ) : (
            <p className="small muted mt-8">Check the full operation log below for the exact recovery commands.</p>
          )}
        </div>
      )}

      <div className="panel">
        <div className="progress-meta">
          <strong>{op.outcome ? 'Completed' : `Step ${Math.max(1, curIdx + 1)} of ${steps.length}: ${fmtOpStep(op.kind, op.step)}`}</strong>
          <span className="mono">{progressPct}%</span>
        </div>
        <div className="progress-track">
          <div
            className={`progress-fill ${op.outcome ? (outcomeTone === 'bad' ? 'bad' : outcomeTone === 'warn' ? 'warn' : 'good') : ''}`}
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <div className="phase-ribbon">
          {steps.map((s, idx) => {
            const st = stepState(s, idx);
            return (
              <div key={s} className={`phase-seg ${st} ${!isDeleteOp && (DOWNTIME_STEPS.has(s) || (isSystemRestartOp && s === 'restart')) ? 'downtime-mark' : ''}`}>
                <span className="p-bar" />
                <span className="p-lbl">{op.app || op.system ? fmtOpStep(op.kind, s) : s}</span>
              </div>
            );
          })}
        </div>
      </div>

      <div className={`live-layout ${showQueue ? '' : 'no-queue'}`}>
        <aside className="live-side">
          <div className="panel">
            <div className="panel-title">Steps</div>
            <ul className="step-list">
              {steps.map((s, idx) => {
                const st = stepState(s, idx);
                const stepDesc = isDeleteOp
                  ? ({ check: 'preflight', backup: 'protected backup', destroy: 'irreversible', cleanup: 'console record' }[s] || '')
                  : isSystemUpdateOp
                    ? 'live output'
                    : isSystemRestartOp
                      ? 'offline until back'
                      : (DOWNTIME_STEPS.has(s) ? 'offline window' : 'online');
                return (
                  <li key={s} className={`step-item ${st}`}>
                    <span className="step-node">{st === 'done' ? '✓' : st === 'failed' ? '!' : idx + 1}</span>
                    <div className="step-name-row">
                      <span className="step-name">{fmtOpStep(op.kind, s)}</span>
                      <span className="step-desc">{stepDesc}</span>
                    </div>
                    <span className="step-time">{st === 'active' ? 'live' : st === 'done' ? 'ok' : ''}</span>
                  </li>
                );
              })}
            </ul>
          </div>
        </aside>

        <section className="live-main">
          <div className="panel log-card">
            <div className="log-head">
              <div className="log-head-left">
                <Icon.Terminal />
                <span>Operation log</span>
                <span className="tag mono">{events.length} lines</span>
              </div>
              <CopyButton
                value={events.map((e) => `${e.t} [${e.step}] ${e.text}`).join('\n')}
                label="Copy log"
                onNotify={onNotify}
              />
            </div>
            <div className="log-body" ref={logRef}>
              {!events.length ? (
                <div className="muted">Waiting for host log events…</div>
              ) : (
                events.map((ev, i) => {
                  const prevStep = i > 0 ? events[i - 1].step : ev.step;
                  const newStep = ev.kind === 'step' || ev.step !== prevStep;
                  return (
                    <div key={ev.n} className={`log-line ${newStep ? 'new-step' : ''}`}>
                      <span className="log-ts">{fmtClock(ev.t)}</span>
                      <span className={`log-step ${ev.kind === 'end' ? 'end' : ''}`}>{ev.step}</span>
                      <span className={`log-msg ${ev.kind}`}>{ev.text}</span>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </section>

        {showQueue && (
          <aside className="live-queue">
            <div className="panel">
              <div className="panel-title">Queue</div>
              <ul className="queue-list">
                {queue.map((q) => {
                  const qTone = q.state === 'running'
                    ? 'accent'
                    : q.state === 'waiting'
                      ? ''
                      : OUTCOME_TONE[q.state] || '';
                  return (
                    <li key={q.id} className={`queue-item ${q.state === 'running' ? 'current' : q.state === 'refused' || q.state === 'needs-attention' ? 'halted' : ''}`}>
                      <div className="queue-item-left">
                        <div className="queue-item-name">
                          {q.name}{' '}
                          <span className={`tag ${qTone}`}>{q.state}</span>
                        </div>
                        <div className="queue-item-sub">{q.server ? `${q.server} · ` : ''}→ {q.tag}</div>
                        {q.state === 'refused' && q.error && (
                          <div className="xs" style={{ color: 'var(--bad)', marginTop: 4 }}>{q.error}</div>
                        )}
                        {q.state === 'skipped' && (
                          <div className="xs muted" style={{ marginTop: 4 }}>Skipped after earlier failure.</div>
                        )}
                      </div>
                      {isAdmin && q.state === 'waiting' && (
                        <button type="button" className="btn sm danger" onClick={() => cancelQueued(q.id)}>Cancel</button>
                      )}
                    </li>
                  );
                })}
              </ul>
            </div>
          </aside>
        )}
      </div>

      <RestartSystemModal
        open={restartOpen}
        system={sysObj}
        version={version}
        busy={restarting}
        error={restartError}
        onClose={() => { if (!restarting) setRestartOpen(false); }}
        onConfirm={confirmRestart}
      />
    </div>
  );
}
