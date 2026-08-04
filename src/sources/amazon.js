/**
 * Amazon's public job search.
 *
 * GET https://www.amazon.jobs/en/search.json?result_limit=100&sort=recent
 *
 * Amazon runs its own careers stack rather than any of the five ATSes, so it is
 * invisible to the rest of the fast lane and was only ever caught by the 30-min
 * aggregator. Three measured properties make it cheap to poll anyway:
 *
 *   1. `sort=recent` is honoured, and honestly — a sample read back
 *      `updated_time` of 4 minutes, 25 minutes, 28 minutes, 43 minutes, about
 *      1 hour, in order. Anything new is therefore on page 1, and there is no
 *      reason to enumerate.
 *   2. It returns an ETag, so a poll with nothing new costs 0 bytes.
 *   3. `hits` is not a real total (it reports 10,000 on an unfiltered query),
 *      so it is deliberately ignored rather than used to drive pagination.
 *
 * The payload is heavy — 888 KB raw for 100 results, because full descriptions
 * and qualifications are inlined with no way to opt out — but undici negotiates
 * gzip and conditional GET means we only pay it when something changed.
 */

import { makePosting, parseWhen } from '../normalize.js';

export const ats = 'amazon';

/**
 * Results per poll.
 *
 * 100 costs 888 KB raw per fetch; 50 halves that for no practical loss. The
 * page only has to cover what Amazon publishes between two polls, and a sampled
 * hour held roughly five new reqs — so 50 absorbs a ten-fold burst at the 60s
 * tier-1 cadence. Conditional GET means most polls cost nothing at all anyway.
 */
const DEFAULT_LIMIT = 50;

export function boardUrl({ limit = DEFAULT_LIMIT, offset = 0 } = {}) {
  return `https://www.amazon.jobs/en/search.json?result_limit=${limit}&offset=${offset}&sort=recent`;
}

/**
 * Turn Amazon's relative `updated_time` into milliseconds.
 *
 * These are Rails `distance_of_time_in_words` strings: "less than a minute",
 * "4 minutes", "about 1 hour", "3 days", "about 2 months".
 *
 * @returns {number|null} age in ms, or null when unparseable
 */
export function parseUpdatedAge(text) {
  const s = String(text ?? '').toLowerCase().trim();
  if (!s) return null;
  if (s.includes('less than a minute')) return 0;

  const m = s.match(/(\d+)\s*(minute|hour|day|month|year)/);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = { minute: 60_000, hour: 3_600_000, day: 86_400_000, month: 2_592_000_000, year: 31_536_000_000 };
  return n * unit[m[2]];
}

/**
 * Best available publish time.
 *
 * `posted_date` is day-granular ("August  4, 2026" — note the double space),
 * which would report every same-day detection as up to 24 hours slow and drag
 * the latency percentiles into the backfill bucket. `updated_time` is precise
 * to the minute, so it is used to sharpen the timestamp — but ONLY when the
 * posting is dated today.
 *
 * That restriction matters: `updated_time` tracks edits, not publication. A
 * three-month-old req that a recruiter touched five minutes ago would otherwise
 * look brand new and earn an instant push, which is exactly the trust-destroying
 * alert the age rules elsewhere exist to prevent.
 */
export function publishedAt(job, now = Date.now()) {
  const posted = parseWhen(String(job.posted_date ?? '').replace(/\s+/g, ' ').trim());
  if (posted == null) return null;

  const age = parseUpdatedAge(job.updated_time);
  if (age == null || age >= 86_400_000) return posted;

  // The refinement must land inside the 24h window that starts at the posted
  // date's midnight. Checking only that it moves forward is not enough — a req
  // posted in March and edited five minutes ago moves forward by months, which
  // is precisely the case this guard exists to reject.
  const refined = now - age;
  const withinPostedDay = refined >= posted && refined - posted < 86_400_000;
  return withinPostedDay ? refined : posted;
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant ?? 'amazon';
  const limit = target.limit ?? DEFAULT_LIMIT;
  const res = await http.fetchJson(boardUrl({ limit }), { etagKey: `amazon:${tenant}` });

  if (res.notModified) return { notModified: true, postings: [] };

  const jobs = Array.isArray(res.json?.jobs) ? res.json.jobs : [];
  const postings = jobs
    // Amazon lists internships and university reqs in the same feed; the title
    // filter catches most, but the explicit flag is free and exact.
    .filter((j) => j.is_intern !== true)
    .map((j) =>
      makePosting({
        ats,
        tenant,
        company: target.name || 'Amazon',
        title: j.title,
        // normalized_location reads "Chesapeake, Virginia, USA" — spelled-out
        // state and country, which is exactly what the location rules want.
        location: j.normalized_location || j.location || '',
        url: j.job_path ? `https://www.amazon.jobs${j.job_path}` : j.url_next_step,
        applyUrl: j.url_next_step || (j.job_path ? `https://www.amazon.jobs${j.job_path}` : ''),
        postedAt: publishedAt(j),
        // id_icims is the requisition number Amazon's own URLs are keyed on
        // (job_path is /en/jobs/10492181/...). The sibling `id` uuid was checked
        // and is stable too, but icims is the one that ties back to the posting.
        rawId: j.id_icims ?? j.job_path,
      }),
    );

  return { notModified: false, postings };
}
