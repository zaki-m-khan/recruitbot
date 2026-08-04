/**
 * SmartRecruiters public postings API.
 *
 * GET https://api.smartrecruiters.com/v1/companies/{tenant}/postings?limit=100&offset=N
 *
 * Exposes a precise `releasedDate`, but has two quirks worth knowing:
 *   - `limit` caps at 100 and large employers have >1,600 postings, so we
 *     paginate with a page budget rather than trying to enumerate everything.
 *   - There is no `applyUrl` field; the public apply link has to be constructed
 *     from the company slug and posting id.
 */

import { makePosting, parseWhen, joinLocations } from '../normalize.js';

export const ats = 'smartrecruiters';

const PAGE_SIZE = 100;

export function boardUrl(tenant, offset = 0) {
  return (
    `https://api.smartrecruiters.com/v1/companies/${encodeURIComponent(tenant)}/postings` +
    `?limit=${PAGE_SIZE}&offset=${offset}`
  );
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant;
  const maxPages = target.maxPages ?? 3;
  const postings = [];
  let anyFetched = false;

  for (let page = 0; page < maxPages; page++) {
    const offset = page * PAGE_SIZE;
    const res = await http.fetchJson(boardUrl(tenant, offset), {
      etagKey: `smartrecruiters:${tenant}:${offset}`,
    });

    // A 304 on page 0 means the whole board is unchanged — stop early.
    if (res.notModified) {
      if (page === 0) return { notModified: true, postings: [] };
      break;
    }
    anyFetched = true;

    const content = Array.isArray(res.json?.content) ? res.json.content : [];
    for (const j of content) {
      const loc = j.location ?? {};
      postings.push(
        makePosting({
          ats,
          tenant,
          company: j.company?.name || target.name || tenant,
          title: j.name,
          location: joinLocations(loc.city, loc.region, loc.country?.toUpperCase?.(), loc.remote ? 'Remote' : ''),
          url: `https://jobs.smartrecruiters.com/${tenant}/${j.id}`,
          applyUrl: `https://jobs.smartrecruiters.com/${tenant}/${j.id}`,
          postedAt: parseWhen(j.releasedDate),
          rawId: j.id ?? j.uuid,
        }),
      );
    }

    const total = Number(res.json?.totalFound ?? 0);
    if (content.length < PAGE_SIZE || offset + PAGE_SIZE >= total) break;
  }

  return { notModified: !anyFetched, postings };
}
