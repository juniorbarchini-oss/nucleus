import React from 'react';
import { DASH, fmtBytes, isNum } from '../lib/format.js';
import { Icon } from './Icons.jsx';

export function ServerGlyph({ iconKey, className = '' }) {
  const MapIcon = {
    rack: Icon.Rack,
    server: Icon.Server,
    layers: Icon.Layers,
    database: Icon.Database,
    box: Icon.Box,
  }[iconKey] || Icon.Server;
  return <MapIcon className={className} />;
}

export function Crumbs({ items, navigate }) {
  const backItem = items.length >= 2 ? items[items.length - 2] : null;
  const go = (to) => (e) => {
    e.preventDefault();
    navigate(to);
  };
  return (
    <div className="p3-crumb-row">
      {backItem?.to && (
        <button
          type="button"
          className="btn sm ghost p3-back-btn"
          onClick={() => navigate(backItem.to)}
          aria-label={`Back to ${backItem.label}`}
        >
          <Icon.ArrowLeft /> Back
        </button>
      )}
      <nav className="crumbs" aria-label="Breadcrumb">
        {items.map((it, idx) => (
          <React.Fragment key={`${it.label}-${idx}`}>
            {idx > 0 && <span aria-hidden="true" className="crumbs-sep">/</span>}
            {idx < items.length - 1 && it.to ? (
              <a href={it.to} onClick={go(it.to)}>{it.label}</a>
            ) : (
              <span>{it.label}</span>
            )}
          </React.Fragment>
        ))}
      </nav>
    </div>
  );
}

export function StatusDot({ tone = 'good' }) {
  const cls = tone === 'bad' || tone === 'unhealthy' ? 'bad' : tone === 'off' || tone === 'stopped' ? 'off' : tone === 'warn' ? 'warn' : 'good';
  return <span className={`p3-dot ${cls}`} aria-hidden="true" />;
}

export function TriBar({ appBytes, otherBytes, totalBytes, label, compact = false, showLegend = true }) {
  const valid = isNum(totalBytes) && totalBytes > 0;
  const app = isNum(appBytes) ? Math.max(0, appBytes) : 0;
  const other = isNum(otherBytes) ? Math.max(0, otherBytes) : 0;
  const free = valid ? Math.max(0, totalBytes - app - other) : null;
  const appPct = valid ? Math.min(100, (app / totalBytes) * 100) : 0;
  const otherPct = valid ? Math.min(100 - appPct, (other / totalBytes) * 100) : 0;
  const tiny = app > 0 && appPct < 2.6;

  return (
    <div className="segbar-block">
      <div className={`tribar${compact ? ' sm' : ''}`} role="img" aria-label={`${label}: ${fmtBytes(appBytes)} used of ${fmtBytes(totalBytes)}`}>
        {app > 0 && (
          <i
            className={tiny ? 'minvis' : ''}
            style={{ width: `${appPct.toFixed(2)}%`, background: 'var(--srv, var(--accent))' }}
            title={`${label}: ${fmtBytes(appBytes)}`}
          />
        )}
        {other > 0 && (
          <i
            className="other"
            style={{ width: `${otherPct.toFixed(2)}%` }}
            title={`Other: ${fmtBytes(otherBytes)}`}
          />
        )}
      </div>
      {showLegend && (
        <div className="segbar-legend">
          <span><b style={{ background: 'var(--srv, var(--accent))' }} />{label} <em>{isNum(appBytes) ? fmtBytes(appBytes) : DASH}</em></span>
          <span><b className="swatch-other" />Other <em>{isNum(otherBytes) ? fmtBytes(otherBytes) : DASH}</em></span>
          <span><b className="swatch-free" />Free <em>{free !== null ? fmtBytes(free) : DASH}</em></span>
        </div>
      )}
    </div>
  );
}

export function fmtShortBytes(bytes) {
  return isNum(bytes) && bytes >= 0 ? fmtBytes(bytes) : DASH;
}
