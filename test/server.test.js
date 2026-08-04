/**
 * Dashboard API tests, run against a real listening server on an ephemeral port.
 */

import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';

import { Store } from '../src/store.js';
import { createDashboardServer } from '../src/server.js';
import { makePosting } from '../src/normalize.js';

const quiet = { info() {}, warn() {}, error() {} };

let store;
let dash;
let base;

const post = (title, company, matched) => {
  const p = makePosting({
    ats: 'greenhouse', tenant: 'acme', company, title,
    location: 'San Francisco, CA', url: `https://example.com/${encodeURIComponent(title)}`,
    postedAt: Date.now() - 60_000, rawId: title,
  });
  p.matched = matched;
  return p;
};

before(async () => {
  store = new Store(':memory:');
  store.registerSource('greenhouse:acme', 'greenhouse', 'acme', 1);
  store.noteSuccess('greenhouse:acme', 3);

  store.recordSeen(
    [post('Associate Product Manager', 'Anthropic', ['product']),
     post('Machine Learning Engineer, New Grad', 'OpenAI', ['ai_ml']),
     post('Deployment Strategist', 'Palantir', ['forward_deployed'])],
    { notified: true, lane: 'fast' },
  );
  // An unmatched posting must never appear in the tracker.
  store.recordSeen([makePosting({
    ats: 'greenhouse', tenant: 'acme', company: 'Acme',
    title: 'Warehouse Associate', url: 'https://x', rawId: 'wh',
  })], { notified: true, lane: 'fast' });

  dash = createDashboardServer({
    store,
    settings: { dashboardPort: 0, dashboardBind: '127.0.0.1', dashboardToken: '' },
    scheduler: { stats: () => ({ sources: 1 }) },
    logger: quiet,
  });
  await dash.listen();
  base = `http://127.0.0.1:${dash.server.address().port}`;
});

after(async () => {
  await dash.close();
  store.close();
});

const get = (p) => fetch(base + p).then(async (r) => ({ status: r.status, body: await r.json() }));

