// Pure SVG chart components (no external libraries).
// null values are rendered as gaps (never substituted with 0).
import React, { useState } from 'react';
import { DASH, fmtChartTooltipTime, isNum, pctTone } from '../lib/format.js';

export function GaugeRing({ pct, valueText, subText, size = 96, stroke = 10, toneOverride = '', ariaLabel = '' }) {
  const valid = isNum(pct);
  const clamped = valid ? Math.max(0, Math.min(100, pct)) : 0;
  const r = (size - stroke) / 2;
  const c = 2 * Math.PI * r;
  const dash = (clamped / 100) * c;
  const cls = toneOverride || (valid ? pctTone(clamped) : '');
  const colorVar = cls === 'bad'
    ? 'var(--bad)'
    : cls === 'warn'
      ? 'var(--warn)'
      : cls === 'host'
        ? 'var(--host)'
        : cls === 'srv'
          ? 'var(--srv, var(--accent))'
          : 'var(--accent)';
  const valueColor = cls === 'bad' ? 'var(--bad)' : cls === 'warn' ? 'var(--warn)' : cls === 'srv' ? 'var(--srv, var(--ink))' : undefined;

  return (
    <div
      className={`ring-box${cls ? ` tone-${cls}` : ''}`}
      style={{ width: `${size}px`, height: `${size}px` }}
      role={ariaLabel ? 'img' : undefined}
      aria-label={ariaLabel || undefined}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle cx={size / 2} cy={size / 2} r={r} fill="none" stroke="var(--meter-track)" strokeWidth={stroke} />
        {valid && clamped > 0 && (
          <circle
            cx={size / 2}
            cy={size / 2}
            r={r}
            fill="none"
            stroke={colorVar}
            strokeWidth={stroke}
            strokeLinecap="round"
            strokeDasharray={`${dash.toFixed(2)} ${c.toFixed(2)}`}
            transform={`rotate(-90 ${size / 2} ${size / 2})`}
            className="ring-arc-glow"
            style={{ '--ring-c': colorVar }}
          />
        )}
      </svg>
      <div className="ring-inner" aria-hidden={ariaLabel ? 'true' : undefined}>
        <b style={valueColor ? { color: valueColor } : undefined}>{valueText ?? DASH}</b>
        {subText && <span>{subText}</span>}
      </div>
    </div>
  );
}

export function Sparkline({ values, width = 112, height = 28, color = 'var(--accent)' }) {
  const list = Array.isArray(values) ? values : [];
  const nums = list.filter(isNum);
  if (nums.length < 2) {
    return <span className="xs muted">{DASH}</span>;
  }
  const min = Math.min(...nums) * 0.7;
  const max = Math.max(...nums, 0.001) * 1.15;
  const span = Math.max(max - min, 0.0005);

  const segments = [];
  let cur = [];
  list.forEach((v, i) => {
    if (!isNum(v)) {
      if (cur.length) { segments.push(cur); cur = []; }
      return;
    }
    const x = (i / Math.max(1, list.length - 1)) * width;
    const y = height - 3 - ((v - min) / span) * (height - 6);
    cur.push([x, y]);
  });
  if (cur.length) segments.push(cur);

  const lastSeg = segments[segments.length - 1];
  const lastPt = lastSeg?.[lastSeg.length - 1];

  return (
    <svg className="spark-svg" width={width} height={height} viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
      {segments.map((seg, idx) => {
        if (seg.length < 2) return null;
        const line = seg.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
        const area = `${seg[0][0].toFixed(1)},${height} ${line} ${seg[seg.length - 1][0].toFixed(1)},${height}`;
        return (
          <g key={idx}>
            <polygon points={area} fill={color} opacity="0.16" />
            <polyline points={line} fill="none" stroke={color} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
          </g>
        );
      })}
      {lastPt && <circle cx={lastPt[0].toFixed(1)} cy={lastPt[1].toFixed(1)} r="2.5" fill={color} />}
    </svg>
  );
}

