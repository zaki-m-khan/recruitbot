/**
 * Ashby public job board API.
 *
 * GET https://api.ashbyhq.com/posting-api/job-board/{tenant}
 *
 * Heavily used by AI labs (OpenAI, and much of the YC-adjacent world), so it
 * matters a lot for this target list. Exposes `publishedAt` with millisecond
 * precision and returns an ETag.
 *
 * The payload is big (OpenAI is ~12 MB raw / 1.2 MB gzipped) because
 * descriptions are always inlined; `includeCompensation=true` only makes it
 * bigger, so we leave it off. Conditional GET means we pay that cost only on
 * the polls where something actually changed.
 */

import { makePosting, parseWhen, joinLocations } from '../normalize.js';

export const ats = 'ashby';

export function boardUrl(tenant) {
  return `https://api.ashbyhq.com/posting-api/job-board/${encodeURIComponent(tenant)}`;
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant;
  const res = await http.fetchJson(boardUrl(tenant), { etagKey: `ashby:${tenant}` });

  if (res.notModified) return { notModified: true, postings: [] };

  const jobs = Array.isArray(res.json?.jobs) ? res.json.jobs : [];
  const postings = jobs
    // isListed=false means the board is hiding it; don't alert on ghosts.
    .filter((j) => j.isListed !== false)
    .map((j) =>
      makePosting({
        ats,
        tenant,
        company: target.name || tenant,
        title: j.title,
        location: joinLocations(j.location, j.secondaryLocations ?? [], j.isRemote ? 'Remote' : ''),
        url: j.jobUrl,
        applyUrl: j.applyUrl || j.jobUrl,
        postedAt: parseWhen(j.publishedAt),
        // Already in the payload; free input for career-level classification.
        description: j.descriptionPlain ?? '',
        rawId: j.id,
      }),
    );

  return { notModified: false, postings };
}
