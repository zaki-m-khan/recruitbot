/**
 * Build config/targets.yml automatically.
 *
 * The SimplifyJobs listings file carries a direct apply `url` for every one of
 * its ~17,800 postings, and those URLs leak the employer's ATS tenant:
 *
 *   https://job-boards.greenhouse.io/anthropic/jobs/5101378008   -> greenhouse:anthropic
 *   https://jobs.lever.co/palantir/ac97...                       -> lever:palantir
 *   https://jobs.ashbyhq.com/openai/8fb1...                      -> ashby:openai
 *   https://nvidia.wd5.myworkdayjobs.com/NVIDIAExternalCareerSite/job/...
 *                                                                -> workday:nvidia/NVIDIAExternalCareerSite
 *
 * That resolves ~2,370 company boards without a single line of hand
 * configuration, and it does it from data that already updates itself.
 *
 * Companies are ranked by how many of their listings match the role taxonomy,
 * so the fast lane fills up with employers that actually hire for these roles
 * rather than whoever happens to post the most jobs.
 *
 * Usage:
 *   npm run discover                 # mine + curated tier 1, probe tier 1 only
 *   npm run discover -- --top 500    # keep the top 500 tier-2 boards
 *   npm run discover -- --probe      # verify every board responds (slow)
 *   npm run discover -- --dry-run    # print, don't write
 */

import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { stringify, parse } from 'yaml';
import { HttpClient } from '../src/http.js';
import { Filter } from '../src/filter.js';
import { makePosting } from '../src/normalize.js';
import { LISTINGS_URL } from '../src/sources/simplify.js';
import { ADAPTERS } from '../src/sources/index.js';
import { loadEmployerExcludes, isExcludedEmployer } from '../src/config.js';
import { logger } from '../src/logger.js';

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(`--${name}`);
const opt = (name, d) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};

const TOP_N = Number(opt('top', 400));
const OUT = opt('out', 'config/targets.yml');
const DRY = flag('dry-run');
const PROBE_ALL = flag('probe');

/**
 * Companies worth polling every 60 seconds regardless of what the aggregator
 * says about them. Matched case-insensitively against the discovered tenant or
 * company name. Anything here that fails its probe is dropped, so a wrong guess
 * self-corrects instead of silently wasting a request slot forever.
 */
const TIER1_NAMES = [
  'anthropic', 'openai', 'palantir', 'scale', 'databricks', 'snowflake', 'stripe',
  'figma', 'notion', 'ramp', 'plaid', 'airtable', 'asana', 'atlassian', 'coinbase',
  'robinhood', 'doordash', 'instacart', 'airbnb', 'lyft', 'uber', 'pinterest',
  'reddit', 'discord', 'dropbox', 'twilio', 'datadog', 'mongodb', 'hashicorp',
  'cloudflare', 'nvidia', 'salesforce', 'workday', 'servicenow', 'intuit',
  'linkedin', 'block', 'square', 'affirm', 'brex', 'rippling', 'deel', 'gusto',
  'sierra', 'decagon', 'glean', 'perplexity', 'harvey', 'cursor', 'anysphere',
  'mistral', 'cohere', 'runway', 'sierraai', 'together', 'modal', 'replicate',
  'langchain', 'llamaindex', 'weightsandbiases', 'huggingface', 'mckinsey',
  'bcg', 'bain', 'deloitte', 'accenture', 'zsassociates', 'analysisgroup',
];

/** Boards known to exist but which may not appear in the aggregator snapshot. */
/**
 * Employers pinned to tier 1 regardless of what the aggregator turned up.
 *
 * Discovery derives its board list from SimplifyJobs, so a company only appears
 * if Simplify happened to list it — which is exactly backwards for the big names
 * that get applied to fastest. Every entry below was verified reachable on the
 * stated ATS at the posting count in the comment; none of them were in the
 * generated targets.yml.
 */
const CURATED = [
  { name: 'Anthropic', ats: 'greenhouse', tenant: 'anthropic' },
  { name: 'OpenAI', ats: 'ashby', tenant: 'openai' },
  { name: 'Palantir', ats: 'lever', tenant: 'palantir' },
  { name: 'Roblox', ats: 'greenhouse', tenant: 'roblox' },          // 220 postings
  { name: 'Databricks', ats: 'greenhouse', tenant: 'databricks' },  // 806
  { name: 'Stripe', ats: 'greenhouse', tenant: 'stripe' },          // 547
  { name: 'Pinterest', ats: 'greenhouse', tenant: 'pinterest' },    // 224
  { name: 'Reddit', ats: 'greenhouse', tenant: 'reddit' },          // 189
  { name: 'Airbnb', ats: 'greenhouse', tenant: 'airbnb' },          // 187
  { name: 'Coinbase', ats: 'greenhouse', tenant: 'coinbase' },      // 163
  { name: 'Discord', ats: 'greenhouse', tenant: 'discord' },        // 46
];

// --- URL -> ATS tenant ------------------------------------------------------

