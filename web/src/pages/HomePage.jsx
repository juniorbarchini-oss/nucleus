import React, { useEffect, useMemo, useState } from 'react';
import { DASH, fmtBytes, fmtClock, fmtUptime, isNum } from '../lib/format.js';
import { buildServerEntries, nextSlowExpiryMs, serverGaugeData } from '../lib/servers.js';
import { findSystemForDockerHost, systemAttentionItems, systemsPendingCount } from '../lib/systems.js';
import { GaugeRing } from '../components/Charts.jsx';
import { ServerGlyph, StatusDot } from '../components/StorageUi.jsx';
import { SystemCountText, SystemStatusPill } from '../components/SystemUi.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState, LoadingCards } from '../components/Ui.jsx';

function ServerGauge({ label, gauge, detailNode, title }) {
  const valid = isNum(gauge.pct);
  const tone = gauge.tone;
  const ringTone = tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : 'srv';
  const statusWord = !valid ? 'unavailable' : tone === 'bad' ? 'critical' : tone === 'warn' ? 'high' : '';
  const badgeText = tone === 'bad' ? 'High!' : tone === 'warn' ? 'High' : '';
  const detailText = typeof gauge.detail === 'string' ? gauge.detail : gauge.detail?.text || '';
  const hasDetail = Boolean(detailText && detailText !== DASH);
  const srText = `${label}: ${valid ? gauge.valueText : 'no data'}${statusWord ? ` (${statusWord})` : ''}${hasDetail ? `, ${detailText}` : ''}${title ? `, ${title}` : ''}`;

  return (
    <div className={`p3-gauge${tone === 'bad' ? ' is-bad' : tone === 'warn' ? ' is-warn' : ''}`} role="img" aria-label={srText} title={title || undefined}>
      <GaugeRing
        pct={valid ? gauge.pct : null}
        valueText={valid ? gauge.valueText : DASH}
        size={78}
        stroke={7}
        toneOverride={ringTone}
      />
      <div className="p3-gauge-meta" aria-hidden="true">
        <div className="p3-gauge-label">
          <span>{label}</span>
          {badgeText && <em className={`p3-gauge-flag ${tone}`}>{badgeText}</em>}
        </div>
        <small>{detailNode ?? (hasDetail ? detailText : DASH)}</small>
      </div>
    </div>
  );
}