export function AreaChart({
  series,
  labels = [],
  times = [],
  range = 'day',
  unit = '',
  height = 215,
  maxOverride = null,
  limitLine = null,
  limitLabel = '',
}) {
  const [hoverIdx, setHoverIdx] = useState(null);
  const W = 520;
  const H = height;
  const padL = 50;
  const padR = 12;
  const padT = 14;
  const padB = 26;
  const innerW = W - padL - padR;
  const innerH = H - padT - padB;

  const allNums = series.flatMap((s) => s.data.filter(isNum));
  if (!allNums.length) {
    return (
      <div className="muted small" style={{ height: `${H}px`, display: 'grid', placeItems: 'center' }}>
        No data recorded for this range ({DASH})
      </div>
    );
  }
  const pool = isNum(limitLine) ? [...allNums, limitLine] : allNums;
  const rawMax = isNum(maxOverride) ? maxOverride : Math.max(...pool, 0.1) * 1.18;
  const yMax = Math.max(rawMax, 0.1);

  const toX = (i, len) => padL + (i / Math.max(len - 1, 1)) * innerW;
  const toY = (v) => padT + innerH - (Math.max(0, Math.min(yMax, v)) / yMax) * innerH;

  const fmtTick = (val) => (val >= 100 ? Math.round(val) : val >= 10 ? val.toFixed(0) : val.toFixed(1));
  const len = Math.max(times.length, ...series.map((s) => s.data.length), 0);
  const canHover = len > 0 && times.length > 0;

  const handlePointerMove = (e) => {
    if (!canHover) return;
    const rect = e.currentTarget.getBoundingClientRect();
    if (!rect.width) return;
    const svgX = ((e.clientX - rect.left) / rect.width) * W;
    const ratio = Math.max(0, Math.min(1, (svgX - padL) / innerW));
    const idx = Math.round(ratio * Math.max(len - 1, 0));
    setHoverIdx(idx);
  };

  const activeIdx = canHover && hoverIdx !== null && hoverIdx < len ? hoverIdx : null;
  const activeX = activeIdx !== null ? toX(activeIdx, len) : 0;
  const activePct = activeIdx !== null ? (activeX / W) * 100 : 0;
  const flipLeft = activePct > 58;

  return (
    <div className="area-chart-wrap" onPointerMove={handlePointerMove} onPointerLeave={() => setHoverIdx(null)}>
      <svg className="area-chart-svg" viewBox={`0 0 ${W} ${H}`} width="100%" role="img" aria-label="Time-series chart">
        {[0, 0.5, 1].map((t) => {
          const val = yMax * t;
          const y = toY(val);
          return (
            <g key={t}>
              <line x1={padL} y1={y} x2={W - padR} y2={y} stroke="var(--rule)" strokeDasharray={t === 0 ? undefined : '3 3'} />
              <text x={padL - 7} y={y + 4} textAnchor="end" fill="var(--muted)" fontSize="10.5" fontFamily="var(--mono)">
                {fmtTick(val)}{unit}
              </text>
            </g>
          );
        })}
        {isNum(limitLine) && (
          <g>
            <line x1={padL} y1={toY(limitLine)} x2={W - padR} y2={toY(limitLine)} stroke="var(--bad)" strokeWidth="1.2" strokeDasharray="5 4" opacity="0.78" />
            <text x={W - padR} y={Math.max(11, toY(limitLine) - 4)} textAnchor="end" fill="var(--bad)" fontSize="10" fontFamily="var(--mono)">
              {limitLabel}
            </text>
          </g>
        )}
        {series.map((s, si) => {
          const segs = [];
          let cur = [];
          s.data.forEach((v, i) => {
            if (!isNum(v)) {
              if (cur.length) { segs.push(cur); cur = []; }
              return;
            }
            cur.push([toX(i, s.data.length), toY(v)]);
          });
          if (cur.length) segs.push(cur);
          return segs.map((seg, idx) => {
            if (seg.length < 2) {
              return <circle key={`${si}-${idx}`} cx={seg[0][0]} cy={seg[0][1]} r="2.2" fill={s.color} />;
            }
            const line = seg.map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(' ');
            const base = (padT + innerH).toFixed(1);
            const area = `${seg[0][0].toFixed(1)},${base} ${line} ${seg[seg.length - 1][0].toFixed(1)},${base}`;
            return (
              <g key={`${si}-${idx}`}>
                <polygon points={area} fill={s.color} opacity="0.14" />
                <polyline points={line} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              </g>
            );
          });
        })}
        {activeIdx !== null && (
          <g className="chart-hover-mark">
            <line x1={activeX} y1={padT} x2={activeX} y2={padT + innerH} stroke="var(--rule-strong)" strokeWidth="1" strokeDasharray="3 3" />
            {series.map((s, si) => {
              const v = s.data[activeIdx];
              if (!isNum(v)) return null;
              return <circle key={si} cx={activeX} cy={toY(v)} r="3.5" fill={s.color} stroke="var(--glass-strong)" strokeWidth="1.5" />;
            })}
          </g>
        )}
        {labels.map((lbl, idx) => {
          const x = padL + (idx / Math.max(labels.length - 1, 1)) * innerW;
          const anchor = idx === 0 ? 'start' : idx === labels.length - 1 ? 'end' : 'middle';
          return (
            <text key={idx} x={x} y={H - 5} textAnchor={anchor} fill="var(--muted)" fontSize="10.5" fontFamily="var(--mono)">
              {lbl}
            </text>
          );
        })}
      </svg>
      {activeIdx !== null && (
        <div
          className="chart-tooltip"
          role="status"
          style={flipLeft ? { right: `${Math.max(2, 100 - activePct + 2)}%` } : { left: `${Math.min(72, activePct + 2)}%` }}
        >
          <div className="chart-tooltip-time mono">{fmtChartTooltipTime(times[activeIdx], range)}</div>
          {series.map((s, si) => {
            const v = s.data[activeIdx];
            return (
              <div key={si} className="chart-tooltip-row">
                <i style={{ background: s.color }} />
                <span>{s.name || 'Value'}</span>
                <strong className="mono">{isNum(v) ? `${fmtTick(v)}${unit}` : DASH}</strong>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function layoutTreemap(items, x, y, w, h) {
  const valid = items.filter((it) => isNum(it.memory) && it.memory > 0).slice().sort((a, b) => b.memory - a.memory);
  if (!valid.length) return [];
  const out = [];

  function subdivide(list, rx, ry, rw, rh) {
    if (list.length === 1) {
      out.push({ item: list[0], x: rx, y: ry, w: rw, h: rh });
      return;
    }
    const sum = list.reduce((s, i) => s + i.memory, 0);
    let acc = 0;
    let split = 1;
    for (let i = 0; i < list.length - 1; i++) {
      acc += list[i].memory;
      split = i + 1;
      if (acc >= sum / 2) break;
    }
    const left = list.slice(0, split);
    const right = list.slice(split);
    const ratio = left.reduce((s, i) => s + i.memory, 0) / sum;
    if (rw >= rh) {
      const lw = rw * ratio;
      subdivide(left, rx, ry, lw, rh);
      subdivide(right, rx + lw, ry, rw - lw, rh);
    } else {
      const lh = rh * ratio;
      subdivide(left, rx, ry, rw, lh);
      subdivide(right, rx, ry + lh, rw, rh - lh);
    }
  }

  subdivide(valid, x, y, w, h);
  return out;
}