const LOCALE = /^[a-z]{2}([-_][A-Za-z]{2})?$/;

export function parseAtsUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split('/').filter(Boolean).map((s) => {
    try {
      return decodeURIComponent(s);
    } catch {
      return s;
    }
  });

  if (host.endsWith('greenhouse.io') && seg[0]) {
    // Both boards.greenhouse.io/{t}/... and job-boards.greenhouse.io/{t}/...
    if (seg[0] === 'embed') return null;
    return { ats: 'greenhouse', tenant: seg[0] };
  }
  if (host.endsWith('lever.co') && seg[0]) {
    return { ats: 'lever', tenant: seg[0] };
  }
  if (host.endsWith('ashbyhq.com') && seg[0]) {
    return { ats: 'ashby', tenant: seg[0] };
  }
  if (host.endsWith('smartrecruiters.com') && seg[0]) {
    if (host.startsWith('api.')) return null;
    return { ats: 'smartrecruiters', tenant: seg[0] };
  }
  if (host.endsWith('myworkdayjobs.com')) {
    const tenant = host.split('.')[0];
    // Path is [locale?]/{site}/job/... — the locale segment is optional.
    const site = LOCALE.test(seg[0] ?? '') ? seg[1] : seg[0];
    if (!tenant || !site || site === 'job') return null;
    return { ats: 'workday', tenant, site, host };
  }
  return null;
}

// --- Mine -------------------------------------------------------------------

const http = new HttpClient({ maxPerHost: 6 });
const filter = Filter.fromFile('config/filters.yml');

logger.info('fetching SimplifyJobs listings…');
const res = await http.fetchJson(LISTINGS_URL);
const rows = Array.isArray(res.json) ? res.json : [];
logger.info(`${rows.length.toLocaleString()} listings`);

/** key -> {ats, tenant, site?, host?, names:Map, total, relevant} */
const boards = new Map();
let unresolved = 0;

for (const r of rows) {
  const parsed = parseAtsUrl(r.url ?? '');
  if (!parsed) {
    unresolved++;
    continue;
  }
  // Lowercased: Workday site paths are case-insensitive, so the same board is
  // linked as both "NVIDIAExternalCareerSite" and "nvidiaexternalcareersite"
  // and would otherwise be emitted as two targets.
  const key = (
    parsed.ats === 'workday' ? `workday:${parsed.tenant}:${parsed.site}` : `${parsed.ats}:${parsed.tenant}`
  ).toLowerCase();
  let b = boards.get(key);
  if (!b) {
    b = { ...parsed, key, names: new Map(), total: 0, relevant: 0 };
    boards.set(key, b);
  }
  b.total++;
  if (r.company_name) b.names.set(r.company_name, (b.names.get(r.company_name) ?? 0) + 1);

  // Relevance = how many of this employer's listings match the taxonomy.
  const post = makePosting({
    ats: parsed.ats,
    tenant: parsed.tenant,
    company: r.company_name ?? parsed.tenant,
    title: r.title ?? '',
    location: Array.isArray(r.locations) ? r.locations.join(' · ') : '',
    url: r.url,
    rawId: r.id,
  });
  if (filter.evaluate(post).match) b.relevant++;
}

logger.info(
  `resolved ${(rows.length - unresolved).toLocaleString()}/${rows.length.toLocaleString()} listings ` +
    `(${((100 * (rows.length - unresolved)) / rows.length).toFixed(0)}%) into ${boards.size.toLocaleString()} boards`,
);

const byAts = {};
for (const b of boards.values()) byAts[b.ats] = (byAts[b.ats] ?? 0) + 1;
logger.info(`by ATS: ${JSON.stringify(byAts)}`);

// --- Rank & tier ------------------------------------------------------------

const bestName = (b) => [...b.names.entries()].sort((x, y) => y[1] - x[1])[0]?.[0] ?? b.tenant;

const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');

/**
 * Exact match on the normalised tenant or company name — never a substring.
 * Substring matching promoted "Sierra Nevada Corporation" (via `sierra`) and
 * "Intuitive Surgical" (via `intuit`) into the 60-second fast lane, which
 * wastes polling slots on employers that were never targets.
 */
const isTier1 = (b) => {
  const tenant = norm(b.tenant);
  const name = norm(bestName(b));
  return TIER1_NAMES.some((raw) => {
    const n = norm(raw);
    return tenant === n || name === n;
  });
};

const discovered = [...boards.values()];
for (const b of discovered) b.name = bestName(b);

// Employer exclusions are applied before tiering, so an excluded firm cannot
// consume a tier-1 slot or displace a real target out of the tier-2 top-N.
const employerExcludes = loadEmployerExcludes();
const all = discovered.filter((b) => !isExcludedEmployer(b, employerExcludes));
if (all.length !== discovered.length) {
  logger.info(`excluded ${discovered.length - all.length} board(s) via config/employers.yml`);
}

const tier1 = all.filter(isTier1);

