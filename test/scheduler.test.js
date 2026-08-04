/**
 * Scheduler tests, including the unschedule path.
 *
 * The removal case is here because of a bug seen in production: disabling a
 * dead board only wrote to the database, so the in-memory scheduler kept
 * polling it and re-ran the disable every backoff cycle.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Scheduler } from '../src/scheduler.js';

const quiet = { info() {}, warn() {}, error() {} };
const t = (tenant) => ({ ats: 'greenhouse', tenant, name: tenant });

describe('scheduler', () => {
  test('add registers sources and reports size', () => {
    const s = new Scheduler({ poll: async () => {}, logger: quiet });
    s.add(t('a'), 60_000, 'greenhouse:a');
    s.add(t('b'), 60_000, 'greenhouse:b');
    assert.equal(s.size, 2);
  });

  test('remove unschedules a source and is idempotent', () => {
    const s = new Scheduler({ poll: async () => {}, logger: quiet });
    s.add(t('a'), 60_000, 'greenhouse:a');
    s.add(t('b'), 60_000, 'greenhouse:b');

    assert.equal(s.remove('greenhouse:a'), true);
    assert.equal(s.size, 1);
    assert.equal(s.remove('greenhouse:a'), false, 'removing twice is a no-op');
    assert.equal(s.size, 1);
    assert.equal(s.entries[0].id, 'greenhouse:b');
  });

  test('add derives an id when none is supplied', () => {
    const s = new Scheduler({ poll: async () => {}, logger: quiet });
    s.add(t('acme'), 60_000);
    assert.equal(s.entries[0].id, 'greenhouse:acme');
    assert.equal(s.remove('greenhouse:acme'), true);
  });

  test('initial run times are jittered across the interval, not all at once', () => {
    const s = new Scheduler({ poll: async () => {}, logger: quiet });
    const now = Date.now();
    for (let i = 0; i < 50; i++) s.add(t(`c${i}`), 60_000, `greenhouse:c${i}`);

    const times = s.entries.map((e) => e.nextRunAt);
    assert.ok(Math.min(...times) >= now, 'never scheduled in the past');
    assert.ok(Math.max(...times) <= now + 60_000, 'within the first interval');
    // A thundering herd would collapse these into one or two distinct values.
    assert.ok(new Set(times).size > 25, 'start times must be spread out');
  });

  test('a removed source is not polled', async () => {
    const polled = [];
    const s = new Scheduler({
      poll: async (target) => {
        polled.push(target.tenant);
      },
      tickMs: 10,
      logger: quiet,
    });
    s.add(t('live'), 60_000, 'greenhouse:live');
    s.add(t('dead'), 60_000, 'greenhouse:dead');
    // Make both immediately due.
    for (const e of s.entries) e.nextRunAt = Date.now() - 1;

    s.remove('greenhouse:dead');

    const run = s.start();
    await new Promise((r) => setTimeout(r, 60));
    s.stop();
    await run;

    assert.ok(polled.includes('live'));
    assert.ok(!polled.includes('dead'), 'a removed source must never be polled');
  });
});
