/** Adapter registry. Every adapter exports `ats` and `fetchPostings(target, http)`. */

import * as greenhouse from './greenhouse.js';
import * as lever from './lever.js';
import * as ashby from './ashby.js';
import * as workday from './workday.js';
import * as smartrecruiters from './smartrecruiters.js';
import * as amazon from './amazon.js';
import * as eightfold from './eightfold.js';
import * as simplify from './simplify.js';

export const ADAPTERS = {
  greenhouse,
  lever,
  ashby,
  workday,
  smartrecruiters,
  amazon,
  eightfold,
  simplify,
};

export function adapterFor(ats) {
  const a = ADAPTERS[ats];
  if (!a) throw new Error(`unknown ats: ${ats}`);
  return a;
}

/** Stable source id used as the primary key in the `sources` table. */
export function sourceId(target) {
  return target.ats === 'workday'
    ? `workday:${target.tenant}:${target.site}`
    : `${target.ats}:${target.tenant}`;
}
