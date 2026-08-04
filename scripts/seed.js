/**
 * Cold-start seeding.
 *
 * Marks everything currently visible on every configured board as already seen,
 * WITHOUT sending a single alert. Without this the daemon's first tick would
 * treat ~2,400 existing postings as brand new and fire thousands of pushes.
 *
 * Safe to re-run: postings already in the table are ignored via INSERT OR
 * IGNORE, so this only ever adds newly-appeared ones.
 *
 * Usage: npm run seed
 */

import { loadSettings, loadTargets } from '../src/config.js';
import { HttpClient } from '../src/http.js';
import { Store } from '../src/store.js';
import { adapterFor, sourceId } from '../src/sources/index.js';
import { logger } from '../src/logger.js';

const settings = loadSettings();
const { targets, aggregators } = loadTargets();
const store = new Store(settings.dbPath);
const http = new HttpClient({ store, maxPerHost: settings.maxPerHost });

const all = [
  ...targets.map((t) => ({ ...t, lane: 'fast' })),
  ...aggregators.map((a) => ({ ...a, lane: 'slow', tier: 3 })),
];

if (!all.length) {
  logger.error('No sources configured. Run `npm run discover` first.');
  process.exit(1);
}

logger.info(`seeding ${all.length} sources…`);

const before = store.counts().seen;
let ok = 0;
let failed = 0;
let added = 0;

const CONCURRENCY = 8;
for (let i = 0; i < all.length; i += CONCURRENCY) {
  const chunk = all.slice(i, i + CONCURRENCY);
  await Promise.all(
    chunk.map(async (target) => {
      const id = sourceId(target);
      store.registerSource(id, target.ats, target.tenant, target.tier ?? 2);
      store.noteAttempt(id);
      try {
        const { postings } = await adapterFor(target.ats).fetchPostings(target, http);
        // notified:true == "already handled", which is exactly what seeding means.
        store.recordSeen(postings, { notified: true, lane: target.lane });
        store.noteSuccess(id, postings.length);
        added += postings.length;
        ok++;
      } catch (err) {
        store.noteFailure(id, err.message);
        failed++;
        logger.warn(`  ${id}: ${err.message}`);
      }
    }),
  );
  if ((i / CONCURRENCY) % 5 === 0) {
    logger.info(`  …${Math.min(i + CONCURRENCY, all.length)}/${all.length} sources`);
  }
}

const after = store.counts();
logger.info(`seeded: ${ok} sources ok, ${failed} failed`);
logger.info(`postings fetched: ${added}, tracked total: ${before} -> ${after.seen}`);
logger.info('no alerts were sent — the daemon will now only report genuinely new postings');
store.close();
