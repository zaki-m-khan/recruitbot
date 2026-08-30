/**
 * The single normalized shape every source adapter emits, plus the fingerprint
 * used for set-difference detection.
 */

import { createHash } from 'node:crypto';

/**
 * @typedef {object} Posting
 * @property {string}      ats         'greenhouse' | 'lever' | 'ashby' | 'workday' | 'smartrecruiters' | 'simplify'
 * @property {string}      tenant      board slug / tenant id
 * @property {string}      company     human-readable company name
 * @property {string}      title
 * @property {string}      location
 * @property {string}      url         canonical posting URL
 * @property {string}      applyUrl    direct apply link (falls back to url)
 * @property {number|null} postedAt    epoch ms, or null when the ATS hides it
 * @property {string}      rawId       stable id within the tenant
 * @property {string}      fingerprint sha1(ats:tenant:rawId), truncated
 * @property {string[]=}   matched     role families matched (added by filter)
 */

/**
 * Stable identity for a posting.
 *
 * Deliberately keyed on the ATS's own job id rather than the title, because
 * recruiters routinely edit titles after publishing ("PM, Growth" ->
 * "Product Manager, Growth") and a title-based key would re-alert on every edit.
 */
export function fingerprint(ats, tenant, rawId) {
  return createHash('sha1').update(`${ats}:${tenant}:${rawId}`).digest('hex').slice(0, 16);
}

/** Build a Posting, filling in derived fields. */
export function makePosting({
  ats,
  tenant,
  company,
  title,
  location = '',
  url,
  applyUrl = null,
  postedAt = null,
  rawId,
  description = '',
}) {
  return {
    ats,
    tenant,
    company: company || tenant,
    title: (title ?? '').trim(),
    location: (location ?? '').trim(),
    url,
    applyUrl: applyUrl || url,
    postedAt: postedAt ?? null,
    rawId: String(rawId),
    // Used only for career-level classification and never persisted — the
    // `seen` table has no description column. Ashby and Lever already include
    // it in the payload we fetch, so carrying it costs nothing there.
    description: description ?? '',
    fingerprint: fingerprint(ats, tenant, rawId),
  };
}

/**
 * Parse the assorted date formats these APIs return into epoch ms.
 * Accepts ISO strings, epoch seconds, and epoch ms. Returns null on anything
 * unparseable or implausible, because a wrong timestamp corrupts latency stats
 * and can wrongly suppress a posting as "old backfill".
 */
export function parseWhen(value) {
  if (value == null) return null;

  if (typeof value === 'number') {
    // Heuristic: anything below ~1e12 is seconds, above is milliseconds.
    const ms = value < 1e12 ? value * 1000 : value;
    return plausible(ms) ? ms : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) return parseWhen(Number(trimmed));
    const ms = Date.parse(trimmed);
    return Number.isNaN(ms) ? null : plausible(ms) ? ms : null;
  }

  return null;
}

/** Reject timestamps outside [2000, now + 1 day]. */
function plausible(ms) {
  return ms > 946_684_800_000 && ms < Date.now() + 86_400_000;
}

/** Flatten location shapes across ATSes into one display string. */
export function joinLocations(...parts) {
  const seen = new Set();
  const out = [];
  for (const p of parts.flat()) {
    if (!p) continue;
    const s = String(typeof p === 'object' ? (p.name ?? p.locationName ?? p.city ?? '') : p).trim();
    if (s && !seen.has(s.toLowerCase())) {
      seen.add(s.toLowerCase());
      out.push(s);
    }
  }
  return out.join(' · ');
}
