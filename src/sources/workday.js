/**
 * Workday public careers API (the "cxs" endpoint behind every myworkdayjobs site).
 *
 * POST https://{host}/wday/cxs/{tenant}/{site}/jobs
 * body: {"appliedFacets":{},"limit":20,"offset":0,"searchText":"..."}
 *
 * This is the awkward one, and it's treated as a second-class source for three
 * concrete reasons found while testing:
 *
 *   1. `limit` silently caps at 20 — asking for 100 returns an empty array with
 *      no error, which would look like "board is empty" rather than a bug.
 *   2. The only date field is `postedOn`, a human string like
 *      "Posted 30+ Days Ago". Useless for latency measurement, which is exactly
 *      why the system detects via fingerprint set-diff rather than timestamps.
 *   3. Workday sits behind Akamai bot management. It gets a slower interval
 *      (default 300s), is never fetched in parallel across pages, and backs off
 *      hard on 429.
 *
 * Because enumerating a 3,000-posting tenant 20 at a time is not viable at
 * speed, targets can supply `queries` to search only for relevant roles.
 */

import { makePosting, joinLocations } from '../normalize.js';

export const ats = 'workday';

const PAGE_SIZE = 20; // hard cap imposed by Workday

/** Default searches: cheap way to cover new-grad phrasing without full enumeration. */
export const DEFAULT_QUERIES = ['new grad', 'university graduate', 'early career'];

export function jobsUrl(target) {
  return `https://${target.host}/wday/cxs/${target.tenant}/${target.site}/jobs`;
}

function postingUrl(target, externalPath) {
  return `https://${target.host}/en-US/${target.site}${externalPath}`;
}

/**
 * Parse Workday's coarse label into an approximate age in days.
 *
 * Observed values: "Posted Today", "Posted Yesterday", "Posted 5 Days Ago",
 * "Posted 30+ Days Ago".
 *
 * This is far too coarse for latency measurement, but it solves a different and
 * more serious problem. Workday reports `total: 2000` for essentially every
 * query while capping `limit` at 20, so we can only ever see a small slice of a
 * large tenant — and which slice we get shifts between polls as relevance
 * ranking changes. Set-difference alone therefore reports dozens of "new"
 * postings per poll that are actually months old. Gating on age removes that
 * churn entirely.
 *
 * Unparseable labels are treated as OLD, not new. That is a deliberate
 * fail-closed exception to the usual fail-open bias: Workday churn would
 * otherwise generate constant false alerts and destroy trust in the system,
 * and every Workday employer is still covered by the aggregator safety net.
 *
 * @returns {number} approximate age in days; 999 when unknown.
 */
export function parseAgeDays(postedOn) {
  const s = String(postedOn ?? '').toLowerCase();
  if (!s) return 999;
  if (s.includes('today')) return 0;
  if (s.includes('yesterday')) return 1;
  const days = s.match(/(\d+)\s*\+?\s*days?\s+ago/);
  if (days) return Number(days[1]);
  const months = s.match(/(\d+)\s*\+?\s*months?\s+ago/);
  if (months) return Number(months[1]) * 30;
  return 999;
}

export async function fetchPostings(target, http) {
  const url = jobsUrl(target);
  const queries = target.queries ?? DEFAULT_QUERIES;
  const maxPages = target.maxPages ?? 3;

  const byId = new Map();
  let anyFetched = false;

  for (const searchText of queries) {
    for (let page = 0; page < maxPages; page++) {
      const offset = page * PAGE_SIZE;
      // ETag is keyed per query+offset; most tenants don't send one, in which
      // case this degrades gracefully to an unconditional GET.
      const res = await http.fetchJson(url, {
        method: 'POST',
        body: { appliedFacets: {}, limit: PAGE_SIZE, offset, searchText },
        etagKey: `workday:${target.tenant}:${target.site}:${searchText}:${offset}`,
        headers: { Accept: 'application/json' },
      });

      if (res.notModified) break;
      anyFetched = true;

      const list = Array.isArray(res.json?.jobPostings) ? res.json.jobPostings : [];
      for (const j of list) {
        if (!j.externalPath) continue;
        // bulletFields[0] is usually the requisition id (JR2008771) — a far more
        // stable identity than the path, which embeds the (editable) title.
        const rawId = j.bulletFields?.[0] || j.externalPath;
        if (byId.has(rawId)) continue;
        const posting = makePosting({
          ats,
          tenant: target.tenant,
          company: target.name || target.tenant,
          title: j.title,
          location: joinLocations(j.locationsText),
          url: postingUrl(target, j.externalPath),
          postedAt: null, // never trust "Posted 30+ Days Ago" as a timestamp
          rawId,
        });
        // Approximate age, used purely to suppress rotation churn (see above).
        posting.ageDays = parseAgeDays(j.postedOn);
        byId.set(rawId, posting);
      }

      const total = Number(res.json?.total ?? 0);
      if (list.length < PAGE_SIZE || offset + PAGE_SIZE >= total) break;
    }
  }

  return { notModified: !anyFetched, postings: [...byId.values()] };
}
