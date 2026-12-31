import React, { useCallback, useEffect, useReducer, useRef } from 'react';
import { api } from '../lib/api.js';
import {
  buildPayload, comparisonOf, differencesOf, digestToCompare, EMPTY, hasAnswerFor, imageToSearch, importLabel, isFound, isSuggested, isFindingOut, MANAGE_ONLY, reduce, SEARCH, whatIsMissing,
} from '../lib/import-form.js';
import { Comparison, ImageSearch, MoreOptions, VersionField } from './ImportFields.jsx';
import { Banner } from './Ui.jsx';

// Asks the console what a container is. Only the last question is kept alive.
function useCandidate(server, vmid) {
  const [state, dispatch] = useReducer(reduce, EMPTY);
  const lastRef = useRef({ id: 0, stop: null });
  const base = `/api/servers/${encodeURIComponent(server)}/candidates/${vmid}`;

  const stop = useCallback(() => lastRef.current.stop?.abort(), []);

  const ask = useCallback(async (image = null, tag = null) => {
    stop();
    const id = lastRef.current.id + 1;
    const control = new AbortController();
    lastRef.current = { id, stop: control };
    dispatch({ type: 'ask', id, image, tag });
    const query = new URLSearchParams({ ...(image && { image }), ...(image && tag && { tag }) }).toString();
    try {
      const answer = await api.get(`${base}${query && `?${query}`}`, { signal: control.signal });
      dispatch({ type: 'answer', id, answer });
    } catch (err) {
      dispatch({ type: 'fail', id, message: err.message });
    }
  }, [base, stop]);

  useEffect(() => { ask(); return stop; }, [ask, stop]);

  const { image, found } = state;
  const toSearch = imageToSearch(state);
  const searchRef = useRef({ id: 0, stop: null });
  const find = useCallback(async () => {
    searchRef.current.stop?.abort();
    const id = searchRef.current.id + 1;
    const control = new AbortController();
    searchRef.current = { id, stop: control };
    dispatch({ type: 'find', id });
    try {
      const answer = await api.get(`${base}/version?${new URLSearchParams({ image: toSearch })}`, { signal: control.signal });
      if (control.signal.aborted) return;
      dispatch({ type: 'found', id, answer });
      if (answer.tag) ask(toSearch, answer.tag);
    } catch (err) {
      dispatch({ type: 'not-found', id, message: err.message });
    }
  }, [base, toSearch, ask]);
  useEffect(() => {
    if (!toSearch) return undefined;
    find();
    return () => searchRef.current.stop?.abort();
  }, [toSearch, find]);

  const digest = state.answer?.suggestion_source === 'archive' && state.files?.status === 'done' ? null : digestToCompare(state);
  const comparingRef = useRef({ id: 0, stop: null });
  const compare = useCallback(async () => {
    comparingRef.current.stop?.abort();
    const id = comparingRef.current.id + 1;
    const control = new AbortController();
    comparingRef.current = { id, stop: control };
    dispatch({ type: 'compare', id, digest });
    if (found?.digest === digest) {
      dispatch({ type: 'compared', id, answer: found.answer });
      return;
    }
    try {
      const answer = await api.get(`${base}/compare?${new URLSearchParams({ image, digest })}`, { signal: control.signal });
      dispatch({ type: 'compared', id, answer });
    } catch (err) {
      dispatch({ type: 'not-compared', id, message: err.message });
    }
  }, [base, image, digest, found]);
  useEffect(() => {
    if (!digest) return undefined;
    compare();
    return () => comparingRef.current.stop?.abort();
  }, [digest, compare]);

  const choose = useCallback((type) => { stop(); dispatch({ type }); }, [stop]);
  return { state, dispatch, ask, choose, compare, find };
}

