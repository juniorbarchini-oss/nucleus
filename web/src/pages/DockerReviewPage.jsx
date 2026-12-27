import React, { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { api, makeOpId } from '../lib/api.js';
import { START, helperNames, loadInitial, mayStart, requestOf, reviewReducer, whyOutside } from '../lib/docker-review.js';
import { fmtBytes, orDash, shortDigest } from '../lib/format.js';
import { Icon } from '../components/Icons.jsx';
import { Banner, Spinner, Working } from '../components/Ui.jsx';

function Paths({ title, items }) {
  if (!items.length) return null;
  return (
    <>
      <div className="panel-title review-section-title">{title}</div>
      <ul className="review-paths tall" tabIndex={0} aria-label={title}>
        {items.map(([path, note], i) => <li key={`${i} ${path}`}><span className="mono break-all">{path}</span>{note && <span className="muted review-meta">{note}</span>}</li>)}
      </ul>
    </>
  );
}

// Before an update or, with `save`, before going back to an earlier version.
export function DockerReviewPage({ host, name, save, tag: preferredTag, isSelf = false, version, user, navigate, onNotify, onStartSelfRestart }) {
  const isAdmin = user?.role === 'admin';
  const back = Boolean(save);
  const path = `/api/docker/${host}/${name}`;
  const page = `/docker/${host}/${name}`;
  const [state, dispatch] = useReducer(reviewReducer, START);
  const [tags, setTags] = useState([]);
  const [starting, setStarting] = useState(false);
  const [waitStart, setWaitStart] = useState(() => Date.now());
  const turn = useRef(0);
  const loads = useRef(0); // the list of versions of an app that was left is not shown for the next one
  const { review, target, error: trouble } = state;

  const ask = useCallback(async (wanted) => {
    const mine = ++turn.current;
    setWaitStart(Date.now());
    dispatch({ type: 'ask', turn: mine, target: wanted });
    try {
      dispatch({ type: 'answer', turn: mine, review: await api.get(`${path}/review?${new URLSearchParams(back ? { save: wanted } : { tag: wanted })}`) });
    } catch (err) {
      dispatch({ type: 'fail', turn: mine, error: err.message });
    }
  }, [path, back]);

  const load = useCallback(() => {
    if (back) return ask(save);
    setWaitStart(Date.now());
    setTags([]);
    const mine = ++loads.current;
    return loadInitial({
      getApp: () => api.get(path),
      getTags: () => api.get(`${path}/tags`),
      onTags: (list) => { if (mine === loads.current) setTags(list); },
      ask,
      dispatch,
      takeTurn: () => ++turn.current,
      isCurrent: (mine) => mine === turn.current,
      preferredTag,
    });
  }, [back, save, path, ask, preferredTag]);

  useEffect(() => {
    if (!isAdmin) return undefined;
    load();
    return () => { turn.current += 1; loads.current += 1; };
  }, [isAdmin, load]);

  const start = async () => {
    setStarting(true);
    const id = makeOpId();
    try {
      await api.post(`${path}/${back ? 'rollback' : 'update'}`, requestOf(state, { id, back, name }));
      if (!back && isSelf) {
        onStartSelfRestart?.({ opId: id, host, name, fromVersion: version?.current ?? null });
      }
      navigate(`/operations/${id}`);
    } catch (err) {
      onNotify?.(err.message, 'bad');
      setStarting(false);
    }
  };

  const crumb = (
    <div className="crumb">
      <a href="/" onClick={(e) => { e.preventDefault(); navigate('/'); }}>Servers</a> /{' '}
      <a href={`/servers/docker/${encodeURIComponent(host)}`} onClick={(e) => { e.preventDefault(); navigate(`/servers/docker/${encodeURIComponent(host)}`); }}>{host}</a> /{' '}
      <a href={page} onClick={(e) => { e.preventDefault(); navigate(page); }} className="mono">{name}</a> / {back ? 'Go back' : 'Update'}
    </div>
  );
  if (!isAdmin) return <div>{crumb}<Banner tone="info" title="Admin required">Only administrators can update an app.</Banner></div>;

  const failedStart = Boolean(trouble && !target && !back);
  const others = review?.services.filter((s) => s.container !== name).map((s) => s.container) || [];
  const helpers = helperNames(review);
  return (
    <div>
      {crumb}
      <div className="page-head">
        <div>
          <span className="eyebrow">Docker · {host}</span>
          <h1>{back ? `Go back to an earlier version of ${name}` : `Update ${name}`}</h1>
          <p className="lede">{back ? 'The app returns to that version, with the data it had then.' : 'If the new version does not start, the console tries to go back to the one you have now.'}</p>
        </div>
      </div>

      {trouble && (
        <Banner tone="bad" title="Could not review it" action={<button type="button" className="btn sm" onClick={() => (target ? ask(target) : load())}>Retry</button>}>{trouble}</Banner>
      )}

      {!failedStart && (
        <div className="panel review-narrow">
          {!back && !target && !trouble && (
            <Working text="Finding the versions…" note={`Asking ${host} for available versions.`} startedAt={waitStart} />
          )}

          {!back && target && (
            <div className="field" style={{ maxWidth: 340 }}>
              <label htmlFor="docker-tag">Version</label>
              <select id="docker-tag" value={target} disabled={starting || (!review && !trouble)} onChange={(e) => ask(e.target.value)}>
                {(tags.includes(target) ? tags : [target, ...tags]).map((t) => <option key={t} value={t}>{t}</option>)}
              </select>
            </div>
          )}

          {!review && !trouble && (target || back) && (
            <Working
              className={back ? '' : 'mt-16'}
              startedAt={waitStart}
              text={back ? `Checking the backup on ${host}…` : `Checking ${target} on ${host}…`}
              note={back ? 'This can take a few minutes if it is large.' : 'It can take up to half a minute.'}
            />
          )}

          {review && (
            <div className={`field-stack review-stack${back ? '' : ' mt-16'}`}>
              {review.from.tag === review.to.tag ? (
                <p className="review-build"><strong>{back ? `An earlier build of ${review.to.tag}` : `New build of ${review.to.tag}`}</strong></p>
              ) : (
                <div className="version-jump">
                  <div className="ver-box"><span className="ver-lbl">Now</span><span className="ver-num">{orDash(review.from.tag)}</span></div>
                  <span className="ver-arrow" aria-hidden="true">→</span>
                  <div className="ver-box new"><span className="ver-lbl">{back ? 'Back to' : 'New'}</span><span className="ver-num">{orDash(review.to.tag)}</span></div>
                </div>
              )}

              {review.problems.length > 0 ? (
                <div className="blocker-box" role="alert">
                  <h3><Icon.Warn /> {back ? 'It cannot go back from here' : 'It cannot be updated from here'}</h3>
                  <ul>{review.problems.map((p) => <li key={p.message}>{p.message}</li>)}</ul>
                </div>
              ) : (
                <>
                  <p className="status good">{back ? 'Ready to go back' : 'Ready to update'}</p>
                  {others.length > 0 && <p className="small">Together with <strong>{others.join(', ')}</strong>.</p>}
                  {helpers.length > 0 && (
                    <p className="small">
                      <strong>{helpers.join(', ')}</strong> {helpers.length === 1 ? 'stops, is saved' : 'stop, are saved'} with the app and {helpers.length === 1 ? 'starts' : 'start'} again, without changing version.
                    </p>
                  )}
                  {back && helpers.length > 0 && (
                    <Banner tone="warn" title="Database changes will be lost">
                      Anything the app saved in its database since this backup will be lost.
                    </Banner>
                  )}
                  <details className="review-details">
                    <summary>Details</summary>
                    {review.to.digest && <p>Image: <span className="mono">{shortDigest(review.to.digest)}</span></p>}
                    <Paths title={back ? 'Saved now, and replaced by the data of that version' : 'Saved first'} items={review.saved.map((f) => [f.source, fmtBytes(f.bytes)])} />
                    <Paths title="Left as they are, without a backup" items={review.outside.map((f) => [f.source, whyOutside(f.reason)])} />
                    <Paths title="Made inside the container, which starts clean" items={review.changed.map((f) => [f])} />
                  </details>
                  {back && (
                    <div className="field" style={{ maxWidth: 340 }}>
                      <label htmlFor="docker-confirm">Type <span className="mono">{name}</span> to go back</label>
                      <input id="docker-confirm" type="text" autoComplete="off" spellCheck={false} value={state.typed} disabled={starting} onChange={(e) => dispatch({ type: 'type', text: e.target.value })} />
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          <div className="confirm-bar">
            <span />
            <div className="row">
              <button type="button" className="btn" disabled={starting} onClick={() => navigate(page)}>Cancel</button>
              <button type="button" className="btn primary" disabled={starting || !mayStart(state, { name, back })} onClick={start}>
                {starting ? <><Spinner size={14} /> Starting…</> : back ? 'Go back' : 'Update'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