export function HomePage({ overview, storage, user, loading, error, onRefresh, navigate }) {
  const isAdmin = user?.role === 'admin';
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    setNowMs(Date.now());
    const remain = nextSlowExpiryMs(overview, Date.now());
    if (remain === null) return undefined;
    const t = setTimeout(() => setNowMs(Date.now()), Math.max(250, remain + 250));
    return () => clearTimeout(t);
  }, [overview, nowMs]);

  const entries = useMemo(() => buildServerEntries(overview, storage, nowMs), [overview, storage, nowMs]);

  const sysAttention = useMemo(() => systemAttentionItems(overview?.systems), [overview?.systems]);
  const badProblems = useMemo(
    () => [
      ...entries.flatMap((e) => e.problems.filter((p) => p.severity === 'bad')),
      ...sysAttention.filter((p) => p.severity === 'bad'),
    ],
    [entries, sysAttention],
  );
  const warnProblems = useMemo(
    () => [
      ...entries.flatMap((e) => e.problems.filter((p) => p.severity === 'warn')),
      ...sysAttention.filter((p) => p.severity === 'warn'),
    ],
    [entries, sysAttention],
  );
  const totalMinorUpdates = useMemo(
    () => entries.reduce((sum, e) => sum + e.updates, 0) + systemsPendingCount(overview?.systems),
    [entries, overview?.systems],
  );
  const manualList = useMemo(() => {
    const out = [];
    for (const e of entries) {
      if (e.kind !== 'docker') continue;
      for (const c of e.apps) {
        if (c.update?.blocked?.length) {
          out.push({
            host: e.name,
            name: c.name,
            to: c.update.tag,
            href: `/docker/${encodeURIComponent(c.host)}/${encodeURIComponent(c.name)}`,
          });
        }
      }
    }
    return out;
  }, [entries]);

  const showAttention = badProblems.length > 0 || warnProblems.length > 0 || manualList.length > 0 || totalMinorUpdates > 0;

  return (
    <div className="v2-enter">
      <div className="page-head" style={{ marginBottom: 20 }}>
        <div>
          <span className="eyebrow">{entries.length ? `${entries.length} server${entries.length === 1 ? '' : 's'}` : 'Overview'}</span>
          <h1>Servers</h1>
        </div>
        {entries.length > 0 && (
          <div className="page-actions">
            {isAdmin && (
              <button type="button" className="btn sm ghost" onClick={() => navigate('/settings?tab=server')}>
                <Icon.Plus /> Add server
              </button>
            )}
            <button type="button" className="btn sm" onClick={() => navigate('/resources')}>
              <Icon.Resources /> Memory usage
            </button>
          </div>
        )}
      </div>

      {error && !overview && (
        <Banner tone="bad" title="Could not load servers" action={<button type="button" className="btn sm" onClick={onRefresh}>Retry</button>}>
          {error}
        </Banner>
      )}

      {loading && !overview && <LoadingCards count={3} />}

      {overview && !entries.length && (
        <EmptyState
          title="No servers connected"
          message="Connect a Proxmox server or add a Docker host in Settings to start monitoring your infrastructure."
          action={<button type="button" className="btn primary" onClick={() => navigate(isAdmin ? '/settings?tab=server' : '/settings')}>{isAdmin ? 'Add server' : 'Open Settings'}</button>}
        />
      )}

      {showAttention && (
        <div className={`attn-strip${badProblems.length ? '' : ' calm'}`} role="region" aria-label="Needs attention">
          <div className="attn-strip-items">
            <span className="segbar-title" style={{ color: 'var(--ink)' }}>Needs attention</span>
            {badProblems.map((p, i) => (
              <a
                key={`${p.title}-${i}`}
                className="attn-chip bad"
                href={p.to}
                onClick={(e) => { e.preventDefault(); navigate(p.to); }}
              >
                <StatusDot tone="bad" />
                {p.title}{p.detail && p.severity === 'bad' && !p.title.includes('not answering') ? ` · ${p.detail}` : ''}
              </a>
            ))}
            {warnProblems.map((p, i) => (
              <a
                key={`warn-${p.title}-${i}`}
                className="attn-chip warn"
                href={p.to}
                onClick={(e) => { e.preventDefault(); navigate(p.to); }}
              >
                <StatusDot tone="warn" />
                {p.title}
              </a>
            ))}
            {manualList.map((m) => (
              <a
                key={`manual-${m.host}-${m.name}`}
                className="attn-chip warn"
                href={m.href}
                onClick={(e) => { e.preventDefault(); navigate(m.href); }}
              >
                {m.name} {m.to} manual · {m.host}
              </a>
            ))}
          </div>
          {totalMinorUpdates > 0 && (
            <button type="button" className="btn sm primary" onClick={() => navigate('/updates')}>
              {totalMinorUpdates} update{totalMinorUpdates === 1 ? '' : 's'} ready →
            </button>
          )}
        </div>
      )}

      {entries.length > 0 && (
        <div className="p3-bands">
          {entries.map((s) => {
            const gauges = serverGaugeData(s);
            const issueCount = s.problems.filter((p) => p.severity === 'bad').length;
            const totalUpd = s.updates + s.manualUpdates;
            let statusTone = 'good';
            let statusText = 'Online';
            if (s.offline) {
              statusTone = 'bad';
              statusText = 'Offline';
            } else if (s.late) {
              statusTone = 'warn';
              statusText = 'Slow to answer';
            } else if (issueCount > 0) {
              statusTone = 'bad';
              statusText = `${issueCount} issue${issueCount === 1 ? '' : 's'}`;
            } else if (s.hostError) {
              statusTone = 'warn';
              statusText = 'Online';
            }
            const to = s.path;
            const machineStamp = s.kind === 'docker' ? s.machineAt : s.asOf;
            const diskStamp = s.diskSource === 'storage' && s.storageAt ? fmtClock(s.storageAt).slice(0, 5) : null;
            let noteLine = null;
            if (s.late) {
              const parts = [];
              if (machineStamp) parts.push(`as of ${fmtClock(machineStamp).slice(0, 5)}`);
              else if (s.asOf) parts.push(`list as of ${fmtClock(s.asOf).slice(0, 5)}`);
              if (diskStamp) parts.push(`disk measured ${diskStamp}`);
              noteLine = parts.join(' · ') || null;
            } else if (s.hostError) {
              noteLine = s.hostLate ? 'Console helper slow' : 'Console helper not answering';
            }
            const diskTitle = diskStamp ? `From Storage, measured ${fmtClock(s.storageAt).slice(0, 5)}` : undefined;
            const hostSys = s.kind === 'docker' ? findSystemForDockerHost(overview?.systems, s.name) : null;

            return (
              <a
                key={s.id}
                className={`p3-band${s.offline ? ' offline' : ''}${s.late ? ' slow' : ''}`}
                data-slot={s.slot}
                href={to}
                onClick={(e) => { e.preventDefault(); navigate(to); }}
              >
                <div className="p3-band-id">
                  <span className="srv-ico lg"><ServerGlyph iconKey={s.iconKey} /></span>
                  <div style={{ minWidth: 0 }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                      <span className="p3-band-name">{s.name}</span>
                      <span className="status-inline"><StatusDot tone={statusTone} />{statusText}</span>
                    </div>
                    <div className="p3-band-sub">
                      {s.label}{s.uptime !== null && !s.offline ? ` · up ${fmtUptime(s.uptime)}` : ''}
                    </div>
                    {hostSys && (
                      <div className="home-sys-row">
                        <span className="pill sys-badge">Debian</span>
                        <SystemCountText system={hostSys} />
                        {hostSys.restart && <SystemStatusPill system={hostSys} />}
                      </div>
                    )}
                    {noteLine && <div className="p3-band-note">{noteLine}</div>}
                  </div>
                </div>

                <div className="p3-band-kpis">
                  <ServerGauge label="CPU" gauge={gauges.cpu} />
                  <ServerGauge
                    label="RAM"
                    gauge={gauges.ram}
                    detailNode={gauges.ram.detail ? (
                      <>
                        <span className="kpi-pair">{fmtBytes(gauges.ram.detail.used)} /</span>{' '}
                        <span className="kpi-pair">{fmtBytes(gauges.ram.detail.total)}</span>
                      </>
                    ) : DASH}
                  />
                  <ServerGauge
                    label="Disk"
                    gauge={gauges.disk}
                    title={diskTitle}
                    detailNode={gauges.disk.detail ? (
                      <>
                        <span className="kpi-pair">{fmtBytes(gauges.disk.detail.used)} /</span>{' '}
                        <span className="kpi-pair">{fmtBytes(gauges.disk.detail.total)}</span>
                      </>
                    ) : DASH}
                  />
                </div>

                <div className="p3-band-end">
                  <span className="small muted">
                    <strong style={{ color: 'var(--ink)' }}>{s.running}/{s.total}</strong> running
                  </span>
                  {totalUpd > 0 ? (
                    <span className="pill warn">{totalUpd} update{totalUpd === 1 ? '' : 's'}</span>
                  ) : (
                    <span className="small muted">{hostSys && (hostSys.waiting > 0 || hostSys.broken || hostSys.restart) ? 'Docker up to date' : 'Up to date'}</span>
                  )}
                  <span className="p3-arrow">Open server →</span>
                </div>
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
}
