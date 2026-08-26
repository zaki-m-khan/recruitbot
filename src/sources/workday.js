/**
 * Workday public careers API (the "cxs" endpoint behind every myworkdayjobs site).
 *
 * POST https://{host}/wday/cxs/{tenant}/{site}/jobs
 * body: {"appliedFacets":{},"limit":20,"offset":0,"searchText":""}
 *
 * Three measured properties drive the whole strategy here:
 *
 *   1. `limit` silently caps at 20 — asking for 100 returns an empty array with
 *      no error, which looks like "board is empty" rather than a bug.
 *   2. **An empty `searchText` returns the board in reverse-publication order.**
 *      Read back across Visa, Citi, Adobe, Walmart and Salesforce, page 0 runs
 *      Today, Today, Yesterday, Yesterday, 2 Days, 2 Days, 6 Days, 8 Days...
 *      strictly descending. So the newest postings are always on page 0, and a
 *      single request is enough to detect anything new.
 *   3. `searchText` is a fuzzy relevance ranker, NOT a filter. On Visa's 731-req
 *      board "product manager" matches 585 of them and "new grad" returns "Data
 *      Analyst". Paging through a keyword query therefore yields an arbitrary
 *      slice of the board — which is how a posting can be live and still never
 *      appear in any window we look at.
 *
 * Point 3 is why this adapter no longer keyword-searches at all. Point 2 makes
 * it unnecessary: reading the top of the list is both cheaper and complete.
 *
 * Workday sits behind Akamai bot management, so cost matters. A large board now
 * costs `recencyPages` requests per poll (3 by default = the 60 newest) instead
 * of up to 16 for the old three-query sweep.
 */

import { makePosting, joinLocations } from '../normalize.js';

export const ats = 'workday';

const PAGE_SIZE = 20; // hard cap imposed by Workday

/**
 * Boards at or below this size are enumerated in full rather than sampled.
 *
 * Measured on Salesforce's Futureforce_NewGradRoles: 36 postings, all 36 read
 * in 2 requests. Full enumeration is strictly better when affordable — it makes
 * set-difference trustworthy and removes any dependence on sort order.
 *
 * 120 keeps a full read to at most 6 requests. Above it the newest-first
 * window is just as trustworthy for detection and costs a flat 3.
 */
export const FULL_ENUMERATION_MAX = 120;

/**
 * Pages of the newest-first window to read on a board too large to enumerate.
 *
 * 3 pages = the 60 most recent postings. A board would have to publish more
 * than 60 roles inside one poll interval to push something out of the window
 * unseen; Citi, the highest-volume board sampled, does not come close.
 */
const RECENCY_PAGES = 3;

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
 * Too coarse for latency measurement, but it decides whether a newly-seen
 * posting buzzes the phone or lands quietly in the digest.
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

/** One page of results. Returns the parsed page plus the board `total`. */
async function fetchPage(target, http, url, offset, { conditional = true } = {}) {
  const res = await http.fetchJson(url, {
    method: 'POST',
    body: { appliedFacets: {}, limit: PAGE_SIZE, offset, searchText: '' },
    // Most tenants send no ETag, in which case this degrades to a normal GET.
    etagKey: conditional ? `workday:${target.tenant}:${target.site}:${offset}` : null,
    headers: { Accept: 'application/json' },
  });
  if (res.notModified) return { notModified: true, list: [], total: 0 };
  return {
    notModified: false,
    list: Array.isArray(res.json?.jobPostings) ? res.json.jobPostings : [],
    total: Number(res.json?.total ?? 0),
  };
}

function collect(byId, target, list) {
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
    posting.ageDays = parseAgeDays(j.postedOn);
    byId.set(rawId, posting);
  }
}

/**
 * @returns {Promise<{
 *   notModified: boolean, postings: object[],
 *   fullyEnumerated: boolean, dateOrdered: boolean
 * }>}
 *   `fullyEnumerated` means the entire board was read. `dateOrdered` means the
 *   result is a newest-first prefix rather than an arbitrary slice. Either one
 *   tells the pipeline that set-difference is trustworthy and that it must not
 *   silently drop old-looking postings as rotation churn.
 */
export async function fetchPostings(target, http) {
  const url = jobsUrl(target);
  const byId = new Map();

  // Page 0, unconditional: this is the request that reports `total`, and a 304
  // would leave us unable to choose a strategy. It is paid for either way, and
  // on a date-ordered board it is also the page that matters most.
  //
  // Only the page-0 total is trustworthy — Workday reports `total: 0` on later
  // pages of the same query.
  const probe = await fetchPage(target, http, url, 0, { conditional: false });
  collect(byId, target, probe.list);

  const limit = target.fullEnumerationMax ?? FULL_ENUMERATION_MAX;
  const fullyEnumerable = probe.total > 0 && probe.total <= limit;

  if (fullyEnumerable) {
    // A 304 on a later page means we did NOT read the whole board this round.
    // Claiming otherwise would assert a guarantee we cannot back up.
    let complete = true;
    for (let offset = PAGE_SIZE; offset < probe.total; offset += PAGE_SIZE) {
      const page = await fetchPage(target, http, url, offset);
      if (page.notModified) {
        complete = false;
        break;
      }
      collect(byId, target, page.list);
      // A short page ends the board; that is a complete read, not a truncated one.
      if (page.list.length < PAGE_SIZE) break;
    }
    return {
      notModified: false,
      postings: [...byId.values()],
      fullyEnumerated: complete,
      dateOrdered: true,
    };
  }

  // Too large to enumerate 20 at a time. Read the newest-first window instead —
  // anything published since the last poll is necessarily at the top of it.
  const pages = target.recencyPages ?? RECENCY_PAGES;
  for (let page = 1; page < pages; page++) {
    const res = await fetchPage(target, http, url, page * PAGE_SIZE);
    if (res.notModified) break;
    collect(byId, target, res.list);
    if (res.list.length < PAGE_SIZE) break;
  }

  return {
    notModified: false,
    postings: [...byId.values()],
    fullyEnumerated: false,
    dateOrdered: true,
  };
}
