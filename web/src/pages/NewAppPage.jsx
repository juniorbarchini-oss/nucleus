import React, { useEffect, useRef, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { DASH, fmtBytes, shortDigest } from '../lib/format.js';
import { Banner } from '../components/Ui.jsx';

export function NewAppPage({ servers = [], search = '', user, navigate, onNotify }) {
  const isAdmin = user?.role === 'admin';
  const opIdRef = useRef(makeOpId());
  const optsReqRef = useRef(0);
  const initialServer = (() => {
    const q = new URLSearchParams(search || '').get('server');
    if (q && servers.some((s) => s.id === q)) return q;
    return servers[0]?.id || '';
  })();
  const [serverId, setServerId] = useState(initialServer);
  const [step, setStep] = useState(1);
  const [options, setOptions] = useState(null);
  const [error, setError] = useState('');
  const [inspecting, setInspecting] = useState(false);
  const [creating, setCreating] = useState(false);

  // Step 1
  const [image, setImage] = useState('');
  const [tag, setTag] = useState('');
  const [meta, setMeta] = useState(null);

  // Step 2: env & volumes
  const [envRows, setEnvRows] = useState([]);
  const [mounts, setMounts] = useState([]);
  const [ephemeral, setEphemeral] = useState([]);
  const [stateless, setStateless] = useState(false);

  // Step 3: container settings
  const [vmid, setVmid] = useState('');
  const [name, setName] = useState('');
  const [storage, setStorage] = useState('');
  const [backupStorage, setBackupStorage] = useState('');
  const [rootfsGb, setRootfsGb] = useState(2);
  const [memoryMb, setMemoryMb] = useState(256);
  const [cores, setCores] = useState(1);
  const [bridge, setBridge] = useState('');
  const [ip, setIp] = useState('');
  const [gateway, setGateway] = useState('');
  const [healthType, setHealthType] = useState('http');
  const [healthPort, setHealthPort] = useState('80');
  const [healthPath, setHealthPath] = useState('/');

  useEffect(() => {
    if (!serverId && servers.length > 0) setServerId(servers[0].id);
  }, [serverId, servers]);

  useEffect(() => {
    if (!isAdmin || !serverId) return;
    const reqId = ++optsReqRef.current;
    setOptions(null);
    setError('');
    setMeta(null);
    setStep(1);
    api.get(`/api/servers/${encodeURIComponent(serverId)}/options`)
      .then((opts) => {
        if (reqId !== optsReqRef.current) return;
        setOptions(opts);
        setVmid(String(opts.nextVmid || ''));
        setGateway(opts.gateway || '');
        setBridge(opts.bridges?.[0] || '');
        const appStor = (opts.storages || []).find((s) => s.apps);
        const bakStor = (opts.storages || []).find((s) => s.backups);
        setStorage(appStor?.name || '');
        setBackupStorage(bakStor?.name || '');
      })
      .catch((err) => {
        if (reqId === optsReqRef.current) setError(err.message);
      });
  }, [isAdmin, serverId]);

  if (!isAdmin) {
    return <Banner tone="info" title="Admin required">Only administrators can create new OCI apps.</Banner>;
  }

  const inspectImage = async (e) => {
    e?.preventDefault();
    if (!serverId) return;
    setInspecting(true);
    setError('');
    const mine = optsReqRef.current; // of this server
    try {
      const res = await api.get(`/api/servers/${encodeURIComponent(serverId)}/image?image=${encodeURIComponent(image.trim())}&tag=${encodeURIComponent(tag.trim())}`);
      if (mine !== optsReqRef.current) return;
      setMeta(res);
      const shortName = image.trim().split('/').pop().replace(/[^a-z0-9-]/gi, '-').toLowerCase();
      if (!name) setName(shortName);
      setEnvRows(Object.entries(res.env || {}).map(([k, v]) => ({ key: k, value: String(v ?? '') })));
      const vols = res.volumes || [];
      setMounts(vols.map((v) => ({ path: v, gb: 2 })));
      setEphemeral([]);
      setStateless(vols.length === 0);
      const firstPort = (res.ports || [])[0];
      if (firstPort) setHealthPort(String(firstPort).split('/')[0]);
      setStep(2);
    } catch (err) {
      if (mine === optsReqRef.current) setError(err.message);
    } finally {
      setInspecting(false);
    }
  };

  const toggleVolumeMount = (path, checked) => {
    if (checked) {
      setMounts((m) => (m.some((x) => x.path === path) ? m : [...m, { path, gb: 2 }]));
      setEphemeral((e) => e.filter((x) => x !== path));
    } else {
      setMounts((m) => m.filter((x) => x.path !== path));
      setEphemeral((e) => (e.includes(path) ? e : [...e, path]));
    }
  };

  const submitCreate = async () => {
    setError('');
    if (!meta) return setError('Inspect an image first.');
    if (!stateless && mounts.length === 0) return setError('Add at least one persistent mount or mark this app as stateless.');
    const ipHost = ip.split('/')[0].trim();
    const health = healthType === 'http'
      ? { type: 'http', url: `http://${ipHost}:${healthPort}${healthPath.startsWith('/') ? healthPath : '/' + healthPath}` }
      : healthType === 'tcp'
        ? { type: 'tcp', host: ipHost, port: Number(healthPort) }
        : { type: 'running' };

    const env = {};
    for (const r of envRows) {
      if (r.key.trim()) env[r.key.trim()] = r.value;
    }

    setCreating(true);
    try {
      const id = opIdRef.current;
      await api.post(`/api/servers/${encodeURIComponent(serverId)}/apps`, {
        id,
        vmid: Number(vmid),
        name: name.trim(),
        image: meta.image,
        tag: meta.tag,
        digest: meta.digest,
        storage,
        rootfs_gb: Number(rootfsGb),
        memory_mb: Number(memoryMb),
        cores: Number(cores),
        bridge,
        ip: ip.trim(),
        gateway: gateway.trim(),
        env,
        mounts: mounts.map((m) => ({ path: m.path.trim(), gb: Number(m.gb) })),
        ephemeral,
        stateless,
        backup_storage: backupStorage,
        health,
      });
      onNotify?.(`Creating ${name.trim()}…`, 'good');
      navigate(`/operations/${id}`);
    } catch (err) {
      setError(err.message);
    } finally {
      setCreating(false);
    }
  };

  return (
    <div>
      <div className="page-head">
        <div>
          <span className="eyebrow">Create</span>
          <h1>New app</h1>
          <p className="lede">Inspect an OCI image, confirm variables and persistent mounts, then deploy it as a Proxmox container.</p>
        </div>
      </div>

      <div className="wizard-narrow">
        {servers.length > 1 && (
          <div className="panel" style={{ marginBottom: 16 }}>
            <div className="field" style={{ maxWidth: 320 }}>
              <label htmlFor="new-server">Proxmox server</label>
              <select id="new-server" value={serverId} onChange={(e) => setServerId(e.target.value)}>
                {servers.map((s) => <option key={s.id} value={s.id}>{s.name}</option>)}
              </select>
            </div>
          </div>
        )}
        <div className="wizard-steps">
        {['Image & tag', 'Env & volumes', 'Resources & network', 'Review & create'].map((lbl, i) => {
          const n = i + 1;
          return (
            <button
              key={lbl}
              type="button"
              className={`wizard-step ${step === n ? 'active' : step > n ? 'done' : ''}`}
              onClick={() => (n === 1 || meta) && setStep(n)}
            >
              <span className="ws-num">{step > n ? '✓' : n}</span>
              <span className="ws-lbl">{lbl}</span>
            </button>
          );
        })}
      </div>

      {error && <Banner tone="bad" title="Could not proceed">{error}</Banner>}

      <div className="panel">
        {step === 1 && (
          <form className="field-stack" onSubmit={inspectImage}>
            <div className="field-grid">
              <div className="field">
                <label htmlFor="new-img">OCI image</label>
                <input id="new-img" type="text" value={image} onChange={(e) => setImage(e.target.value)} placeholder="docker.io/org/app" required />
              </div>
              <div className="field">
                <label htmlFor="new-tag">Tag</label>
                <input id="new-tag" type="text" value={tag} onChange={(e) => setTag(e.target.value)} placeholder="1.2.3" required />
              </div>
            </div>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="submit" className="btn primary" disabled={inspecting}>
                {inspecting ? 'Inspecting…' : 'Inspect image'}
              </button>
            </div>
          </form>
        )}

        {step === 2 && meta && (
          <div className="field-stack">
            <dl className="facts" style={{ boxShadow: 'none', border: '1px solid var(--rule)' }}>
              <div><dt>Digest</dt><dd className="mono small">{shortDigest(meta.digest)}</dd></div>
              <div><dt>Ports</dt><dd className="mono small">{meta.ports?.length ? meta.ports.join(', ') : DASH}</dd></div>
              <div><dt>Entrypoint</dt><dd className="mono small">{meta.entrypoint?.length ? meta.entrypoint.join(' ') : DASH}</dd></div>
              <div><dt>User / CWD</dt><dd className="mono small">{meta.user || DASH} · {meta.cwd || DASH}</dd></div>
            </dl>

            <div>
              <div className="panel-title">Persistent volumes</div>
              {(meta.volumes || []).length > 0 && (
                <div className="field-stack" style={{ gap: 8 }}>
                  {meta.volumes.map((v) => {
                    const m = mounts.find((x) => x.path === v);
                    return (
                      <div key={v} className="row" style={{ justifyContent: 'space-between' }}>
                        <label className="ack-check">
                          <input type="checkbox" checked={Boolean(m)} onChange={(e) => toggleVolumeMount(v, e.target.checked)} />
                          <span className="mono">{v}</span>
                        </label>
                        {m && (
                          <input
                            type="number"
                            min={1}
                            value={m.gb}
                            onChange={(e) => setMounts((ms) => ms.map((x) => (x.path === v ? { ...x, gb: e.target.value } : x)))}
                            style={{ width: 90, padding: '6px 10px', borderRadius: 8, border: '1px solid var(--rule-strong)', background: 'var(--field)', color: 'var(--ink)' }}
                            aria-label={`Size in GiB for ${v}`}
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
              <label className="ack-check mt-12">
                <input type="checkbox" checked={stateless} onChange={(e) => setStateless(e.target.checked)} />
                <span>This app is stateless (no persistent data mounts required).</span>
              </label>
            </div>

            <div>
              <div className="panel-title">Environment variables</div>
              {envRows.map((row, idx) => (
                <div key={idx} className="row mt-8">
                  <input
                    type="text"
                    placeholder="KEY"
                    value={row.key}
                    onChange={(e) => setEnvRows((rs) => rs.map((r, i) => (i === idx ? { ...r, key: e.target.value } : r)))}
                    style={{ flex: '1 1 180px', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--rule-strong)', background: 'var(--field)', color: 'var(--ink)', fontFamily: 'var(--mono)' }}
                  />
                  <input
                    type="password"
                    placeholder="value"
                    value={row.value}
                    onChange={(e) => setEnvRows((rs) => rs.map((r, i) => (i === idx ? { ...r, value: e.target.value } : r)))}
                    style={{ flex: '1 1 200px', padding: '8px 10px', borderRadius: 8, border: '1px solid var(--rule-strong)', background: 'var(--field)', color: 'var(--ink)' }}
                  />
                  <button type="button" className="btn sm danger" onClick={() => setEnvRows((rs) => rs.filter((_, i) => i !== idx))}>Remove</button>
                </div>
              ))}
              <button type="button" className="btn sm mt-12" onClick={() => setEnvRows((rs) => [...rs, { key: '', value: '' }])}>Add variable</button>
            </div>

            <div className="confirm-bar">
              <button type="button" className="btn" onClick={() => setStep(1)}>Back</button>
              <button type="button" className="btn primary" onClick={() => setStep(3)}>Next</button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="field-stack">
            <div className="field-grid">
              <div className="field"><label htmlFor="n-name">App name</label><input id="n-name" type="text" value={name} onChange={(e) => setName(e.target.value)} required /></div>
              <div className="field"><label htmlFor="n-vmid">VMID</label><input id="n-vmid" type="number" value={vmid} onChange={(e) => setVmid(e.target.value)} required /></div>
              <div className="field">
                <label htmlFor="n-ip">IP / CIDR</label>
                <input
                  id="n-ip"
                  type="text"
                  value={ip}
                  onChange={(e) => setIp(e.target.value)}
                  placeholder={options?.prefix ? `192.0.2.x/${options.prefix}` : '192.0.2.20/24'}
                  required
                />
              </div>
              <div className="field"><label htmlFor="n-gw">Gateway</label><input id="n-gw" type="text" value={gateway} onChange={(e) => setGateway(e.target.value)} required /></div>
              <div className="field">
                <label htmlFor="n-bridge">Bridge</label>
                <select id="n-bridge" value={bridge} onChange={(e) => setBridge(e.target.value)}>
                  {(options?.bridges || []).map((b) => <option key={b} value={b}>{b}</option>)}
                </select>
              </div>
              <div className="field">
                <label htmlFor="n-stor">App storage</label>
                <select id="n-stor" value={storage} onChange={(e) => setStorage(e.target.value)}>
                  {(options?.storages || []).filter((s) => s.apps).map((s) => (
                    <option key={s.name} value={s.name}>{s.name} ({fmtBytes(s.free)} free)</option>
                  ))}
                </select>
              </div>
              <div className="field">
                <label htmlFor="n-bak">Backup storage</label>
                <select id="n-bak" value={backupStorage} onChange={(e) => setBackupStorage(e.target.value)}>
                  {(options?.storages || []).filter((s) => s.backups).map((s) => (
                    <option key={s.name} value={s.name}>{s.name}</option>
                  ))}
                </select>
              </div>
              <div className="field"><label htmlFor="n-root">Rootfs (GiB)</label><input id="n-root" type="number" min={1} value={rootfsGb} onChange={(e) => setRootfsGb(e.target.value)} /></div>
              <div className="field"><label htmlFor="n-mem">Memory (MiB)</label><input id="n-mem" type="number" min={64} step={32} value={memoryMb} onChange={(e) => setMemoryMb(e.target.value)} /></div>
              <div className="field"><label htmlFor="n-cores">CPU cores</label><input id="n-cores" type="number" min={1} value={cores} onChange={(e) => setCores(e.target.value)} /></div>
            </div>

            <div className="field-grid">
              <div className="field">
                <label htmlFor="n-htype">Health check</label>
                <select id="n-htype" value={healthType} onChange={(e) => setHealthType(e.target.value)}>
                  <option value="http">HTTP</option>
                  <option value="tcp">TCP</option>
                  <option value="running">Running only</option>
                </select>
              </div>
              {healthType !== 'running' && (
                <div className="field">
                  <label htmlFor="n-hport">Health port</label>
                  <input id="n-hport" type="number" value={healthPort} onChange={(e) => setHealthPort(e.target.value)} />
                </div>
              )}
              {healthType === 'http' && (
                <div className="field">
                  <label htmlFor="n-hpath">Health path</label>
                  <input id="n-hpath" type="text" value={healthPath} onChange={(e) => setHealthPath(e.target.value)} />
                </div>
              )}
            </div>

            <div className="confirm-bar">
              <button type="button" className="btn" onClick={() => setStep(2)}>Back</button>
              <button type="button" className="btn primary" onClick={() => setStep(4)}>Review</button>
            </div>
          </div>
        )}

        {step === 4 && meta && (
          <div className="field-stack">
            <dl className="facts" style={{ boxShadow: 'none', border: '1px solid var(--rule)' }}>
              <div><dt>Name / VMID</dt><dd className="mono">{name} ({vmid})</dd></div>
              <div><dt>Image</dt><dd className="mono small">{meta.image}:{meta.tag}</dd></div>
              <div><dt>Network</dt><dd className="mono small">{ip} via {gateway} ({bridge})</dd></div>
              <div><dt>Compute</dt><dd className="mono small">{memoryMb} MiB · {cores} core(s) · {rootfsGb} GiB root</dd></div>
              <div><dt>Storages</dt><dd className="mono small">app: {storage} · backup: {backupStorage}</dd></div>
              <div><dt>Mounts</dt><dd className="mono small">{mounts.length ? mounts.map((m) => `${m.path} (${m.gb}G)`).join(', ') : stateless ? 'stateless' : DASH}</dd></div>
            </dl>
            <div className="confirm-bar">
              <button type="button" className="btn" onClick={() => setStep(3)}>Back</button>
              <button type="button" className="btn primary" disabled={creating} onClick={submitCreate}>
                {creating ? 'Creating…' : 'Create container'}
              </button>
            </div>
          </div>
        )}
      </div>
      </div>
    </div>
  );
}
