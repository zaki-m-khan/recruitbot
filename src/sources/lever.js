/**
 * Lever public postings API.
 *
 * GET https://api.lever.co/v0/postings/{tenant}?mode=json
 *
 * Returns a flat array with `createdAt` already in epoch milliseconds and a
 * dedicated `applyUrl` that deep-links past the description straight to the
 * form — worth using, it saves a click when every second counts.
 *
 * Payloads are large (Palantir is ~5.8 MB) because descriptions are always
 * included with no way to opt out, but gzip and ETag revalidation keep the
 * steady-state cost near zero.
 */

import { makePosting, parseWhen, joinLocations } from '../normalize.js';

export const ats = 'lever';

export function boardUrl(tenant) {
  return `https://api.lever.co/v0/postings/${encodeURIComponent(tenant)}?mode=json`;
}

export async function fetchPostings(target, http) {
  const tenant = target.tenant;
  const res = await http.fetchJson(boardUrl(tenant), { etagKey: `lever:${tenant}` });

  if (res.notModified) return { notModified: true, postings: [] };

  const jobs = Array.isArray(res.json) ? res.json : [];
  const postings = jobs.map((j) =>
    makePosting({
      ats,
      tenant,
      company: target.name || tenant,
      title: j.text,
      location: joinLocations(j.categories?.allLocations ?? [], j.categories?.location),
      url: j.hostedUrl,
      applyUrl: j.applyUrl || j.hostedUrl,
      postedAt: parseWhen(j.createdAt),
      // Requirements usually live in `additionalPlain`, not the main body.
      description: `${j.descriptionPlain ?? ''}
${j.additionalPlain ?? ''}`,
      rawId: j.id,
    }),
  );

  return { notModified: false, postings };
}
