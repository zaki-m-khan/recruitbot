/**
 * Deterministic title/location classifier.
 *
 * Runs on every posting from every source, so it must be cheap: all patterns
 * are compiled once at construction and matched against a single lowercased
 * title string.
 *
 * The design bias throughout is FAIL OPEN. In "wide" mode a missed posting is
 * a lost job application; a spurious alert costs three seconds of triage.
 * Wherever a rule is ambiguous, the posting is kept.
 */

import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import { LevelClassifier } from './level.js';

const compile = (patterns) => (patterns ?? []).map((p) => new RegExp(p, 'i'));
const firstMatch = (regexes, text) => regexes.find((re) => re.test(text)) ?? null;

export class Filter {
  constructor(config) {
    this.mode = config.mode ?? 'wide';

    this.families = Object.entries(config.families ?? {}).map(([key, def]) => ({
      key,
      label: def.label ?? key,
      regexes: compile(def.patterns),
    }));

    this.newGradSignals = compile(config.new_grad_signals);
    this.seniorityExclude = compile(config.seniority_exclude);
    this.hardExclude = compile(config.hard_exclude);

    // Career level is a separate axis from role family — see level.js. The
    // new-grad signals above are handed over as WEAK markers: they lose to an
    // explicit senior word, which is what makes "Associate Director" resolve to
    // senior instead of entry-level.
    this.level = new LevelClassifier(config.career_level, this.newGradSignals);

    const loc = config.locations ?? {};
    this.locationMode = loc.mode ?? 'none';
    this.nonUsMarkers = compile(loc.non_us_markers);
    this.usMarkers = compile(loc.us_markers);

    // Country codes are matched CASE-SENSITIVELY against the raw location, not
    // the lowercased one. "Riyadh · SA" is Saudi Arabia; the lowercased "sa" is
    // a substring of far too many ordinary words to risk a case-blind match.
    // See the collision warning in filters.yml before adding any code here.
    const codes = (loc.non_us_country_codes ?? []).filter(Boolean);
    this.nonUsCountryCode = codes.length ? new RegExp(`\\b(?:${codes.join('|')})\\b`) : null;
  }

  static fromFile(path = 'config/filters.yml') {
    return new Filter(parse(readFileSync(path, 'utf8')));
  }

  /**
   * @param {import('./normalize.js').Posting} posting
   * @param {{lane?: string}} [ctx]
   * @returns {{
   *   match: boolean, families: string[], labels: string[], newGrad: boolean,
   *   score: number, reason: string
   * }}
   */
  evaluate(posting, { lane = 'fast' } = {}) {
    const title = (posting.title ?? '').toLowerCase();
    const rawLocation = posting.location ?? '';
    const location = rawLocation.toLowerCase();

    if (!title) return reject('empty title');

    // 1. Hard exclusions — never relevant regardless of family.
    const hard = firstMatch(this.hardExclude, title);
    if (hard) return reject(`hard-excluded (${hard.source})`);

    // 2. Role family match. No family, no alert.
    const hits = this.families.filter((f) => f.regexes.some((re) => re.test(title)));
    if (hits.length === 0) return reject('no role family matched');

    // 3. Seniority. Applied only to explicit rank words — see the note in
    //    filters.yml about why "manager" must never appear in that list.
    // An explicit entry-level label outranks a rank word, which in that case
    // almost always belongs to the org rather than the role.
    const senior = firstMatch(this.seniorityExclude, title);
    if (senior && !this.level.hasStrongNewGrad(posting.title ?? '')) {
      return reject(`seniority (${senior.source})`);
    }

    // 4. Location. Fails open: unknown or remote-only locations are kept.
    //
    // A posting is only dropped when it carries a positive non-US signal AND no
    // positive US signal, so multi-site listings ("London | New York") survive.
    if (this.locationMode === 'exclude_non_us' && location) {
      const nonUs =
        firstMatch(this.nonUsMarkers, location) ?? this.nonUsCountryCode?.test(rawLocation);
      const us = firstMatch(this.usMarkers, location);
      if (nonUs && !us) return reject(`non-US location (${posting.location})`);
    }

    const newGrad = this.newGradSignals.some((re) => re.test(title));

    // 5. Mode gate. "wide" never requires a new-grad signal; that is the whole
    //    point of the setting. Aggregator hits are held to a higher bar in
    //    "balanced" because that lane is already stale and much noisier.
    if (this.mode === 'tight' && !newGrad) return reject('tight mode: no new-grad signal');
    if (this.mode === 'balanced' && lane === 'slow' && !newGrad) {
      return reject('balanced mode: aggregator hit without new-grad signal');
    }

    // Career level decides delivery, never whether the posting is kept. A
    // senior or unknown role still reaches the dashboard; it just never pushes.
    const level = this.level.classify({
      title: posting.title ?? '',
      description: posting.description ?? '',
    });

    return {
      match: true,
      families: hits.map((h) => h.key),
      labels: hits.map((h) => h.label),
      newGrad,
      level: level.level,
      levelReason: level.reason,
      years: level.years,
      pushable: this.level.shouldPush(level.level),
      score: this.#score({ posting, hits, newGrad, lane }),
      reason: 'matched',
    };
  }

  /** 0-100 relevance, used to order digests — never to drop anything. */
  #score({ posting, hits, newGrad, lane }) {
    let s = 40;
    if (newGrad) s += 30;
    if (hits.length > 1) s += 8;
    if (lane === 'fast') s += 10;

    // Freshness: a posting we caught minutes after it went live is worth more
    // attention than one surfaced late by an aggregator.
    if (posting.postedAt) {
      const ageMin = (Date.now() - posting.postedAt) / 60_000;
      if (ageMin <= 15) s += 12;
      else if (ageMin <= 120) s += 6;
      else if (ageMin > 60 * 24 * 7) s -= 15;
    }

    return Math.max(0, Math.min(100, s));
  }
}

function reject(reason) {
  return {
    match: false, families: [], labels: [], newGrad: false,
    level: 'unknown', levelReason: reason, years: null, pushable: false,
    score: 0, reason,
  };
}
