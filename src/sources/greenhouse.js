/**
 * Greenhouse public job board API.
 *
 * GET https://boards-api.greenhouse.io/v1/boards/{tenant}/jobs
 *
 * The best source in the set: 400 jobs come back in ~21 KB gzipped, it returns
 * an ETag (so steady-state polling is a 0-byte 304), and it exposes
 * `first_published` — the exact moment the posting went live, which is what we
 * measure detection latency against.
 *
 * Note: we deliberately do NOT pass `?content=true`. Descriptions balloon the
 * payload by ~50x and detection only needs identity + title + timestamp.
 */

import { makePosting, parseWhen } from '../normalize.js';

export const ats = 'greenhouse';

export function boardUrl(tenant) {
  return `https://boards-api.greenhouse.io/v1/boards/${encodeURIComponent(tenant)}/jobs`;
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant;
  const url = boardUrl(tenant);
  const res = await http.fetchJson(url, { etagKey: `greenhouse:${tenant}` });

  if (res.notModified) return { notModified: true, postings: [] };

  const jobs = Array.isArray(res.json?.jobs) ? res.json.jobs : [];
  const postings = jobs.map((j) =>
    makePosting({
      ats,
      tenant,
      company: j.company_name || target.name || tenant,
      title: j.title,
      location: j.location?.name ?? '',
      url: j.absolute_url,
      applyUrl: j.absolute_url,
      // first_published is the true go-live time; updated_at changes on any edit.
      postedAt: parseWhen(j.first_published) ?? parseWhen(j.updated_at),
      rawId: j.id,
    }),
  );

  return { notModified: false, postings };
}