describe('dashboard api', () => {
  test('serves the HTML shell', async () => {
    const r = await fetch(base + '/');
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/html/);
    const html = await r.text();
    assert.match(html, /job-radar/);
    // The page must be fully self-contained — no external fetches.
    assert.ok(!/src="http/.test(html) && !/href="http.*\.css/.test(html));
  });

  test('stats reports counts and latency', async () => {
    const { status, body } = await get('/api/stats');
    assert.equal(status, 200);
    assert.equal(body.matched, 3, 'only matched postings count toward the tracker');
    assert.equal(body.postingsTracked, 4, 'all scanned postings counted separately');
    assert.equal(body.sourcesActive, 1);
    assert.deepEqual(body.families, { product: 1, ai_ml: 1, forward_deployed: 1 });
  });

  test('postings excludes unmatched rows', async () => {
    const { body } = await get('/api/postings');
    assert.equal(body.postings.length, 3);
    assert.ok(!body.postings.some((p) => p.title === 'Warehouse Associate'));
    assert.ok(body.postings.every((p) => p.status === 'new'));
  });

  test('search filters by company and title', async () => {
    assert.equal((await get('/api/postings?q=Palantir')).body.postings.length, 1);
    assert.equal((await get('/api/postings?q=Engineer')).body.postings.length, 1);
    assert.equal((await get('/api/postings?q=zzzz')).body.postings.length, 0);
  });

  test('marking applied persists and stamps a time', async () => {
    const fp = (await get('/api/postings?q=Palantir')).body.postings[0].fingerprint;

    const r = await fetch(`${base}/api/postings/${fp}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'applied', notes: 'referred by Sam', recruiter: 'jane@palantir.com' }),
    });
    assert.equal(r.status, 200);
    const { application } = await r.json();
    assert.equal(application.status, 'applied');
    assert.ok(application.applied_at > 0, 'applied_at is stamped');

    const row = (await get('/api/postings?q=Palantir')).body.postings[0];
    assert.equal(row.status, 'applied');
    assert.equal(row.notes, 'referred by Sam');
    assert.equal(row.recruiter, 'jane@palantir.com');

    const stats = (await get('/api/stats')).body;
    assert.equal(stats.statuses.applied, 1);
    assert.equal(stats.open, 3, 'applied is still an open thread until rejected');
  });

  test('the open filter hides rejected and skipped', async () => {
    const fp = (await get('/api/postings?q=Anthropic')).body.postings[0].fingerprint;
    await fetch(`${base}/api/postings/${fp}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'rejected' }),
    });
    const open = (await get('/api/postings?status=open')).body.postings;
    assert.equal(open.length, 2);
    assert.ok(!open.some((p) => p.company === 'Anthropic'));
  });

  test('rejects an unknown status', async () => {
    const fp = (await get('/api/postings?q=OpenAI')).body.postings[0].fingerprint;
    const r = await fetch(`${base}/api/postings/${fp}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'hired lol' }),
    });
    assert.equal(r.status, 400);
  });

  test('source health is exposed', async () => {
    const { body } = await get('/api/sources');
    assert.equal(body.sources.length, 1);
    assert.equal(body.sources[0].id, 'greenhouse:acme');
  });

  test('backfill is excluded from the latency percentiles but still counted', async () => {
    // The live database holds "latencies" of 98, 158, 193 and 4,324 days from
    // rotation churn and newly-added boards. Seven such rows dragged p90 to 97
    // days on a system that really detects in 31-110 seconds.
    store.recordAlert('aaaaaa01', 45_000, 'instant');
    store.recordAlert('aaaaaa02', 60_000, 'instant');
    store.recordAlert('aaaaaa03', 193 * 86_400_000, 'instant');
    try {
      const { body } = await get('/api/stats');
      assert.equal(body.latency.samples, 2, 'the 193-day row is not a detection measurement');
      assert.equal(body.latency.backfilled, 1);
      assert.ok(body.latency.p90 <= 60_000, `p90 was ${body.latency.p90}`);
    } finally {
      for (const fp of ['aaaaaa01', 'aaaaaa02', 'aaaaaa03']) {
        store.db.prepare('DELETE FROM alerts WHERE fingerprint = ?').run(fp);
      }
    }
  });

  test('system status reports host, process and polling freshness', async () => {
    const { status, body } = await get('/api/status');

    assert.equal(status, 200);
    assert.ok(body.host.hostname);
    assert.ok(body.host.memory.total > 0);
    assert.ok(body.host.uptimeS >= 0);
    assert.equal(body.process.pid, process.pid);
    assert.equal(body.process.node, process.version);

    // The field the whole endpoint exists for: a daemon can be "active" in
    // systemd while every adapter has been failing for an hour.
    assert.equal(typeof body.polling.lastSuccessAt, 'number');
    assert.equal(body.polling.neverSucceeded, 0);
    assert.equal(body.polling.scheduler.sources, 1);
  });

  test('memory reporting prefers available over free', async () => {
    // os.freemem() is MemFree on Linux, which excludes reclaimable page cache
    // and would show a healthy box as permanently ~95% used.
    const { body } = await get('/api/status');
    assert.ok(body.host.memory.available > 0);
    assert.ok(body.host.memory.available <= body.host.memory.total);
    assert.ok(body.host.memory.usedPct >= 0 && body.host.memory.usedPct <= 100);
  });

  test('a source that has never parsed is counted, not hidden', async () => {
    store.registerSource('lever:never', 'lever', 'never', 2);
    try {
      const { body } = await get('/api/status');
      assert.equal(body.polling.neverSucceeded, 1);
    } finally {
      store.disableSource('lever:never', 'test cleanup');
    }
  });

  test('unknown routes 404', async () => {
    assert.equal((await get('/api/nope')).status, 404);
  });
});

describe('dashboard security', () => {
  test('refuses to bind publicly without a token', () => {
    assert.throws(
      () => createDashboardServer({
        store,
        settings: { dashboardPort: 0, dashboardBind: '0.0.0.0', dashboardToken: '' },
        logger: quiet,
      }),
      /Refusing to bind/,
    );
  });

  test('enforces the token when one is set', async () => {
    const secured = createDashboardServer({
      store,
      settings: { dashboardPort: 0, dashboardBind: '127.0.0.1', dashboardToken: 'sekrit' },
      logger: quiet,
    });
    await secured.listen();
    const url = `http://127.0.0.1:${secured.server.address().port}/api/stats`;
    try {
      assert.equal((await fetch(url)).status, 401, 'no token rejected');
      assert.equal((await fetch(url, { headers: { 'X-Auth-Token': 'wrong' } })).status, 401);
      assert.equal((await fetch(url, { headers: { 'X-Auth-Token': 'sekrit' } })).status, 200);
      assert.equal((await fetch(url + '?token=sekrit')).status, 200, 'query token works for the browser');
    } finally {
      await secured.close();
    }
  });
});