export function ImportForm({ server, candidate, storages, saving, error, onCancel, onImport }) {
  const { state, dispatch, ask, choose, compare, find } = useCandidate(server, candidate.vmid);
  const formRef = useRef(null);
  const selectRef = useRef(null);
  const id = `import-${server}-${candidate.vmid}`;
  const { choice, image, tag, answer } = state;
  const findingOut = isFindingOut(state);
  const missing = whatIsMissing(state);
  const problem = choice === MANAGE_ONLY || choice === SEARCH ? '' : state.error || answer?.problem;

  useEffect(() => { formRef.current?.focus(); }, []);
  useEffect(() => {
    if (document.activeElement === document.body) (selectRef.current || formRef.current)?.focus();
  }, [choice, findingOut]);

  const chooseImage = (value) => {
    if (value === SEARCH || value === MANAGE_ONLY) choose(value);
    else if (hasAnswerFor(state, value)) dispatch({ type: 'back' });
    else ask(value, value === image ? tag : null);
  };
  const pickImage = (picked) => ask(picked.image, picked.tag);

  const submit = (e) => {
    e.preventDefault();
    const payload = buildPayload(state);
    if (payload && !saving) onImport(payload);
  };

  return (
    <form ref={formRef} className="mt-16 import-form" tabIndex={-1} aria-label={`Import ${candidate.name}`} onSubmit={submit}>
      <fieldset className="field-stack plain" disabled={saving}>
      {findingOut && (
        <div>
          <p className="status info pulse" role="status">Finding out what this container is…</p>
          <p className="small muted mt-8">This can take a minute or two.</p>
        </div>
      )}

      {!findingOut && problem && (
        <Banner
          tone="warn"
          title={state.error ? 'The console could not check this' : 'The registry check did not work'}
          action={<button type="button" className="btn sm" onClick={() => ask(state.asked.image, state.asked.tag)}>Try again</button>}
        >
          {problem}
        </Banner>
      )}

      {!findingOut && !choice && (
        <>
          {!problem && <Banner tone="info" title="The installed image could not be confirmed">Enter its image, search for it, or import it without one.</Banner>}
          <div className="field-grid import-ways">
            <ImageSearch id={`${id}-search`} label="Find its image" onPick={pickImage} />
            <div className="field">
              <strong className="field-title">Not in a registry?</strong>
              <div><button type="button" className="btn" onClick={() => choose(MANAGE_ONLY)}>Use manage only</button></div>
              <span className="help">Start, stop, terminal and usage, without updates.</span>
            </div>
          </div>
        </>
      )}

      {!findingOut && choice && (
        <>
          {choice === 'image' && !state.asked.image && !state.tag && (
            <Banner tone="info" title="The installed image could not be confirmed">
              Check the suggested image or choose another one.
            </Banner>
          )}
          <div className="field-grid">
            <div className="field">
              <label htmlFor={`${id}-image`}>Image</label>
              <select
                id={`${id}-image`}
                ref={selectRef}
                value={choice === SEARCH || choice === MANAGE_ONLY ? choice : image}
                onChange={(e) => chooseImage(e.target.value)}
              >
                {state.images.map((name) => <option key={name} value={name}>{name}</option>)}
                <option value={SEARCH}>Another image…</option>
                <option value={MANAGE_ONLY}>Not in a registry (manage only)</option>
              </select>
            </div>
            {choice === SEARCH && <ImageSearch id={`${id}-search`} label="Search for an image" onPick={pickImage} />}
            {choice === 'image' && (
              <VersionField
                id={`${id}-version`}
                tag={tag}
                tags={state.tags}
                suggested={isSuggested(state)}
                fromArchive={answer?.suggestion_source === 'archive'}
                found={isFound(state) ? comparisonOf(state)?.status : null}
                search={state.search}
                onFind={find}
                waiting={Boolean(state.request)}
                onPick={(picked) => ask(image, picked)}
                onManageOnly={() => choose(MANAGE_ONLY)}
              />
            )}
          </div>

          {choice === MANAGE_ONLY && (
            <Banner tone="info" title="Manage only">
              You can start and stop it, open its terminal, and see its usage, disks and last backup. Updates, version checks, backup rollbacks and variables are off. To turn them on later, stop managing it and import it again with its image.
            </Banner>
          )}

          {differencesOf(state).length > 0 && (
            <Banner tone="warn" title="The container does not fully match this version">
              {differencesOf(state).join(' ')} You can still import it.
            </Banner>
          )}

          <Comparison
            id={id}
            tag={tag}
            found={comparisonOf(state)}
            closest={isFound(state)}
            sure={state.sure}
            onFind={() => dispatch({ type: 'another' })}
            onSure={(value) => dispatch({ type: 'sure', value })}
            onAgain={compare}
          />

          {choice !== SEARCH && <MoreOptions id={id} state={state} storages={storages} ip={candidate.ip} dispatch={dispatch} />}
        </>
      )}

      {error && <Banner tone="bad">{error}</Banner>}

      <div className="row import-foot">
        <span className={`small muted ${state.request && !findingOut ? 'status info pulse' : ''}`} role="status">
          {!findingOut && choice ? missing : ''}
        </span>
        <button type="button" className="btn" disabled={saving} onClick={onCancel}>Cancel</button>
        {!findingOut && choice && (
          <button type="submit" className="btn primary" disabled={saving || Boolean(missing)}>{saving ? 'Importing…' : importLabel(state)}</button>
        )}
      </div>
      </fieldset>
    </form>
  );
}
