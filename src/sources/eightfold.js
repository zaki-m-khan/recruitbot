/**
 * Eightfold AI career sites (Netflix, and a long tail of large employers).
 *
 * GET https://{host}/api/apply/v2/jobs?domain={domain}&start=0&num=10&sort_by=timestamp
 *
 * Written against Netflix but deliberately tenant-generic — Eightfold is a
 * platform, so adding another employer on it is a targets.yml entry, not code.
 *
 * Two measured quirks shape the strategy:
 *
 *   1. `num` is hard-capped at 10. Asking for 20 or 100 still returns 10, so a
 *      480-position board would need 48 sequential requests to enumerate. We do
 *      not try.
 *   2. `sort_by=timestamp` orders by `t_update` descending — EXCEPT that
 *      promoted entries (`hot: 1`) are pinned to the front regardless of age.
 *      A read-back showed position 0 dated 2024-07-23 sitting above a run of
 *      2026-08-03, 08-03, 08-03, 07-31... So page 1 is one pinned row plus the
 *      nine most recently touched, which is ample at a 60s cadence for a board
 *      that publishes a few roles a day.
 *
 * No ETag is returned, so every poll is a real request — but the response is
 * ~22 KB, which is cheaper than most boards' 304-less worst case.
 */

import { makePosting, parseWhen, joinLocations } from '../normalize.js';

export const ats = 'eightfold';

/** Hard server-side cap; asking for more is silently ignored. */
const PAGE_SIZE = 10;

export function boardUrl(target, { start = 0 } = {}) {
  const domain = encodeURIComponent(target.domain ?? `${target.tenant}.com`);
  return (
    `https://${target.host}/api/apply/v2/jobs` +
    `?domain=${domain}&start=${start}&num=${PAGE_SIZE}&sort_by=timestamp`
  );
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant;
  // Default 1: page 1 holds everything new. More pages only re-read rows we
  // already have, at one request each, against a board with no ETag support.
  const maxPages = target.maxPages ?? 1;

  const byId = new Map();
  let anyFetched = false;

  for (let page = 0; page < maxPages; page++) {
    const res = await http.fetchJson(boardUrl(target, { start: page * PAGE_SIZE }), {
      etagKey: `eightfold:${tenant}:${page}`,
    });
    if (res.notModified) break;
    anyFetched = true;

    const positions = Array.isArray(res.json?.positions) ? res.json.positions : [];
    for (const p of positions) {
      const rawId = p.display_job_id || p.ats_job_id || p.id;
      if (rawId == null || byId.has(rawId)) continue;
      byId.set(
        rawId,
        makePosting({
          ats,
          tenant,
          company: target.name || tenant,
          title: p.name || p.posting_name,
          location: joinLocations(p.locations ?? [], p.location),
          url: p.canonicalPositionUrl || `https://${target.host}/careers/job/${p.id}`,
          applyUrl: p.canonicalPositionUrl || `https://${target.host}/careers/job/${p.id}`,
          // Epoch SECONDS. t_create is publication; t_update moves on any edit,
          // so it would misreport an edited old req as brand new.
          postedAt: parseWhen(p.t_create) ?? parseWhen(p.t_update),
          rawId,
        }),
      );
    }

    if (positions.length < PAGE_SIZE) break;
  }

  return { notModified: !anyFetched, postings: [...byId.values()] };
}
