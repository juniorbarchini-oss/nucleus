// The review of a change to a Docker app: what was asked, and what the host answered to that
// very question.
export const START = { turn: 0, target: null, review: null, error: '', typed: '' };

export function reviewReducer(state, event) {
  switch (event.type) {
    case 'ask': // another version is another review, so nothing of the old one stays confirmed
      return { ...START, turn: event.turn, target: event.target };
    case 'answer':
      return event.turn === state.turn ? { ...state, review: event.review } : state;
    case 'fail':
      return event.turn === state.turn ? { ...state, error: event.error } : state;
    case 'type':
      return { ...state, typed: event.text };
    default:
      return state;
  }
}

export function mayStart(state, { name, back }) {
  const { review } = state;
  return Boolean(review) && !review.problems.length && (!back || state.typed === name);
}

// Exactly what the page showed: the host refuses if anything else changed meanwhile.
export function requestOf({ review }, { id, back, name }) {
  const accept = { outside: [...new Set(review.outside.map((f) => f.source))], changed: review.changed };
  return back
    ? { id, save: review.to.save, confirm: name, revision: review.revision, accept }
    : { id, tag: review.to.tag, digest: review.to.digest, revision: review.revision, accept };
}

export const NO_VERSIONS_MESSAGE = 'No versions were found for this app.';

// Load the app before the first review; drop answers from an earlier turn. When the last check already
// found a version, the review does not wait for the list of the others, nor fails with it.
export async function loadInitial({ getApp, getTags, onTags, ask, dispatch, takeTurn, isCurrent, preferredTag }) {
  const mine = takeTurn();
  dispatch({ type: 'ask', turn: mine, target: null });
  const listing = getTags().then((found) => found?.tags || []);
  listing.catch(() => {}); // it matters only if there is nothing else to offer
  try {
    const app = await getApp();
    if (!isCurrent(mine)) return undefined;
    const ready = preferredTag || app?.update?.tag;
    if (ready) {
      listing.then(onTags, () => {});
      return ask(ready);
    }
    const list = await listing;
    if (!isCurrent(mine)) return undefined;
    onTags(list);
    const chosen = list[0] || app?.tag;
    if (!chosen) {
      dispatch({ type: 'fail', turn: mine, error: NO_VERSIONS_MESSAGE });
      return undefined;
    }
    return ask(chosen);
  } catch (err) {
    if (isCurrent(mine)) dispatch({ type: 'fail', turn: mine, error: err.message });
    return undefined;
  }
}

const REASONS = {
  network: 'it is on another machine', mount: 'it is a disk of its own', system: 'it belongs to the system',
  shared: 'other containers use it too', large: 'it is larger than 5 GiB',
};
export const whyOutside = (reason) => REASONS[reason] || reason;

// Other containers of the project stopped, saved and started with the app (database, cache, etc.).
export const helperNames = (review) => (review?.helpers || []).map((h) => h.container).filter(Boolean);
