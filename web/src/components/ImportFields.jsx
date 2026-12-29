import React, { useEffect, useState } from 'react';
import { api } from '../lib/api.js';
import { addressOf, changeHealth, healthParts, imageChoices, isSearchable, MANAGE_ONLY, summarize, versionChoices } from '../lib/import-form.js';
import { Picker } from './Picker.jsx';
import { Banner } from './Ui.jsx';

const DEBOUNCE_MS = 350;

export function ImageSearch({ id, label, onPick }) {
  const [text, setText] = useState('');
  const [found, setFound] = useState(null);
  const [attempt, setAttempt] = useState(0);
  const query = text.trim();

  useEffect(() => {
    if (!isSearchable(query)) return undefined;
    const stop = new AbortController();
    const timer = setTimeout(async () => {
      let result;
      try {
        const { images } = await api.get(`/api/images?q=${encodeURIComponent(query)}`, { signal: stop.signal });
        result = { text: query, images };
      } catch (err) {
        result = { text: query, error: err.message };
      }
      if (!stop.signal.aborted) setFound(result);
    }, DEBOUNCE_MS);
    return () => { clearTimeout(timer); stop.abort(); };
  }, [query, attempt]);

  const { items, note, error } = imageChoices(text, found);
  const again = () => { setFound(null); setAttempt((n) => n + 1); };

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <Picker
        id={id}
        text={text}
        items={items}
        note={note}
        placeholder="Search by name"
        describedBy={`${id}-help`}
        onText={setText}
        onPick={(item) => onPick(item.value)}
      />
      {error ? (
        <span id={`${id}-help`} className="help" role="alert">
          {error} Type the full name, such as ghcr.io/org/app, or <button type="button" className="link-btn" onClick={again}>try again</button>.
        </span>
      ) : (
        <span id={`${id}-help`} className="help">Searches Docker Hub. For other registries, type the full name, such as ghcr.io/org/app.</span>
      )}
    </div>
  );
}

export function VersionField({ id, tag, tags, suggested, fromArchive, found, search, waiting, onPick, onFind, onManageOnly }) {
  const searching = search?.status === 'running';
  const [filter, setFilter] = useState(null);
  const { items, hidden } = versionChoices(tags, filter ?? '');
  const note = hidden ? `${hidden} more. Type to narrow the list.` : items.length ? '' : 'No published versions to show. Type the version.';

  return (
    <div className="field">
      <div className="row">
        <label htmlFor={id}>Installed version</label>
        {found ? <span className={`tag ${found === 'same' ? 'good' : 'info'}`}>{found === 'same' ? 'Found by its files' : 'Closest match'}</span> : suggested && <span className="tag info">Suggested</span>}
        {searching && <span className="status info pulse small">Searching</span>}
        {!tag && !waiting && !searching && <span className="tag warn">Please choose</span>}
      </div>
      <Picker
        id={id}
        text={filter ?? tag ?? ''}
        items={items}
        note={note}
        placeholder={tag || (searching ? 'Finding out…' : tags.length ? 'Choose or type to filter' : 'Version')}
        describedBy={`${id}-help`}
        onOpen={() => setFilter('')}
        onClose={() => setFilter(null)}
        onText={setFilter}
        onPick={(item) => onPick(item.key)}
      />
      {searching && <span className="help" role="status">Comparing its files with the published versions. It can take a minute or two, or choose one yourself.</span>}
      {search?.status === 'none' && <span className="help" role="alert">None of the versions that were compared has these files.</span>}
      {search?.status === 'failed' && (
        <span className="help" role="alert">
          The version could not be found: {search.message} <button type="button" className="link-btn" onClick={onFind}>Try again</button>
        </span>
      )}
      {suggested && !found && <span id={`${id}-help`} className="help">
        {fromArchive ? 'Matched to a cached OCI archive and verified against the published image.' :
          'Read from the container’s variables. Change it if you know that it runs another one.'}
      </span>}
      {!suggested && !found && !waiting && !searching && (
        <span id={`${id}-help`} className="help">
          A wrong version can break a later update.{' '}
          <button type="button" className="link-btn" onClick={onManageOnly}>Not sure? Import as manage only</button>
        </span>
      )}
    </div>
  );
}

