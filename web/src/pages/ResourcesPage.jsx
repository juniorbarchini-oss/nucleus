import React, { useEffect, useMemo, useState } from 'react';
import { api } from '../lib/api.js';
import { DASH, fmtBytes, fmtTime, isNum, pctOf, pctTone } from '../lib/format.js';
import { hostCards } from '../lib/hosts.js';
import { layoutTreemap } from '../components/Charts.jsx';
import { Icon } from '../components/Icons.jsx';
import { Banner, EmptyState } from '../components/Ui.jsx';

const SMALL_THRESHOLD_BYTES = 170 * 1024 * 1024;
const DOCKER_PALETTES = ['srv', 'med'];

// The disks of every machine, which the cards of the first page only add up.
function Storages({ overview }) {
  const cards = hostCards(overview).filter((c) => c.storages.length);
  if (!cards.length) return null;
  return cards.map((card) => (
    <div key={card.key} className="panel">
      <div className="panel-title">
        <span>Storage · {card.name}</span>
        {card.error && <span className="small muted">not answering, as it was at {fmtTime(card.asOf)}</span>}
      </div>
      <div className="storages-grid">
        {card.storages.map((s) => {
          const pct = pctOf(s.used, s.total);
          const tone = pctTone(pct);
          return (
            <div key={s.name} className="storage-item">
              <div className="storage-top">
                <strong title={s.name}>{s.name}</strong>
                <span className="pct">{isNum(pct) ? `${pct < 1 && pct > 0 ? pct.toFixed(1) : Math.round(pct)}%` : DASH}</span>
              </div>
              <div className={`meter-bar thin ${tone === 'bad' || tone === 'warn' ? tone : ''}`}><i style={{ width: `${isNum(pct) ? Math.max(pct > 0 ? 2 : 0, pct) : 0}%` }} /></div>
              <span className="storage-sub">{fmtBytes(s.used)} / {fmtBytes(s.total)}</span>
            </div>
          );
        })}
      </div>
    </div>
  ));
}

