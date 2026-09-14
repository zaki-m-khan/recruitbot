/**
 * job-radar daemon.
 *
 * Polls company ATS boards directly (fast lane) and aggregator lists (slow
 * lane), detects genuinely new postings by fingerprint set-difference, filters
 * them against the role taxonomy, and pushes matches to Telegram.
 *
 * This file is wiring only — the decision logic lives in src/pipeline.js so it
 * can be tested without network or Telegram.
 */

import { loadSettings, loadTargets, intervalFor } from './config.js';
import { HttpClient } from './http.js';
import { Store } from './store.js';
import { Filter } from './filter.js';
import { Telegram } from './notify/telegram.js';
import { Scheduler } from './scheduler.js';
import { Health } from './health.js';
import { createPipeline } from './pipeline.js';
import { createDashboardServer } from './server.js';
import { sourceId } from './sources/index.js';
import { noteDaemonStart } from './system.js';
import { logger } from './logger.js';

const settings = loadSettings();
const { targets, aggregators, excluded } = loadTargets();

const store = new Store(settings.dbPath);
// Counted here rather than read back from systemd, so the dashboard can show a
// restart happening even when nothing is supervising the process.
const starts = noteDaemonStart(store);
const http = new HttpClient({ store, maxPerHost: settings.maxPerHost });
const filter = Filter.fromFile('config/filters.yml');
const telegram = new Telegram({
  token: settings.telegramToken,
  chatId: settings.telegramChatId,
  dryRun: settings.dryRun,
  statusNotices: settings.telegramStatusNotices,
  logger,
});

if (!telegram.configured) {
  logger.error('Telegram is not configured. Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID in .env');
  logger.error('(or set DRY_RUN=1 to run without sending)');
  process.exit(1);
}

const allSources = [
  ...targets.map((t) => ({ ...t, lane: 'fast' })),
  ...aggregators.map((a) => ({ ...a, lane: 'slow', tier: 3 })),
];

if (allSources.length === 0) {
  logger.error('No sources configured. Run `npm run discover` first.');
  process.exit(1);
}

const { processTarget, retryPending } = createPipeline({
  store,
  http,
  filter,
  telegram,
  settings,
  logger,
});

// Re-deliver anything a Telegram outage dropped. Postings are written to `seen`
// before sending (so a crash can't re-alert), which means a failed send would
// otherwise be lost permanently.
const retryTimer = setInterval(() => {
  retryPending().catch((err) => logger.error(`retry sweep failed: ${err.message}`));
}, 120_000);

/**
 * Poll wrapper that unschedules a source once the pipeline disables it.
 * `disableSource` only writes to the database; without this the scheduler would
 * keep polling a dead board forever and re-trigger the disable on every backoff.
 */
async function poll(target) {
  const id = sourceId(target);
  try {
    return await processTarget(target);
  } catch (err) {
    if (store.getSource(id)?.disabled) {
      scheduler.remove(id);
      logger.info(`unscheduled ${id} (disabled) — ${scheduler.size} sources remain`);
    }
    throw err;
  }
}

const scheduler = new Scheduler({
  poll,
  maxConcurrent: settings.maxConcurrentPolls,
  logger,
});

let skipped = 0;
for (const target of allSources) {
  const id = sourceId(target);
  // Don't re-schedule boards a previous run already gave up on.
  if (store.getSource(id)?.disabled) {
    skipped++;
    continue;
  }
  store.registerSource(id, target.ats, target.tenant, target.tier ?? 2);
  scheduler.add(target, intervalFor(target, settings), id);
}
if (skipped) logger.info(`skipped ${skipped} previously-disabled source(s)`);

const health = new Health({ store, telegram, settings, scheduler, logger });
health.start();

let dashboard = null;
if (settings.dashboardEnabled) {
  dashboard = createDashboardServer({ store, settings, scheduler, logger });
  await dashboard.listen();
}

const byTier = allSources.reduce((acc, t) => {
  const k = t.lane === 'slow' ? 'aggregator' : `tier${t.tier ?? 2}`;
  acc[k] = (acc[k] ?? 0) + 1;
  return acc;
}, {});

logger.info(
  `job-radar starting (start #${starts}) — ${allSources.length} sources ${JSON.stringify(byTier)}` +
    (excluded ? ` (${excluded} employer(s) excluded)` : ''),
);
logger.info(
  `intervals: tier1=${settings.tier1IntervalS}s tier2=${settings.tier2IntervalS}s ` +
    `workday=${settings.workdayIntervalS}s aggregator=${settings.aggregatorIntervalS}s` +
    (settings.dryRun ? ' [DRY RUN]' : ''),
);

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    if (shuttingDown) process.exit(1);
    shuttingDown = true;
    logger.info(`${sig} received, shutting down`);
    scheduler.stop();
    health.stop();
    clearInterval(retryTimer);
    dashboard?.close();
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 1500);
  });
}

process.on('unhandledRejection', (err) => logger.error('unhandled rejection:', err));

await scheduler.start();
