import { Problem } from './errors.js';

// Runs at most `most` jobs; the rest wait for their turn.
export function limit(most) {
  let running = 0;
  const waiting = [];
  return async (job) => {
    if (running < most) running++;
    else await new Promise((turn) => waiting.push(turn));
    try {
      return await job();
    } finally {
      // The place goes straight to the next one, so nobody can slip in between.
      if (waiting.length) waiting.shift()();
      else running--;
    }
  };
}

// An answer, or a refusal when the one who has to give it takes too long.
export async function within(answer, patience, who) {
  let timer;
  const late = new Promise((_, no) => { timer = setTimeout(no, patience, new Problem(503, `${who} is taking too long to answer.`)); });
  try {
    return await Promise.race([answer, late]);
  } finally {
    clearTimeout(timer);
  }
}

// Slow is not down: what a source said this recently still holds while its next answer is awaited.
const HOLDS = 60000;
export const holds = (at, now) => typeof at === 'number' && now - at < HOLDS;
