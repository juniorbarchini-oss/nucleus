// Says in plain words why a registry did not give what was asked. The host program answers with
// the last line of skopeo, which is long and may carry an address with a key.
import { Problem } from './errors.js';

const REASONS = [
  [/toomanyrequests|too many requests|rate limit|\b429\b/i, () => 'The registry is busy: it has too many requests now. Nothing was changed. Try again in a few minutes.'],
  [/denied|unauthorized|authentication required|\b40[13]\b/i, (image) => `The registry does not give ${image}. It is private, or it was built on your own machine and is in no registry.`],
  [/manifest unknown|name unknown|not found|\b404\b/i, (image) => `The registry does not have ${image}.`],
  [/no such host|connection refused|no route|unreachable|timeout|timed out|did not finish|deadline|\bEOF\b/i, (image) => `The registry of ${image} did not answer. Try again later.`],
];

export function explain(error, image) {
  if (!(error instanceof Problem) || !/^skopeo /.test(error.message)) return error;
  const reason = REASONS.find(([words]) => words.test(error.message))?.[1] ?? ((name) => `The versions of ${name} could not be read.`);
  return new Problem(error.status, reason(image));
}
