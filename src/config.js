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
    workdayIntervalS: num(env.WORKDAY_INTERVAL_S, 300),
    aggregatorIntervalS: num(env.AGGREGATOR_INTERVAL_S, 300),

    floodThreshold: num(env.FLOOD_THRESHOLD, 25),
    // The aggregator legitimately delivers large batches (it commits every ~30
    // min, and a restart or a long gap produces a big diff). Those go out as a
    // chunked digest rather than N pushes, so a much higher ceiling is fine.
    floodThresholdSlow: num(env.FLOOD_THRESHOLD_SLOW, 250),
    // A posting whose real publish time is older than this is demoted from an
    // instant push to a digest entry. Nothing is dropped — see pipeline.js.
    maxAlertAgeDays: num(env.MAX_ALERT_AGE_DAYS, 7),
    darkSourceMinutes: num(env.DARK_SOURCE_MINUTES, 30),
    maxPerHost: num(env.MAX_PER_HOST, 4),
    maxConcurrentPolls: num(env.MAX_CONCURRENT_POLLS, defaultConcurrency()),

    dryRun: env.DRY_RUN === '1' || env.DRY_RUN === 'true',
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
 * Load config/targets.yml. Missing file is not fatal — the daemon can run on
 * aggregators alone until `npm run discover` has been executed.
 */
export function loadTargets(path = 'config/targets.yml') {
  if (!existsSync(path)) return { targets: [], aggregators: [] };
  const doc = parse(readFileSync(path, 'utf8')) ?? {};
  const targets = (doc.targets ?? []).map((t) => ({ tier: doc.defaults?.tier ?? 2, ...t }));
  const aggregators = doc.aggregators ?? [{ ats: 'simplify', tenant: 'newgrad', name: 'SimplifyJobs' }];
  return { targets, aggregators };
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
