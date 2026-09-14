/**
 * SimplifyJobs / New-Grad-Positions aggregator — the SLOW LANE.
 *
 * GET https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json
 *
 * Important expectation-setting, measured rather than assumed: this repo commits
 * roughly every 30 minutes (median gap 29.7 min over the last 15 commits), and
 * the freshest *active* listing observed was 11.8 hours old. So this source can
 * never win a race — polling it faster than its own commit cadence buys nothing.
 *
 * It exists to catch companies that aren't in the fast-lane target list at all.
 * Its hits are delivered as a batched digest rather than instant pushes, because
 * a posting that is already 30+ minutes stale gains nothing from an instant ping.
 *
 * Bonus use: `scripts/discover.js` mines the `url` field of these ~17,800
 * listings to auto-resolve ATS tenants for ~2,370 company boards, which is how
 * the fast-lane target list gets built without hand-configuration.
 */

import { makePosting, parseWhen, joinLocations, canonicalIdentity } from '../normalize.js';

export const ats = 'simplify';

export const LISTINGS_URL =
  'https://raw.githubusercontent.com/SimplifyJobs/New-Grad-Positions/dev/.github/scripts/listings.json';

export async function fetchPostings(target, http) {
  const res = await http.fetchJson(LISTINGS_URL, { etagKey: 'simplify:newgrad' });
  if (res.notModified) return { notModified: true, postings: [] };

  const rows = Array.isArray(res.json) ? res.json : [];
  const postings = rows
    .filter((r) => r.active && r.is_visible !== false && r.url)
    .map((r) => {
      // When the listing links into an ATS we have a direct adapter for, take
      // on THAT identity so the fingerprint is the one the fast lane produces.
      // A job caught on the Greenhouse board at 8:00 AM must not become "new"
      // again when the aggregator lists it at 11:00 — that duplicate is what
      // made a 27-second detection look like a three-hour miss.
      //
      // Delivery is still governed by the target's lane (slow -> digest), and
      // `lane` on the seen row still records that this came via the aggregator.
      const ident = canonicalIdentity(r.url);
      return makePosting({
        ats: ident?.ats ?? ats,
        tenant: ident?.tenant ?? 'newgrad',
        company: r.company_name,
        title: r.title,
        location: joinLocations(r.locations ?? []),
        url: r.url,
        postedAt: parseWhen(r.date_posted),
        rawId: ident?.rawId ?? r.id,
      });
    });

  return { notModified: false, postings };
}