/**
 * Tier 2 is restricted to ETag-capable ATSes, and Workday is deliberately
 * excluded unless a board is an explicitly named tier-1 target.
 *
 * Measured cost per poll:
 *   greenhouse / lever / ashby / smartrecruiters -> 1 request, and a 304 with
 *     an empty body whenever nothing changed.
 *   workday -> no ETag support at all, `limit` hard-capped at 20, and one
 *     request per search query per page (up to 9). Every poll is a full request.
 *
 * Putting the ~1,285 discovered Workday boards in tier 2 would mean roughly
 * 12 requests/second against Akamai-protected hosts — a fast route to an IP ban,
 * which would defeat the entire point of the system. Those employers are still
 * covered by the aggregator safety net, just 30 minutes slower.
 */
const CHEAP_ATS = new Set(['greenhouse', 'lever', 'ashby', 'smartrecruiters']);

const rest = all
  .filter((b) => !isTier1(b) && CHEAP_ATS.has(b.ats))
  // Sort by relevant-role count first: an employer with 12 matching roles is a
  // better use of a polling slot than one with 400 warehouse jobs.
  .sort((a, b) => b.relevant - a.relevant || b.total - a.total)
  .slice(0, TOP_N);

const skippedWorkday = all.filter((b) => !isTier1(b) && b.ats === 'workday').length;
logger.info(
  `tier2 restricted to ETag-capable ATSes — ${skippedWorkday} Workday boards left to the aggregator lane`,
);

for (const c of CURATED) {
  const key = `${c.ats}:${c.tenant}`;
  if (!tier1.some((b) => b.key === key)) {
    tier1.push({ ...c, key, relevant: 0, total: 0, names: new Map() });
  }
}

logger.info(`tier1=${tier1.length} tier2=${rest.length} (of ${all.length} discovered)`);

// --- Probe ------------------------------------------------------------------

async function probe(b) {
  const target = { ats: b.ats, tenant: b.tenant, name: b.name, site: b.site, host: b.host, maxPages: 1 };
  try {
    const r = await ADAPTERS[b.ats].fetchPostings(target, http);
    return { ok: r.postings.length > 0 || r.notModified, count: r.postings.length };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

async function probeAll(list, label) {
  logger.info(`probing ${list.length} ${label} boards…`);
  const alive = [];
  const CONCURRENCY = 6;
  for (let i = 0; i < list.length; i += CONCURRENCY) {
    const chunk = list.slice(i, i + CONCURRENCY);
    const results = await Promise.all(chunk.map(probe));
    chunk.forEach((b, j) => {
      const r = results[j];
      if (r.ok) alive.push(b);
      else logger.warn(`  drop ${b.key}: ${r.error ?? 'no postings'}`);
    });
  }
  logger.info(`${alive.length}/${list.length} ${label} boards alive`);
  return alive;
}

const liveTier1 = await probeAll(tier1, 'tier-1');
const liveTier2 = PROBE_ALL ? await probeAll(rest, 'tier-2') : rest;

// --- Write ------------------------------------------------------------------

const toEntry = (b, tier) => {
  const e = { name: b.name, ats: b.ats, tenant: b.tenant, tier };
  if (b.ats === 'workday') {
    e.host = b.host;
    e.site = b.site;
  }
  if (b.ats === 'smartrecruiters') e.maxPages = 3;
  return e;
};

// Preserve any hand-added targets across regeneration.
let manual = [];
if (existsSync(OUT)) {
  const prev = parse(readFileSync(OUT, 'utf8')) ?? {};
  manual = (prev.targets ?? []).filter((t) => t.manual === true);
  if (manual.length) logger.info(`preserving ${manual.length} manually-added target(s)`);
}

const doc = {
  defaults: { tier: 2 },
  targets: [
    ...manual,
    ...liveTier1.map((b) => toEntry(b, 1)),
    ...liveTier2.map((b) => toEntry(b, 2)),
  ],
  aggregators: [{ name: 'SimplifyJobs', ats: 'simplify', tenant: 'newgrad' }],
};

const header = `# Generated by scripts/discover.js — do not hand-edit except for entries
# marked \`manual: true\`, which are preserved across regeneration.
#
# tier 1 -> polled every TIER1_INTERVAL_S (default 60s)
# tier 2 -> polled every TIER2_INTERVAL_S (default 300s)
# Generated from ${rows.length} aggregator listings -> ${boards.size} boards discovered.

`;

if (DRY) {
  console.log(header + stringify(doc).split('\n').slice(0, 60).join('\n'));
  logger.info(`[dry-run] would write ${doc.targets.length} targets to ${OUT}`);
} else {
  writeFileSync(OUT, header + stringify(doc), 'utf8');
  logger.info(`wrote ${doc.targets.length} targets to ${OUT}`);
}

logger.info('top 15 boards by relevant-role count:');
for (const b of [...all].sort((x, y) => y.relevant - x.relevant).slice(0, 15)) {
  logger.info(`  ${String(b.relevant).padStart(4)} relevant / ${String(b.total).padStart(5)} total  ${b.key}`);
}