// Whether the container's files are those of the chosen version.
export function Comparison({ id, tag, found, closest, sure, onSure, onAgain, onFind }) {
  if (!found) return null;
  const { status, files, changed, extra, names, message } = found;
  const count = (n) => n.toLocaleString('en');
  const title = [
    changed > 0 && `${count(changed)} of ${count(files)} files are not those of version ${tag}`,
    extra > 0 && `${changed ? 'the' : 'The'} container has ${count(extra)} that version ${tag} does not have`,
  ].filter(Boolean).join(', and ');
  if (status === 'waiting') return <p className="status info pulse">Comparing the container&rsquo;s files with version {tag}. This can take a minute.</p>;
  if (status === 'same') return <p className="status good">The files are those of version {tag} ({count(files)} compared).</p>;
  if (status === 'nothing') return <p className="small muted">This version has no program files to compare, so check that it is the right one.</p>;
  const confirm = (
    <label className="ack-check" htmlFor={`${id}-sure`}>
      <input id={`${id}-sure`} type="checkbox" checked={sure} onChange={(e) => onSure(e.target.checked)} />
      <span>{closest ? `Import it as ${tag}` : `I know that it runs ${tag}`}</span>
    </label>
  );
  if (status === 'failed') {
    return (
      <div className="field-stack">
      <Banner tone="warn" title="The files could not be compared" action={<button type="button" className="btn sm" onClick={onAgain}>Try again</button>}>
        {message}
      </Banner>
      {confirm}
      </div>
    );
  }
  return (
    <div className="field-stack">
      {closest ? (
        <Banner tone="info" title={title}>
          It is the closest version that was found. The app itself may have changed these files.
        </Banner>
      ) : (
        <Banner tone="warn" title={title} action={<button type="button" className="btn sm" onClick={onFind}>Find its version</button>}>
          It probably runs another version.
        </Banner>
      )}
      <details>
        <summary>Show the files</summary>
        <ul className="small mono break-all">
          {names.map((name) => <li key={name}>{name}</li>)}
          {changed + extra > names.length && <li>and {count(changed + extra - names.length)} more</li>}
        </ul>
      </details>
      {confirm}
    </div>
  );
}

function StorageField({ id, label, value, names, onChange }) {
  const all = value && !names.includes(value) ? [value, ...names] : names;
  return (
    <div className="field">
      <div className="row">
        <label htmlFor={id}>{label}</label>
        {!value && <span className="tag warn">Please choose</span>}
      </div>
      <select id={id} value={value || ''} onChange={(e) => onChange(e.target.value)} required>
        {!value && <option value="" disabled>Choose a storage</option>}
        {all.map((name) => <option key={name} value={name}>{name}</option>)}
      </select>
    </div>
  );
}

function HealthFields({ id, health, ip, onChange }) {
  const address = addressOf(ip);
  const { host, port, path } = healthParts(health);
  const canAsk = Boolean(host || address);
  const change = (part) => onChange(changeHealth(health, part, address));
  return (
    <div className="field-grid">
      <div className="field">
        <label htmlFor={`${id}-type`}>Health check</label>
        <select id={`${id}-type`} value={health.type} onChange={(e) => change({ type: e.target.value })}>
          {canAsk && <option value="http">HTTP</option>}
          {canAsk && <option value="tcp">TCP</option>}
          <option value="running">Running only</option>
        </select>
      </div>
      {health.type !== 'running' && (
        <div className="field">
          <label htmlFor={`${id}-port`}>Health port</label>
          <input id={`${id}-port`} type="number" min={1} max={65535} value={port} onChange={(e) => change({ port: e.target.value })} required />
        </div>
      )}
      {health.type === 'http' && (
        <div className="field">
          <label htmlFor={`${id}-path`}>Health path</label>
          <input id={`${id}-path`} type="text" value={path} onChange={(e) => change({ path: e.target.value })} />
        </div>
      )}
    </div>
  );
}

export function MoreOptions({ id, state, storages, ip, dispatch }) {
  const { moreOpen, backup, stage, health, choice, running } = state;
  const names = (kind) => storages.filter((s) => s[kind]).map((s) => s.name);
  return (
    <div className="more-options">
      <button type="button" className="more-toggle" aria-expanded={moreOpen} aria-controls={`${id}-more`} onClick={() => dispatch({ type: 'more' })}>
        More options
      </button>
      {!moreOpen && <p className="small muted break-all">{summarize(state)}</p>}
      <div id={`${id}-more`} className="field-stack" hidden={!moreOpen}>
        <div className="field-grid">
          <StorageField id={`${id}-backup`} label="Backup storage" value={backup} names={names('backups')} onChange={(value) => dispatch({ type: 'backup', value })} />
          {choice !== MANAGE_ONLY && (
            <StorageField id={`${id}-stage`} label="Stage storage" value={stage} names={names('apps')} onChange={(value) => dispatch({ type: 'stage', value })} />
          )}
        </div>
        <HealthFields id={`${id}-health`} health={health} ip={ip} onChange={(value) => dispatch({ type: 'health', value })} />
      </div>
      {running === false && health.type === 'running' && (
        <p className="small muted">The container is off, so the health check only looks at whether it is running.</p>
      )}
    </div>
  );
}
