/**
 * Pipeline behaviour tests.
 *
 * Every case here corresponds to a failure mode found while building against
 * real board data. They run offline against an in-memory database with fake
 * adapters and a fake notifier.
 *
 * Run: npm test
 */

import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { Store } from '../src/store.js';
import { Filter } from '../src/filter.js';
import { createPipeline } from '../src/pipeline.js';
import { makePosting } from '../src/normalize.js';
import { HttpError } from '../src/http.js';

const settings = { floodThreshold: 25, floodThresholdSlow: 250, maxAlertAgeDays: 7, maxPushesPerCompany: 3 };
const DAY = 86_400_000;
const quiet = { info() {}, warn() {}, error() {}, hit() {} };

/** Collects everything that would have been sent. */
function fakeTelegram() {
  const sent = { postings: [], digests: [], notices: [] };
  return {
    sent,
    async sendPosting(x) {
      sent.postings.push(x);
    },
    async sendDigest(items, opts) {
      sent.digests.push({ items, opts });
    },
    async sendNotice(text) {
      sent.notices.push(text);
    },
  };
}

/** Adapter that returns whatever we hand it. */
function fakeAdapter(postings, { notModified = false, throws = null, fullyEnumerated = false } = {}) {
  return {
    async fetchPostings() {
      if (throws) throw throws;
      return { notModified, postings, fullyEnumerated };
    },
  };
}

const job = (title, extra = {}) =>
  makePosting({
    ats: 'greenhouse',
    tenant: 'acme',
    company: 'Acme',
    title,
    location: 'San Francisco, CA',
    url: `https://example.com/${encodeURIComponent(title)}`,
    rawId: title,
    ...extra,
  });

const FAST = { ats: 'greenhouse', tenant: 'acme', name: 'Acme', lane: 'fast', tier: 1 };
const SLOW = { ats: 'simplify', tenant: 'newgrad', name: 'SimplifyJobs', lane: 'slow', tier: 3 };

let store;
let filter;
let telegram;

/** Returns processTarget; the pipeline's other exports are reached via buildFull. */
function build(postings, opts = {}) {
  return buildFull(postings, opts).processTarget;
}

function buildFull(postings, opts = {}) {
  telegram = fakeTelegram();
  return createPipeline({
    store,
    http: {},
    filter,
    telegram,
    settings,
    logger: quiet,
    resolveAdapter: () => fakeAdapter(postings, opts),
  });
}

