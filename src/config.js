/** Environment + YAML config loading, with all tuning knobs in one place. */

import { readFileSync, existsSync } from 'node:fs';
import { totalmem } from 'node:os';
import { parse } from 'yaml';

const num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : d;
};

/**
 * Concurrent-poll ceiling, scaled to available RAM.
 *
 * Several boards return very large JSON (Ashby/OpenAI is ~12 MB raw, Lever/
 * Palantir ~5.8 MB uncompressed), and JSON.parse briefly holds several times
 * that in live objects. Twelve of those in flight at once will OOM a 1 GB box
 * such as Oracle's Always Free VM.Standard.E2.1.Micro. Throughput barely
 * suffers from a lower cap because almost every poll is a 304 with no body.
 */
function defaultConcurrency() {
  const gb = totalmem() / 1024 ** 3;
  if (gb < 1.3) return 3;
  if (gb < 2.5) return 6;
  return 12;
}

export function loadSettings(env = process.env) {
  return {
    telegramToken: env.TELEGRAM_BOT_TOKEN ?? '',
    telegramChatId: env.TELEGRAM_CHAT_ID ?? '',
    anthropicKey: env.ANTHROPIC_API_KEY ?? '',

    tier1IntervalS: num(env.TIER1_INTERVAL_S, 60),
    tier2IntervalS: num(env.TIER2_INTERVAL_S, 300),
    workdayIntervalS: num(env.WORKDAY_INTERVAL_S, 180),
    aggregatorIntervalS: num(env.AGGREGATOR_INTERVAL_S, 300),

    floodThreshold: num(env.FLOOD_THRESHOLD, 25),
    // The aggregator legitimately delivers large batches (it commits every ~30
    // min, and a restart or a long gap produces a big diff). Those go out as a
    // chunked digest rather than N pushes, so a much higher ceiling is fine.
    floodThresholdSlow: num(env.FLOOD_THRESHOLD_SLOW, 250),
    // A posting whose real publish time is older than this is demoted from an
    // instant push to a digest entry. Nothing is dropped — see pipeline.js.
    maxAlertAgeDays: num(env.MAX_ALERT_AGE_DAYS, 7),
    // One employer opening a batch of near-identical reqs (the same role once
    // per city) should not take over the phone. The overflow is digested, not
    // dropped. See the per-company cap in pipeline.js.
    maxPushesPerCompany: num(env.MAX_PUSHES_PER_COMPANY, 3),
    // Hours a source may keep returning zero postings before health.js alarms.
    emptySourceHours: num(env.EMPTY_SOURCE_HOURS, 24),
    darkSourceMinutes: num(env.DARK_SOURCE_MINUTES, 30),
    maxPerHost: num(env.MAX_PER_HOST, 4),
    maxConcurrentPolls: num(env.MAX_CONCURRENT_POLLS, defaultConcurrency()),

    dryRun: env.DRY_RUN === '1' || env.DRY_RUN === 'true',
    // Operational messages on Telegram (health alarms, flood guard, daily
    // summary). Off by default — the phone is for job postings. They are
    // always written to the log and reflected in the dashboard regardless.
    telegramStatusNotices: env.TELEGRAM_STATUS_NOTICES === '1' || env.TELEGRAM_STATUS_NOTICES === 'true',
    dbPath: env.DB_PATH ?? 'data/radar.db',

    // Dashboard. Defaults to loopback so it is only reachable over an SSH
    // tunnel — binding it publicly requires DASHBOARD_TOKEN (enforced in
    // server.js), because otherwise your whole job search is world-readable.
    dashboardEnabled: env.DASHBOARD !== '0',
    dashboardPort: num(env.DASHBOARD_PORT, 8787),
    dashboardBind: env.DASHBOARD_BIND ?? '127.0.0.1',
    dashboardToken: env.DASHBOARD_TOKEN ?? '',
  };
}

/**
 * Load the employer exclusion list.
 *
 * Kept in its own file rather than in targets.yml because targets.yml is
 * generated: an exclusion written there would survive exactly until the next
 * `npm run discover`. Missing file means exclude nothing.
 */
export function loadEmployerExcludes(path = 'config/employers.yml') {
  if (!existsSync(path)) return [];
  const doc = parse(readFileSync(path, 'utf8')) ?? {};
  return (doc.exclude ?? []).filter(Boolean).map((p) => new RegExp(p, 'i'));
}

/** Whether a target names an employer on the exclusion list. */
export function isExcludedEmployer(target, patterns) {
  const name = String(target.name ?? '');
  const tenant = String(target.tenant ?? '');
  return patterns.some((re) => re.test(name) || re.test(tenant));
}

/**
 * Identity of a board, for de-duplication only.
 *
 * Case-insensitive because Workday site paths are: `NVIDIAExternalCareerSite`
 * and `nvidiaexternalcareersite` both return HTTP 200 from the same board, and
 * targets.yml is generated, so the same employer can land in it twice under two
 * spellings. sourceId() is deliberately NOT changed to match — it is a
 * persisted primary key, and rewriting it would orphan every Workday source's
 * health history to fix a cosmetic duplicate.
 */
function dedupeKey(t) {
  const site = t.ats === 'workday' ? `:${String(t.site ?? '').toLowerCase()}` : '';
  return `${t.ats}:${String(t.tenant ?? '').toLowerCase()}${site}`;
}

/**
 * Load config/targets.yml. Missing file is not fatal — the daemon can run on
 * aggregators alone until `npm run discover` has been executed.
 *
 * Duplicates are dropped here rather than trusted to be absent: a duplicated
 * Workday entry means two scheduler slots polling one Akamai-protected host,
 * which is request budget spent on nothing.
 */
export function loadTargets(path = 'config/targets.yml', { excludesPath } = {}) {
  if (!existsSync(path)) return { targets: [], aggregators: [], excluded: 0 };
  const doc = parse(readFileSync(path, 'utf8')) ?? {};
  const excludes = loadEmployerExcludes(excludesPath ?? 'config/employers.yml');

  const seen = new Set();
  const targets = [];
  let excluded = 0;
  for (const t of doc.targets ?? []) {
    const key = dedupeKey(t);
    if (seen.has(key)) continue;
    seen.add(key);
    // Applied at load rather than by editing targets.yml, so the exclusion
    // survives regeneration and stays reversible by deleting one line.
    if (isExcludedEmployer(t, excludes)) {
      excluded++;
      continue;
    }
    targets.push({ tier: doc.defaults?.tier ?? 2, ...t });
  }

  const aggregators = doc.aggregators ?? [{ ats: 'simplify', tenant: 'newgrad', name: 'SimplifyJobs' }];
  return { targets, aggregators, excluded };
}

/** Poll interval for a target, in milliseconds. */
export function intervalFor(target, settings) {
  if (target.lane === 'slow') return settings.aggregatorIntervalS * 1000;
  // Workday is capped slow regardless of tier: it is behind Akamai bot
  // management and has no ETag support, so every poll is a real request.
  if (target.ats === 'workday') {
    return Math.max(settings.workdayIntervalS, settings.tier1IntervalS) * 1000;
  }
  return (target.tier === 1 ? settings.tier1IntervalS : settings.tier2IntervalS) * 1000;
}
