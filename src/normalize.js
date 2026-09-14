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

/**
 * Recover a fast-lane identity from a posting URL, so that an aggregator row
 * pointing at a Greenhouse/Lever/Ashby/SmartRecruiters/Workday job fingerprints
 * IDENTICALLY to the row the direct adapter produces.
 *
 * Without this the same job is "new" twice. Observed: Robinhood's Associate
 * Product Manager (New Grad) was caught on the Greenhouse board 27 seconds after
 * posting and pushed at 8:00 AM; SimplifyJobs surfaced the same req three hours
 * later under a different fingerprint and it went out again as a digest —
 * which read as "the bot was three hours late" when it had actually been early.
 *
 * Each branch mirrors exactly what the corresponding adapter uses as rawId:
 * Greenhouse `j.id` (numeric), Lever and Ashby `j.id` (uuid), SmartRecruiters
 * `j.id` (numeric), Workday `bulletFields[0]` (the requisition id, which the
 * public URL carries as a trailing `_JR1234567`).
 *
 * @returns {{ats:string, tenant:string, rawId:string}|null}
 */
export function canonicalIdentity(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split('/').filter(Boolean);

  let m;
  if (host.endsWith('greenhouse.io') && seg[0] && seg[0] !== 'embed') {
    // boards.greenhouse.io/{tenant}/jobs/{id}  ·  job-boards.greenhouse.io/{tenant}/jobs/{id}
    if ((m = u.pathname.match(/\/jobs\/(\d+)/))) return { ats: 'greenhouse', tenant: seg[0], rawId: m[1] };
  }
  if (host.endsWith('lever.co') && seg.length >= 2) {
    // jobs.lever.co/{tenant}/{uuid}
    if (/^[0-9a-f-]{36}$/i.test(seg[1])) return { ats: 'lever', tenant: seg[0], rawId: seg[1] };
  }
  if (host.endsWith('ashbyhq.com') && seg.length >= 2) {
    // jobs.ashbyhq.com/{tenant}/{uuid}
    if (/^[0-9a-f-]{36}$/i.test(seg[1])) return { ats: 'ashby', tenant: seg[0], rawId: seg[1] };
  }
  if (host === 'jobs.smartrecruiters.com' && seg.length >= 2) {
    // jobs.smartrecruiters.com/{tenant}/{id}
    if (/^\d+$/.test(seg[1])) return { ats: 'smartrecruiters', tenant: seg[0], rawId: seg[1] };
  }
  if (host.endsWith('myworkdayjobs.com')) {
    // {tenant}.wdN.myworkdayjobs.com/[locale/]{site}/job/{location}/{slug}_{REQID}[-N]
    //
    // The URL carries a posting-revision suffix ("JR2017419-1") that
    // bulletFields[0] does not ("JR2017419"). Verified on three live NVIDIA
    // reqs; the suffix must be dropped or the fingerprints never line up.
    const tenant = host.split('.')[0];
    const last = seg[seg.length - 1] ?? '';
    if (tenant && seg.includes('job') && (m = last.match(/_([A-Z]{1,4}\d{4,}[A-Z]*)(?:-\d+)?$/))) {
      return { ats: 'workday', tenant, rawId: m[1] };
    }
  }
  return null;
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