describe('pipeline', () => {
  beforeEach(() => {
    store = new Store(':memory:');
    filter = Filter.fromFile('config/filters.yml');
    store.registerSource('greenhouse:acme', 'greenhouse', 'acme', 1);
    store.registerSource('simplify:newgrad', 'simplify', 'newgrad', 3);
  });

  test('cold start seeds silently and sends zero alerts', async () => {
    const postings = [job('Product Manager, Growth - New Grad'), job('Machine Learning Engineer, New Grad')];
    const run = build(postings);

    const r = await run(FAST);

    assert.equal(r.outcome, 'seeded');
    assert.equal(telegram.sent.postings.length, 0, 'must not alert on first run');
    assert.equal(store.counts().seen, 2);
  });

  test('already-seen postings produce no alerts on the next poll', async () => {
    const postings = [job('Product Manager, Growth - New Grad')];
    await build(postings)(FAST); // seed
    const run = build(postings); // same data again

    const r = await run(FAST);

    assert.equal(r.outcome, 'no-new');
    assert.equal(telegram.sent.postings.length, 0);
  });

  test('a genuinely new matching posting fires an instant alert', async () => {
    await build([job('Existing Role')])(FAST);

    const fresh = job('Associate Product Manager, New Grad 2027', { postedAt: Date.now() - 30_000 });
    const run = build([job('Existing Role'), fresh]);

    const r = await run(FAST);

    assert.equal(r.outcome, 'alerted');
    assert.equal(telegram.sent.postings.length, 1);
    assert.equal(telegram.sent.postings[0].posting.title, 'Associate Product Manager, New Grad 2027');
    // Latency should be recorded from the real publish timestamp.
    const [latency] = store.latencySamples(0);
    assert.ok(latency >= 30_000 && latency < 60_000, `latency ${latency} should be ~30s`);
  });

  test('new but irrelevant postings are recorded without alerting', async () => {
    await build([job('Existing Role')])(FAST);
    const run = build([job('Existing Role'), job('Warehouse Associate, Night Shift')]);

    const r = await run(FAST);

    assert.equal(r.outcome, 'no-match');
    assert.equal(telegram.sent.postings.length, 0);
  });

  test('flood guard suppresses a re-index instead of sending N pushes', async () => {
    await build([job('seed')])(FAST);

    const many = [job('seed'), ...Array.from({ length: 50 }, (_, i) => job(`Product Manager, Team ${i} - New Grad`))];
    const run = build(many);

    const r = await run(FAST);

    assert.equal(r.outcome, 'flood');
    assert.equal(r.count, 50);
    assert.equal(telegram.sent.postings.length, 0, 'no individual pushes during a flood');
    assert.equal(telegram.sent.notices.length, 1, 'exactly one summary notice');
    // Everything must still be marked seen, or the next poll floods again.
    assert.equal(store.counts().seen, 51);
  });

  test('a flood is still triageable afterwards — suppressed is not hidden', async () => {
    await build([job('seed')])(FAST);

    const many = [
      job('seed'),
      ...Array.from({ length: 40 }, (_, i) => job(`Product Manager, Team ${i} - New Grad`)),
      ...Array.from({ length: 10 }, (_, i) => job(`Warehouse Associate ${i}`)),
    ];

    const r = await build(many)(FAST);

    assert.equal(r.outcome, 'flood');
    // Recorded without `matched`, a good role caught in a re-index vanishes from
    // the dashboard too, leaving only a count. Nothing gets silently dropped.
    assert.equal(r.matched, 40, 'the matching postings are identified even though nothing is sent');
    assert.equal(store.trackedCount(), 40, 'and they are visible in the tracker');
    assert.equal(telegram.sent.postings.length, 0, 'but still no pushes');
    assert.match(telegram.sent.notices[0], /40<\/b> matched/);
  });

  test('a big batch of unlabelled roles does not suppress the few real pushes', async () => {
    // The flood guard counts PUSHABLE postings, not arrivals. An employer
    // dropping 30 unlabelled mid-level reqs alongside 2 new-grad ones is not a
    // flood — there are only 2 messages to send. Counting arrivals would
    // silence exactly the campus drop this system exists to catch.
    await build([job('seed')])(FAST);

    const many = [
      job('seed'),
      // Deliberately never ends in a bare "1": the weak `(I|1)$` marker in
      // new_grad_signals would read "Team 1" as a level-1 role.
      ...Array.from({ length: 30 }, (_, i) => job(`Data Scientist, Group ${i} Platform`)),
      job('Data Scientist, New Grad'),
      job('Associate Product Manager, University Graduate'),
    ];

    const r = await build(many)(FAST);

    assert.notEqual(r.outcome, 'flood', '32 arrivals with 2 pushable is not a flood');
    assert.equal(r.outcome, 'alerted');
    assert.equal(telegram.sent.postings.length, 2, 'both new-grad roles still push');
    assert.equal(telegram.sent.notices.length, 0, 'no flood notice');
    assert.equal(store.trackedCount(), 32, 'and everything matched is still tracked');
  });

  test('a genuine flood of pushable postings is still suppressed', async () => {
    await build([job('seed')])(FAST);
    const many = [job('seed'), ...Array.from({ length: 40 }, (_, i) => job(`Data Scientist ${i}, New Grad`))];

    const r = await build(many)(FAST);

    assert.equal(r.outcome, 'flood');
    assert.equal(r.pushable, 40);
    assert.equal(telegram.sent.postings.length, 0, 'no individual pushes during a flood');
    assert.equal(telegram.sent.notices.length, 1);
  });

  test('an all-unlabelled batch is dashboard-only, never a flood', async () => {
    // Observed live: Applied Materials produced 34 arrivals and 23 matches,
    // none of them pushable.
    await build([job('seed')])(FAST);
    const many = [job('seed'), ...Array.from({ length: 30 }, (_, i) => job(`Customer Engineer - C${i}`))];

    const r = await build(many)(FAST);

    assert.equal(r.outcome, 'dashboard-only');
    assert.equal(telegram.sent.postings.length, 0);
    assert.equal(telegram.sent.notices.length, 0, 'not a flood — nothing was going to be sent');
  });

  test('Workday rotation churn is suppressed by the age gate', async () => {
    const wd = (title, ageDays) => {
      const p = makePosting({
        ats: 'workday', tenant: 'acme', company: 'Acme', title,
        location: 'Austin, TX', url: `https://x/${title}`, rawId: title,
      });
      p.ageDays = ageDays;
      return p;
    };
    store.registerSource('workday:acme:Careers', 'workday', 'acme', 1);
    const target = { ats: 'workday', tenant: 'acme', site: 'Careers', name: 'Acme', lane: 'fast', tier: 1 };

    await build([wd('seed', 0)])(target);

    // A poll surfacing a different slice: one truly new, three months old.
    const run = build([
      wd('seed', 0),
      wd('Data Scientist, New Grad', 0),
      wd('Product Manager, Legacy A', 45),
      wd('Product Manager, Legacy B', 30),
      wd('Product Manager, Legacy C', 999), // unparseable postedOn -> treated as old
    ]);

    const r = await run(target);

    assert.equal(r.outcome, 'alerted');
    assert.equal(telegram.sent.postings.length, 1, 'only the genuinely fresh posting alerts');
    assert.equal(telegram.sent.postings[0].posting.title, 'Data Scientist, New Grad');
  });

  test('a fully-enumerated board digests old postings instead of dropping them', async () => {
    // The age gate is the one fail-CLOSED rule in the system, and it silently
    // discards. That is only justified while we are looking at a rotating slice
    // of a board too big to enumerate. When the adapter reports it saw the
    // whole board there is no churn to defend against, and dropping would lose
    // real postings after any gap in coverage — e.g. a laptop-sleep outage,
    // after which everything published during it reads as several days old.
    const wd = (title, ageDays) => {
      const p = makePosting({
        ats: 'workday', tenant: 'acme', company: 'Acme', title,
        location: 'Austin, TX', url: `https://x/${title}`, rawId: title,
      });
      p.ageDays = ageDays;
      return p;
    };
    store.registerSource('workday:acme:NewGrad', 'workday', 'acme', 1);
    const target = { ats: 'workday', tenant: 'acme', site: 'NewGrad', name: 'Acme', lane: 'fast', tier: 1 };
    const full = { fullyEnumerated: true };

    await build([wd('seed', 0)], full)(target);

    const run = build(
      [
        wd('seed', 0),
        wd('Product Manager, Fresh - New Grad', 0),
        wd('Product Manager, Three Days Into An Outage - New Grad', 3),
        wd('Product Manager, Long Published - New Grad', 45),
      ],
      full,
    );

    const r = await run(target);

    assert.equal(r.outcome, 'alerted');
    assert.equal(r.count, 2, 'both the new posting and the one missed during downtime push');
    assert.deepEqual(
      telegram.sent.postings.map((p) => p.posting.title).sort(),
      ['Product Manager, Fresh - New Grad', 'Product Manager, Three Days Into An Outage - New Grad'],
    );

    // The 45-day-old one is still delivered, just quietly — nothing is dropped.
    assert.equal(r.backlog, 1);
    assert.equal(telegram.sent.digests.length, 1);
    assert.equal(telegram.sent.digests[0].items.length, 1);
    assert.equal(telegram.sent.digests[0].opts.silent, true);
  });

  test('a coarse age estimate outranks a null postedAt when splitting push vs digest', async () => {
    // Workday reports postedAt as null by design, so without consulting ageDays
    // a month-old posting reads as "publish time unknown" and fails open into
    // an instant push — exactly the distrust-building alert we removed.
    const wd = (title, ageDays) => {
      const p = makePosting({
        ats: 'workday', tenant: 'acme', company: 'Acme', title,
        location: 'Austin, TX', url: `https://x/${title}`, rawId: title,
      });
      p.ageDays = ageDays;
      return p;
    };
    store.registerSource('workday:acme:NewGrad', 'workday', 'acme', 1);
    const target = { ats: 'workday', tenant: 'acme', site: 'NewGrad', name: 'Acme', lane: 'fast', tier: 1 };
    const full = { fullyEnumerated: true };

    await build([wd('seed', 0)], full)(target);
    const old = wd('Associate Product Manager', 30);
    assert.equal(old.postedAt, null, 'precondition: Workday exposes no real timestamp');

    const r = await build([wd('seed', 0), old], full)(target);

    assert.equal(r.count, 0, 'a 30-day-old posting must not buzz the phone');
    assert.equal(r.backlog, 1);
    assert.equal(telegram.sent.postings.length, 0);
  });

  test('months-old postings are digested, not pushed as urgent', async () => {
    await build([job('seed')])(FAST);

    // Reproduces the production failure: rotating pagination windows surfaced
    // postings 98-193 days old as brand new, and they fired instant pushes.
    const ancient = job('Applied AI Engineer, New Grad', { postedAt: Date.now() - 193 * DAY });
    const alsoOld = job('Associate Business Operations Analyst', { postedAt: Date.now() - 98 * DAY });
    const genuinelyNew = job('Product Manager, Growth - New Grad', { postedAt: Date.now() - 60_000 });
    const run = build([job('seed'), ancient, alsoOld, genuinelyNew]);

    const r = await run(FAST);

    assert.equal(r.count, 1, 'only the fresh posting is urgent');
    assert.equal(r.backlog, 2);
    assert.equal(telegram.sent.postings.length, 1);
    assert.equal(telegram.sent.postings[0].posting.title, 'Product Manager, Growth - New Grad');

    // Nothing is lost — the old ones still arrive, just quietly.
    assert.equal(telegram.sent.digests.length, 1);
    assert.equal(telegram.sent.digests[0].items.length, 2);
    assert.equal(telegram.sent.digests[0].opts.silent, true);
  });

  test('one company cannot take over the phone in a single poll', async () => {
    // Hippocratic AI posts "Agent Deployment Architect" once per city and Axon
    // does the same with "... - <city>", so a single employer can produce a
    // run of near-identical pushes. The overflow is digested, never dropped.
    await build([job('seed')])(FAST);

    const many = [
      job('seed'),
      ...Array.from({ length: 6 }, (_, i) =>
        job(`Forward Deployed Engineer, New Grad (City ${i})`, { rawId: `hip-${i}` }),
      ),
    ];

    const r = await build(many)(FAST);

    assert.equal(r.outcome, 'alerted');
    assert.equal(telegram.sent.postings.length, 3, 'capped at maxPushesPerCompany');
    assert.equal(r.capped, 3);
    assert.equal(telegram.sent.digests.length, 1, 'the rest arrive quietly');
    assert.equal(telegram.sent.digests[0].items.length, 3);
    assert.equal(store.trackedCount(), 6, 'all six remain visible in the tracker');
  });

  test('the cap is per company, so different employers are unaffected', async () => {
    await build([job('seed')])(FAST);

    const mk = (company, i) =>
      makePosting({
        ats: 'greenhouse', tenant: 'acme', company,
        title: 'Product Manager, Growth - New Grad', location: 'Austin, TX',
        url: `https://x/${company}${i}`, rawId: `${company}-${i}`,
      });

    const r = await build([job('seed'), mk('Alpha', 1), mk('Beta', 1), mk('Gamma', 1), mk('Delta', 1)])(FAST);

    assert.equal(telegram.sent.postings.length, 4, 'four employers, four pushes');
    assert.equal(r.capped, 0);
  });

  test('a job already caught on its board is not re-alerted when the aggregator lists it', async () => {
    // The Robinhood duplicate: pushed from Greenhouse at 8:00, then sent AGAIN
    // as a digest at 11:00 because SimplifyJobs carried a different fingerprint.
    // With canonical identity the aggregator row IS the Greenhouse row.
    const direct = makePosting({
      ats: 'greenhouse', tenant: 'robinhood', company: 'Robinhood',
      title: 'Associate Product Manager (New Grad)', location: 'Menlo Park, CA',
      url: 'https://boards.greenhouse.io/robinhood/jobs/8199973', rawId: '8199973',
    });
    store.registerSource('greenhouse:robinhood', 'greenhouse', 'robinhood', 1);
    const rh = { ats: 'greenhouse', tenant: 'robinhood', name: 'Robinhood', lane: 'fast', tier: 1 };
    await build([job('seed')])(rh);
    await build([job('seed'), direct])(rh); // pushed once here

    // Same req arriving via the aggregator, identity already resolved.
    const viaAggregator = makePosting({
      ats: 'greenhouse', tenant: 'robinhood', company: 'Robinhood',
      title: 'Associate Product Manager New Grad', location: 'Menlo Park, CA · NYC',
      url: 'https://boards.greenhouse.io/robinhood/jobs/8199973', rawId: '8199973',
    });
    await build([job('seed')])(SLOW);
    const r = await build([job('seed'), viaAggregator])(SLOW);

    assert.equal(r.outcome, 'no-new', 'the aggregator copy is recognised as already seen');
    assert.equal(telegram.sent.digests.length, 0, 'and nothing is sent a second time');
  });

  test('a posting with no publish time still pushes (fail open)', async () => {
    await build([job('seed')])(FAST);
    const undated = job('Associate Product Manager'); // postedAt is null
    const run = build([job('seed'), undated]);

    const r = await run(FAST);

    assert.equal(r.count, 1, 'unknown age must not be treated as stale');
    assert.equal(telegram.sent.postings.length, 1);
  });

  test('the slow lane tolerates a much larger batch before flooding', async () => {
    await build([job('seed')])(SLOW);
    // 198 new aggregator postings in one poll happened in production; at the
    // fast-lane threshold of 25 that would have been suppressed entirely.
    //
    // Titles are suffixed "Team N" rather than a bare "N": a trailing digit
    // makes "Data Scientist 5" a numeric seniority ladder, which the taxonomy
    // now correctly excludes, and this case is about batch size not seniority.
    const many = [job('seed'), ...Array.from({ length: 198 }, (_, i) => job(`Data Scientist, Team ${i} - New Grad`))];

    const r = await build(many)(SLOW);

    assert.equal(r.outcome, 'digest');
    assert.equal(r.count, 198, 'delivered as a digest rather than flood-suppressed');
    assert.equal(telegram.sent.notices.length, 0, 'no flood notice');
  });

  test('slow lane batches into a digest rather than instant pushes', async () => {
    await build([job('seed')])(SLOW);

    const items = [
      job('seed'),
      job('Data Scientist, University Graduate'),
      job('Forward Deployed Engineer, New Grad'),
      job('Associate Product Manager'),
    ];
    const run = build(items);

    const r = await run(SLOW);

    assert.equal(r.outcome, 'digest');
    assert.equal(telegram.sent.postings.length, 0, 'aggregator hits must not push individually');
    assert.equal(telegram.sent.digests.length, 1);
    assert.equal(telegram.sent.digests[0].items.length, 3);
  });

  test('a Telegram failure leaves the posting un-notified so it can retry', async () => {
    await build([job('seed')])(FAST);

    telegram = fakeTelegram();
    telegram.sendPosting = async () => {
      throw new Error('network down');
    };
    const { processTarget } = createPipeline({
      store, http: {}, filter, telegram, settings, logger: quiet,
      resolveAdapter: () => fakeAdapter([job('seed'), job('Product Manager, Payments - New Grad')]),
    });

    await processTarget(FAST);

    const row = store.db
      .prepare('SELECT notified FROM seen WHERE title = ?')
      .get('Product Manager, Payments - New Grad');
    assert.equal(row.notified, 0, 'must stay un-notified after a delivery failure');
    assert.equal(store.alertsSince(0).length, 0, 'no alert should be recorded');
  });

  test('the retry sweep re-delivers a posting a Telegram outage dropped', async () => {
    await build([job('seed')])(FAST);

    // First attempt: Telegram is down.
    const down = fakeTelegram();
    down.sendPosting = async () => {
      throw new Error('network down');
    };
    const first = createPipeline({
      store, http: {}, filter, telegram: down, settings, logger: quiet,
      resolveAdapter: () => fakeAdapter([job('seed'), job('Product Manager, Payments - New Grad')]),
    });
    await first.processTarget(FAST);
    assert.equal(store.alertsSince(0).length, 0);

    // A later poll can't rediscover it — the row is already "seen".
    const rediscover = build([job('seed'), job('Product Manager, Payments - New Grad')]);
    assert.equal((await rediscover(FAST)).outcome, 'no-new');

    // The sweep is the only thing that can recover it.
    const second = buildFull([]);
    const sent = await second.retryPending();

    assert.equal(sent, 1);
    assert.equal(telegram.sent.postings.length, 1);
    assert.equal(telegram.sent.postings[0].posting.title, 'Product Manager, Payments - New Grad');
    assert.equal(
      store.db.prepare('SELECT notified FROM seen WHERE title = ?').get('Product Manager, Payments - New Grad')
        .notified,
      1,
    );
  });

  test('the retry sweep is a no-op when nothing is pending', async () => {
    await build([job('Product Manager, Growth - New Grad')])(FAST);
    assert.equal(await buildFull([]).retryPending(), 0);
  });

  test('a 304 short-circuits without touching postings', async () => {
    await build([job('seed')])(FAST);
    const run = build([], { notModified: true });

    const r = await run(FAST);

    assert.equal(r.outcome, 'not-modified');
    assert.equal(telegram.sent.postings.length, 0);
  });

  test('repeated hard 4xx failures disable the source', async () => {
    const err = new HttpError('HTTP 404', { status: 404, retryable: false });
    const run = build([], { throws: err });

    for (let i = 0; i < 6; i++) {
      await assert.rejects(() => run(FAST));
    }

    assert.equal(store.getSource('greenhouse:acme').disabled, 1);
  });
});
