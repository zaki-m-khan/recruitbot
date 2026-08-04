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
 * Enumerating a 3,000-posting tenant 20 at a time is not viable at speed, but
 * plenty of Workday sites are small — an employer's dedicated new-grad board is
 * often under 50 postings. So the adapter picks a strategy per poll: probe the
 * board size once, enumerate it in full when that is affordable, and fall back
 * to keyword search only when it is not. See FULL_ENUMERATION_MAX.
 */

import { makePosting, joinLocations } from '../normalize.js';

export const ats = 'workday';

const PAGE_SIZE = 20; // hard cap imposed by Workday

/** Default searches: cheap way to cover new-grad phrasing without full enumeration. */
export const DEFAULT_QUERIES = ['new grad', 'university graduate', 'early career'];

/**
 * Boards with at most this many postings are enumerated in full instead of
 * keyword-searched.
 *
 * Measured on Salesforce's two sites. `Futureforce_NewGradRoles` holds 36
 * postings; the three default queries return 34, 33 and 25 of them across 6
 * requests, whereas an empty search returns all 36 across 2. On a board that is
 * already nothing but new-grad roles a keyword search can only ever subtract.
 *
 * `External_Career_Site` holds 1,490 and stays in keyword mode.
 *
 * 200 keeps a full enumeration to at most 10 requests, the same order as the
 * keyword path's budget of 3 queries x 5 pages.
 */
export const FULL_ENUMERATION_MAX = 200;

/** Pages per keyword query when a board is too large to enumerate. */
const KEYWORD_MAX_PAGES = 5;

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

/** One page of results. Returns the parsed page plus the board `total`. */
async function fetchPage(target, http, url, searchText, offset, { conditional = true } = {}) {
  const res = await http.fetchJson(url, {
    method: 'POST',
    body: { appliedFacets: {}, limit: PAGE_SIZE, offset, searchText },
    // ETag is keyed per query+offset; most tenants don't send one, in which
    // case this degrades gracefully to an unconditional GET.
    etagKey: conditional ? `workday:${target.tenant}:${target.site}:${searchText}:${offset}` : null,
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
    // Approximate age. On a keyword-searched board this suppresses rotation
    // churn; on a fully-enumerated one it only decides push vs digest.
    posting.ageDays = parseAgeDays(j.postedOn);
    byId.set(rawId, posting);
  }
}

/**
 * @returns {Promise<{notModified:boolean, postings:object[], fullyEnumerated:boolean}>}
 *   `fullyEnumerated` tells the pipeline whether set-difference on this result
 *   is trustworthy. It is only true when we saw the entire board, in which case
 *   there is no rotating slice and therefore no churn to defend against.
 */
export async function fetchPostings(target, http) {
  const url = jobsUrl(target);
  const byId = new Map();

  // Probe page 0 with an empty search. This is deliberately unconditional: it
  // is the request that reports `total`, and a 304 would leave us unable to
  // choose a mode at all. Its results are kept either way — the page is paid
  // for regardless.
  //
  // Only the page-0 total is trustworthy. Workday reports `total: 0` on
  // subsequent pages of the same query, so pagination stops on a short page.
  const probe = await fetchPage(target, http, url, '', 0, { conditional: false });
  collect(byId, target, probe.list);

  const fullyEnumerable = probe.total > 0 && probe.total <= (target.fullEnumerationMax ?? FULL_ENUMERATION_MAX);

  if (fullyEnumerable) {
    // A 304 on a later page means we did NOT read the whole board this round.
    // Claiming otherwise would switch off the churn defence in pipeline.js on
    // the strength of a partial view, which is exactly the guarantee that flag
    // is supposed to carry.
    let complete = true;
    for (let offset = PAGE_SIZE; offset < probe.total; offset += PAGE_SIZE) {
      const page = await fetchPage(target, http, url, '', offset);
      if (page.notModified) {
        complete = false;
        break;
      }
      collect(byId, target, page.list);
      // A short page ends the board; that is a complete read, not a truncated one.
      if (page.list.length < PAGE_SIZE) break;
    }
    return { notModified: false, postings: [...byId.values()], fullyEnumerated: complete };
  }

  // Too large to enumerate 20 at a time: fall back to keyword searches, which
  // see only a slice. `queries: []` on a target forces enumeration-only.
  const queries = target.queries ?? DEFAULT_QUERIES;
  const maxPages = target.maxPages ?? KEYWORD_MAX_PAGES;

  for (const searchText of queries) {
    for (let page = 0; page < maxPages; page++) {
      const offset = page * PAGE_SIZE;
      const res = await fetchPage(target, http, url, searchText, offset);
      if (res.notModified) break;
      collect(byId, target, res.list);
      if (res.list.length < PAGE_SIZE || offset + PAGE_SIZE >= res.total) break;
    }
  }

  return { notModified: false, postings: [...byId.values()], fullyEnumerated: false };
}