export function ResourcesPage({ overview }) {
  const [usage, setUsage] = useState(null);
  const [error, setError] = useState('');
  const [mode, setMode] = useState(() => (typeof window !== 'undefined' && window.innerWidth <= 860 ? 'bars' : 'treemap'));
  const [filter, setFilter] = useState('all');
  const [expanded, setExpanded] = useState({});
  const [selectedName, setSelectedName] = useState(null);
  const [showSmall, setShowSmall] = useState(false);

  const load = async () => {
    setError('');
    try {
      const data = await api.get('/api/usage');
      setUsage(data);
    } catch (err) {
      setError(err.message);
    }
  };

  useEffect(() => { load(); }, []);

  const groups = usage?.groups || [];

  const wheres = useMemo(() => {
    const s = new Set(groups.filter((g) => g.kind === 'docker').map((g) => String(g.where || 'docker')));
    return Array.from(s).sort();
  }, [groups]);

  const whereClass = useMemo(() => {
    const map = {};
    wheres.forEach((w, i) => {
      map[w] = DOCKER_PALETTES[i % DOCKER_PALETTES.length];
    });
    return map;
  }, [wheres]);

  const groupClass = (g) => {
    if (g.kind === 'oci') return 'oci';
    return whereClass[String(g.where || 'docker')] || 'srv';
  };

  const filtered = useMemo(() => {
    return groups.filter((g) => {
      if (filter === 'all') return true;
      if (filter === 'oci') return g.kind === 'oci';
      if (filter === 'movable') return g.kind === 'docker' && g.single;
      return String(g.where || '') === filter;
    });
  }, [groups, filter]);

  const totals = useMemo(() => {
    const sum = (arr) => arr.reduce((acc, g) => acc + (isNum(g.memory) ? g.memory : 0), 0);
    const oci = sum(groups.filter((g) => g.kind === 'oci'));
    const byWhere = wheres.map((w) => ({
      name: w,
      cls: whereClass[w] || 'srv',
      bytes: sum(groups.filter((g) => g.kind === 'docker' && String(g.where || 'docker') === w)),
    }));
    const all = oci + byWhere.reduce((s, x) => s + x.bytes, 0);
    return { oci, byWhere, all };
  }, [groups, wheres, whereClass]);

  const treemapData = useMemo(() => {
    const large = [];
    const small = [];
    for (const g of filtered) {
      if ((g.memory || 0) >= SMALL_THRESHOLD_BYTES || filtered.length <= 8) large.push(g);
      else small.push(g);
    }
    const items = [...large];
    if (small.length > 0) {
      items.push({
        name: `${small.length} smaller apps`,
        memory: small.reduce((s, x) => s + (x.memory || 0), 0),
        isOther: true,
        items: small,
      });
    }
    return { tiles: layoutTreemap(items, 0, 0, 100, 100), small };
  }, [filtered]);

  const maxMem = Math.max(...filtered.map((g) => g.memory || 0), 1);

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">Memory footprint</span>
          <h1>Resources</h1>
          <p className="lede">Who is using memory across OCI and Docker containers.</p>
        </div>
        <div className="page-actions">
          <button type="button" className="btn" onClick={load}><Icon.Refresh /> Refresh</button>
        </div>
      </div>

      {error && <Banner tone="bad" title="Could not load resource usage">{error}</Banner>}

      {(usage?.sources || []).filter((s) => s.error).map((s) => (
        <Banner key={s.name} tone="warn" title={`Source unavailable: ${s.name}`}>{s.error}</Banner>
      ))}

      {!usage && !error && (
        <div className="skeleton-card"><div className="skel h24" /><div className="skel h44" /><div className="skel h44" /></div>
      )}

      {usage && !groups.length && (
        <EmptyState icon={<Icon.Resources />} title="No usage data" message="Connect Proxmox or a Docker host to see memory usage per app." />
      )}

      {usage && groups.length > 0 && (
        <>
          <div className="panel page-measure">
            <div className="panel-title">
              <span>Combined app memory</span>
              <span className="mono">{totals.all ? fmtBytes(totals.all) : DASH}</span>
            </div>
            <div className="res-stack-bar" role="img" aria-label="Memory distribution bar">
              {totals.all > 0 && (
                <>
                  <i style={{ width: `${Math.max(1, (totals.oci / totals.all) * 100)}%`, background: 'var(--accent)' }} title={`OCI: ${fmtBytes(totals.oci)}`} />
                  {totals.byWhere.map((entry) => (
                    <i
                      key={entry.name}
                      style={{
                        width: `${(entry.bytes / totals.all) * 100}%`,
                        background: entry.cls === 'med' ? 'var(--docker-m)' : 'var(--docker-s)',
                      }}
                      title={`Docker (${entry.name}): ${fmtBytes(entry.bytes)}`}
                    />
                  ))}
                </>
              )}
            </div>
            <div className="res-legend">
              <span className="res-legend-item"><span className="res-swatch oci" />OCI <strong>{fmtBytes(totals.oci)}</strong></span>
              {totals.byWhere.map((entry) => (
                <span key={entry.name} className="res-legend-item">
                  <span className={`res-swatch ${entry.cls}`} />
                  Docker ({entry.name}) <strong>{fmtBytes(entry.bytes)}</strong>
                </span>
              ))}
            </div>
          </div>

          <div className="card-grid mt-16">
            <Storages overview={overview} />
          </div>

          <div className="toolbar mt-16">
            <div className="seg wrap-mob" role="group" aria-label="Filter resources">
              <button type="button" aria-pressed={filter === 'all'} onClick={() => setFilter('all')}>All</button>
              <button type="button" aria-pressed={filter === 'oci'} onClick={() => setFilter('oci')}>OCI</button>
              {wheres.map((w) => (
                <button key={w} type="button" aria-pressed={filter === w} onClick={() => setFilter(w)}>{w}</button>
              ))}
              <button type="button" aria-pressed={filter === 'movable'} onClick={() => setFilter('movable')}>Could move to OCI</button>
            </div>
            <div className="seg" role="group" aria-label="Display mode">
              <button type="button" aria-pressed={mode === 'treemap'} onClick={() => setMode('treemap')}>Treemap</button>
              <button type="button" aria-pressed={mode === 'bars'} onClick={() => setMode('bars')}>Bars</button>
            </div>
          </div>

          {mode === 'treemap' ? (
            <div className="panel page-measure">
              <div className="treemap-wrap">
                {treemapData.tiles.map((t) => {
                  const it = t.item;
                  const cls = it.isOther ? 'other' : groupClass(it);
                  const active = selectedName === it.name || (it.isOther && showSmall);
                  return (
                    <button
                      key={it.name}
                      type="button"
                      className={`tm-tile ${cls} ${active ? 'active' : ''}`}
                      style={{ left: `${t.x}%`, top: `${t.y}%`, width: `${t.w}%`, height: `${t.h}%` }}
                      onClick={() => {
                        if (it.isOther) {
                          setShowSmall((s) => !s);
                          setSelectedName(null);
                        } else {
                          setSelectedName(it.name);
                          setShowSmall(false);
                        }
                      }}
                    >
                      <div className="tm-tile-inner">
                        <div>
                          <div className="tm-name">{it.name}</div>
                          <div className="tm-val">{fmtBytes(it.memory)}</div>
                        </div>
                        {!it.isOther && it.kind === 'docker' && it.single && t.h >= 19 && (
                          <span className="tm-badge">could move</span>
                        )}
                        {it.isOther && t.h >= 17 && <span className="tm-badge">expand</span>}
                      </div>
                    </button>
                  );
                })}
              </div>

              {showSmall && treemapData.small.length > 0 && (
                <div className="mt-16">
                  <div className="panel-title">Smaller apps ({treemapData.small.length})</div>
                  <div className="res-bar-list">
                    {treemapData.small.map((g) => (
                      <div key={`${g.where}-${g.name}`} className="res-group-card">
                        <div className="res-group-head" style={{ cursor: 'default' }}>
                          <div className="res-group-title">
                            <strong>{g.name}</strong>
                            <span className="tag">{g.where}</span>
                            {g.kind === 'docker' && g.single && <span className="tag accent">could move to OCI</span>}
                          </div>
                          <div className={`meter-bar ${g.kind === 'oci' ? '' : groupClass(g) === 'med' ? 'docker-m' : 'docker-s'}`}>
                            <i style={{ width: `${Math.max(2, ((g.memory || 0) / maxMem) * 100)}%` }} />
                          </div>
                          <span className="res-group-val">{fmtBytes(g.memory)}</span>
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {selectedName && (() => {
                const g = filtered.find((x) => x.name === selectedName);
                if (!g) return null;
                return (
                  <div className="mt-16 panel" style={{ background: 'var(--glass-soft)', boxShadow: 'none' }}>
                    <div className="panel-title">
                      <span>{g.name} · {g.kind === 'oci' ? 'OCI' : 'Docker (read-only)'} on {g.where}</span>
                      <span className="mono">{fmtBytes(g.memory)}</span>
                    </div>
                    <div className="res-members" style={{ borderTop: 0, padding: 0, background: 'transparent' }}>
                      {(g.parts || []).map((p) => (
                        <div key={p.name} className="res-member-row">
                          <span className="mono">{p.name}</span>
                          <div className={`meter-bar thin ${g.kind === 'oci' ? '' : groupClass(g) === 'med' ? 'docker-m' : 'docker-s'}`}>
                            <i style={{ width: `${g.memory ? Math.max(2, ((p.memory || 0) / g.memory) * 100) : 0}%` }} />
                          </div>
                          <span className="mono small" style={{ textAlign: 'right' }}>{fmtBytes(p.memory)}</span>
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })()}
            </div>
          ) : (
            <div className="res-bar-list">
              {filtered.map((g) => {
                const key = `${g.where}-${g.name}`;
                const isOpen = Boolean(expanded[key]);
                const hasParts = (g.parts || []).length > 1;
                return (
                  <div key={key} className="res-group-card">
                    <button
                      type="button"
                      className="res-group-head"
                      onClick={() => hasParts && setExpanded((e) => ({ ...e, [key]: !e[key] }))}
                      aria-expanded={hasParts ? isOpen : undefined}
                    >
                      <div className="res-group-title">
                        <strong>{g.name}</strong>
                        <span className="tag">{g.kind === 'oci' ? 'OCI' : `${g.where}`}</span>
                        {g.kind === 'docker' && g.single && <span className="tag accent">could move to OCI</span>}
                        {hasParts && <span className="xs muted">{g.parts.length} parts {isOpen ? '▾' : '▸'}</span>}
                      </div>
                      <div className={`meter-bar ${g.kind === 'oci' ? '' : groupClass(g) === 'med' ? 'docker-m' : 'docker-s'}`}>
                        <i style={{ width: `${Math.max(2, ((g.memory || 0) / maxMem) * 100)}%` }} />
                      </div>
                      <span className="res-group-val">{fmtBytes(g.memory)}</span>
                    </button>
                    {hasParts && isOpen && (
                      <div className="res-members">
                        {g.parts.map((p) => (
                          <div key={p.name} className="res-member-row">
                            <span className="mono">{p.name}</span>
                            <div className={`meter-bar thin ${g.kind === 'oci' ? '' : groupClass(g) === 'med' ? 'docker-m' : 'docker-s'}`}>
                              <i style={{ width: `${g.memory ? Math.max(2, ((p.memory || 0) / g.memory) * 100) : 0}%` }} />
                            </div>
                            <span className="mono small" style={{ textAlign: 'right' }}>{fmtBytes(p.memory)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </>
      )}

      {!(usage && groups.length > 0) && (
        <div className="card-grid mt-16"><Storages overview={overview} /></div>
      )}
    </div>
  );
}
