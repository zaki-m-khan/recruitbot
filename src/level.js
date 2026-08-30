/**
 * Career-level classification: newgrad | senior | unknown.
 *
 * Deliberately a SEPARATE concern from role-family matching in filter.js.
 * Family breadth ("wide") decides which titles are interesting; this decides
 * which of them are actually applicable to someone leaving university with
 * internship experience. Conflating the two would mean narrowing the taxonomy
 * to fix a seniority problem, which would quietly drop the forward-deployed,
 * solutions and strategy families that exist precisely because they are easy
 * to overlook.
 *
 * Why the label rather than the years figure carries the decision, measured on
 * 1,065 live OpenAI/Palantir descriptions:
 *   - only 389 (36%) state a years figure at all, so absence proves nothing;
 *   - but every genuinely-applicable posting in the alert history WAS labelled
 *     ("New Grad", "College Grad 2027", "Early Career", "Engineer 1",
 *     "Campus", "Associate"). Employers label new-grad reqs because they run
 *     separate campus pipelines.
 *
 * So: the title label is the primary signal, and the description is consulted
 * only to break ties on postings the title leaves ambiguous.
 */

const compile = (patterns) => (patterns ?? []).map((p) => new RegExp(p, 'i'));
const firstMatch = (regexes, text) => regexes.find((re) => re.test(text)) ?? null;

export const LEVELS = ['newgrad', 'senior', 'unknown'];

export class LevelClassifier {
  /**
   * @param {object} cfg the `career_level` block from filters.yml
   * @param {RegExp[]} titleNewGrad compiled `new_grad_signals` (shared with Filter)
   */
  constructor(cfg = {}, titleNewGrad = []) {
    this.maxYears = cfg.max_years_experience ?? 3;
    this.pushLevels = new Set(cfg.push_levels ?? ['newgrad']);

    // Strong markers beat everything, including a senior word elsewhere in the
    // title: "New Grad Rotational Program, Senior Business Unit" is a new-grad
    // req whose "Senior" belongs to the org name, not the level.
    this.strongNewGrad = compile(cfg.strong_title_markers);
    // Weak markers lose to a senior word — "Associate Director" is a director.
    this.weakNewGrad = titleNewGrad;
    this.seniorTitle = compile(cfg.senior_title_markers);

    this.descNewGrad = compile(cfg.description_newgrad);
    this.descSenior = compile(cfg.description_senior);
  }

  /**
   * @param {{title?: string, description?: string}} input
   * @returns {{level: 'newgrad'|'senior'|'unknown', reason: string, years: number|null}}
   */
  classify({ title = '', description = '' } = {}) {
    const t = String(title);

    const strong = firstMatch(this.strongNewGrad, t);
    if (strong) return { level: 'newgrad', reason: `title:${strong.source}`, years: null };

    const senior = firstMatch(this.seniorTitle, t);
    if (senior) return { level: 'senior', reason: `title:${senior.source}`, years: null };

    const weak = firstMatch(this.weakNewGrad, t);
    if (weak) return { level: 'newgrad', reason: `title:${weak.source}`, years: null };

    // --- Description, only for titles that said nothing either way ----------
    const d = String(description ?? '');
    if (!d.trim()) return { level: 'unknown', reason: 'no signal in title', years: null };

    const descNg = firstMatch(this.descNewGrad, d);
    if (descNg) return { level: 'newgrad', reason: `description:${descNg.source}`, years: null };

    const years = minYearsRequired(d);
    if (years != null && years >= this.maxYears) {
      return { level: 'senior', reason: `description:${years}+ years`, years };
    }
    if (years != null) return { level: 'newgrad', reason: `description:${years} years`, years };

    const descSr = firstMatch(this.descSenior, d);
    if (descSr) return { level: 'senior', reason: `description:${descSr.source}`, years: null };

    return { level: 'unknown', reason: 'no signal', years: null };
  }

  /**
   * True when the title carries an unambiguous entry-level label.
   *
   * Used by filter.js to let such a title survive `seniority_exclude`: in
   * "New Grad Engineer, Senior Business Unit" the rank word belongs to the org,
   * not the role, and throwing the posting away over it is the exact failure
   * this whole gate exists to prevent.
   */
  hasStrongNewGrad(title) {
    return this.strongNewGrad.some((re) => re.test(String(title)));
  }

  /** Whether a level is allowed to send a Telegram message. */
  shouldPush(level) {
    return this.pushLevels.has(level);
  }
}

/**
 * Lowest number of years of experience the text demands, or null.
 *
 * Scoped to sentence-ish fragments that mention experience, because job
 * descriptions are full of unrelated year references ("founded 5 years ago",
 * "over 10 years of trusted service"). Takes the MINIMUM across all matches:
 * a posting saying "3+ years required, 8+ years preferred" is a 3-year job.
 *
 * Exported for testing.
 */
export function minYearsRequired(text) {
  let best = null;
  // Windowed around each "year" mention rather than split on sentences, since
  // description text arrives as loosely-punctuated bullet lists.
  for (const m of String(text).matchAll(/[^.;\n]{0,120}year[^.;\n]{0,60}/gi)) {
    const seg = m[0];
    if (!/experien|background|working|industry|professional/i.test(seg)) continue;
    for (const mm of seg.matchAll(/(\d{1,2})\s*\+?\s*(?:-|–|to)?\s*(?:\d{1,2})?\s*\+?\s*(?:or more\s*)?year/gi)) {
      const n = Number(mm[1]);
      if (Number.isFinite(n) && n >= 0 && n <= 25) best = best == null ? n : Math.min(best, n);
    }
  }
  return best;
}
