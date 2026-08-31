/**
 * The detection pipeline: poll -> set-diff -> age gate -> flood guard ->
 * classify -> deliver.
 *
 * Kept separate from the daemon wiring in index.js so the whole decision path
 * can be exercised in tests with fake adapters and a fake notifier. Every guard
 * in here exists because of a failure mode observed against real board data.
 */

import { HttpError } from './http.js';
import { adapterFor, sourceId } from './sources/index.js';

/** Max approximate age, in days, for a posting to still be alert-worthy. */
export const MAX_AGE_DAYS = 1;

export function createPipeline({
  store,
  http,
  filter,
  telegram,
  settings,
  logger = console,
  resolveAdapter = adapterFor,
}) {
  async function deliverInstant(posting, evaluation, detectedAt) {
    const latency = posting.postedAt ? detectedAt - posting.postedAt : null;
    try {
      await telegram.sendPosting({ posting, evaluation, detectedAt });
      store.markNotified(posting.fingerprint);
      store.recordAlert(posting.fingerprint, latency, 'instant');
      logger.hit?.(
        `${posting.company} — ${posting.title}` +
          (latency != null ? ` (posted ${Math.round(latency / 1000)}s ago)` : ''),
      );
    } catch (err) {
      // Leave notified=0 so a later run can retry rather than silently dropping
      // a posting because Telegram happened to be unreachable for one second.
      logger.error(`telegram delivery failed for ${posting.fingerprint}: ${err.message}`);
    }
  }

  /**
   * Re-send matched postings whose delivery previously failed.
   *
   * Without this, a few seconds of Telegram unavailability would permanently
   * lose a posting: it is already recorded in `seen`, so set-difference will
   * never surface it again.
   *
   * @returns {Promise<number>} how many were successfully delivered
   */
  async function retryPending() {
    const rows = store.pendingNotifications();
    if (!rows.length) return 0;

    let sent = 0;
    for (const row of rows) {
      const posting = {
        ats: row.ats,
        tenant: row.tenant,
        company: row.company,
        title: row.title,
        location: row.location,
        url: row.url,
        applyUrl: row.url,
        postedAt: row.posted_at,
        fingerprint: row.fingerprint,
      };
      const labels = row.matched ? row.matched.split(',') : [];
      try {
        await telegram.sendPosting({
          posting,
          evaluation: { labels, newGrad: false },
          detectedAt: row.first_seen_at,
        });
        store.markNotified(row.fingerprint);
        store.recordAlert(
          row.fingerprint,
          row.posted_at ? row.first_seen_at - row.posted_at : null,
          'instant',
        );
        sent++;
      } catch (err) {
        // Still down — leave it pending and stop hammering.
        logger.warn(`retry still failing for ${row.fingerprint}: ${err.message}`);
        break;
      }
    }
    if (sent) logger.info(`retry sweep delivered ${sent} previously-failed alert(s)`);
    return sent;
  }

  async function processTarget(target) {
    const id = sourceId(target);
    const adapter = resolveAdapter(target.ats);
    const firstRun = store.isFirstRun(id);

    store.noteAttempt(id);

    let result;
    try {
      result = await adapter.fetchPostings(target, http);
    } catch (err) {
      store.noteFailure(id, err.message);
      // A non-retryable 4xx means the slug is wrong or the board is gone.
      // Re-polling it forever is pure noise and wasted request budget.
      if (err instanceof HttpError && !err.retryable && err.status >= 400 && err.status < 500) {
        if ((store.getSource(id)?.consecutive_failures ?? 0) >= 5) {
          store.disableSource(id, `HTTP ${err.status}`);
          logger.warn(`disabled ${id} after repeated HTTP ${err.status}`);
        }
      }
      throw err;
    }

    const detectedAt = Date.now();

    if (result.notModified) {
      store.noteSuccess(id, store.getSource(id)?.last_count ?? 0);
      return { outcome: 'not-modified' };
    }

    const { postings } = result;
    store.noteSuccess(id, postings.length);
    if (!postings.length) return { outcome: 'empty' };

    const fresh = store.partitionNew(postings);
    if (!fresh.length) return { outcome: 'no-new' };

    // --- Cold start -----------------------------------------------------------
    // Seed silently. Otherwise adding one company to targets.yml would fire
    // hundreds of alerts for postings that are months old.
    if (firstRun) {
      store.recordSeen(postings, { notified: true, lane: target.lane });
      logger.info(`seeded ${id} with ${postings.length} postings (no alerts)`);
      return { outcome: 'seeded', count: postings.length };
    }

    // --- Age gate -------------------------------------------------------------
    // Workday can only expose a rotating slice of a large board (it reports
    // total=2000 while capping limit=20), so set-difference alone reports
    // months-old postings as new on every poll. Adapters that can estimate age
    // let us drop that churn without alerting.
    //
    // This is the one place the system fails CLOSED, so it is applied as
    // narrowly as possible. When an adapter reports that it saw the entire
    // board there is no rotating slice and therefore no churn, so nothing is
    // dropped here — old postings are demoted to the digest further down
    // instead. That matters most after downtime: a posting published two days
    // into a laptop-sleep gap is not churn, it is exactly what we want, and the
    // gate would have discarded it in silence.
    //
    // A newest-first window carries the same guarantee as a full read: it is a
    // prefix of a date-sorted list, not a rotating slice, so a posting we have
    // not seen before is genuinely new to us rather than churn.
    const trustworthy = result.fullyEnumerated || result.dateOrdered;
    const alertable = [];
    const staleOnes = [];
    for (const posting of fresh) {
      const churnRisk = !trustworthy;
      if (churnRisk && posting.ageDays != null && posting.ageDays > MAX_AGE_DAYS) staleOnes.push(posting);
      else alertable.push(posting);
    }
    if (staleOnes.length) {
      store.recordSeen(staleOnes, { notified: true, lane: target.lane });
      logger.info(`${id}: ${staleOnes.length} stale postings recorded silently (rotation churn)`);
    }
    if (!alertable.length) return { outcome: 'all-stale', stale: staleOnes.length };

    // --- Classify -------------------------------------------------------------
    // Runs BEFORE the flood guard, because the guard needs to know how many
    // postings would actually be delivered. Classification is pure regex over
    // titles, so ordering it first costs nothing.
    const matches = [];
    const misses = [];
    for (const posting of alertable) {
      const evaluation = filter.evaluate(posting, { lane: target.lane });
      if (evaluation.match) matches.push({ posting, evaluation });
      else misses.push(posting);
    }
    if (misses.length) store.recordSeen(misses, { notified: true, lane: target.lane });
    if (!matches.length) return { outcome: 'no-match', considered: alertable.length };

    // --- Career-level gate ----------------------------------------------------
    // Role family decides whether a posting is interesting; career level decides
    // whether it can actually be applied for by someone leaving university.
    // Measured over 1,152 real alerts only 18% carried a new-grad label while
    // ~25% were confirmably senior, and most mid-level titles carry no rank word
    // at all — so family matching alone cannot separate them and every
    // unlabelled 5-year role was being pushed.
    //
    // Non-pushable levels are NOT dropped: they are recorded with their level
    // and appear in the dashboard, they simply never reach Telegram. They are
    // written with notified=1 because retryPending() looks for notified=0 and
    // would otherwise try to deliver them forever.
    const pushable = [];
    const dashboardOnly = [];
    for (const m of matches) (m.evaluation.pushable ? pushable : dashboardOnly).push(m);

    if (dashboardOnly.length) {
      store.recordSeen(
        dashboardOnly.map(({ posting, evaluation }) => ({
          ...posting,
          matched: evaluation.families,
          level: evaluation.level,
        })),
        { notified: true, lane: target.lane },
      );
      const byLevel = dashboardOnly.reduce((a, m) => {
        a[m.evaluation.level] = (a[m.evaluation.level] ?? 0) + 1;
        return a;
      }, {});
      logger.info(`${id}: ${dashboardOnly.length} match(es) held for dashboard ${JSON.stringify(byLevel)}`);
    }

    // --- Flood guard ----------------------------------------------------------
    // A board re-indexing or changing its id scheme looks exactly like hundreds
    // of new jobs. Never turn that into hundreds of pushes.
    //
    // Counted on PUSHABLE postings, not on everything new. The guard exists to
    // cap how many messages get sent, and since the career-level gate only ~a
    // quarter of matches can send one. Counting raw arrivals would suppress a
    // legitimate campus drop: an employer posting 30 new-grad reqs at once in
    // October is exactly the event this system exists to catch, and the old
    // count would have silenced all of it. Observed live on Applied Materials,
    // where 34 arrivals and 23 matches contained zero pushable postings.
    const floodLimit =
      target.lane === 'slow' ? settings.floodThresholdSlow ?? settings.floodThreshold : settings.floodThreshold;
    if (pushable.length > floodLimit) {
      store.recordSeen(
        pushable.map(({ posting, evaluation }) => ({
          ...posting,
          matched: evaluation.families,
          level: evaluation.level,
        })),
        { notified: true, lane: target.lane },
      );
      logger.warn(
        `flood guard: ${id} reported ${alertable.length} new postings (${pushable.length} pushable), suppressed`,
      );
      await telegram.sendNotice(
        `🌊 <b>Flood guard</b>
<code>${id}</code> produced ${pushable.length} pushable postings in one poll ` +
          `(threshold ${floodLimit}). Suppressed — likely a re-index, not real hiring.
` +
          `<b>${matches.length}</b> matched the filter and are waiting in the dashboard.`,
      );
      store.recordAlert(id, null, 'flood');
      return { outcome: 'flood', count: alertable.length, matched: matches.length, pushable: pushable.length };
    }

    if (!pushable.length) {
      return { outcome: 'dashboard-only', count: 0, dashboardOnly: dashboardOnly.length };
    }

    // Record before delivering, so a crash mid-send can't re-alert on restart.
    for (const { posting, evaluation } of pushable) {
      store.recordSeen([{ ...posting, matched: evaluation.families, level: evaluation.level }], {
        notified: false,
        lane: target.lane,
      });
    }

    if (target.lane === 'fast') {
      // Split on the posting's REAL publish time.
      //
      // Boards larger than our pagination window (SmartRecruiters tenants with
      // thousands of reqs, Workday) only ever show a rotating slice, so
      // set-difference surfaces long-published jobs as "new" whenever the slice
      // shifts. In production this fired instant pushes for postings 98, 158 and
      // 193 days old — which teaches you to distrust the alerts.
      //
      // Genuinely-old postings are demoted to a digest rather than dropped:
      // nothing is lost (consistent with "wide"), but only something actually
      // fresh is allowed to buzz the phone.
      const maxAlertAgeDays = settings.maxAlertAgeDays ?? 7;
      const cutoff = Date.now() - maxAlertAgeDays * 86_400_000;
      const urgent = [];
      const backlog = [];
      for (const m of pushable) {
        // A coarse age estimate is checked first and is authoritative when
        // present. Workday deliberately reports postedAt as null (its only date
        // is a string like "Posted 30+ Days Ago"), so without this a month-old
        // Workday posting would read as "publish time unknown" and get pushed.
        if (m.posting.ageDays != null) {
          if (m.posting.ageDays <= maxAlertAgeDays) urgent.push(m);
          else backlog.push(m);
          continue;
        }
        // Unknown publish time is treated as fresh — fail open.
        if (m.posting.postedAt == null || m.posting.postedAt >= cutoff) urgent.push(m);
        else backlog.push(m);
      }

      // --- Per-company push cap ------------------------------------------------
      // One employer opening a batch of near-identical reqs should not take over
      // the phone. Hippocratic AI posts "Agent Deployment Architect" once per
      // city (Philadelphia, Cleveland, Akron, York); Axon does the same with
      // "Software Technical Account Manager - <city>". A small AI-recruiting
      // startup produced 8 of the first 67 alerts, more than OpenAI and
      // Anthropic combined.
      //
      // Capping by company rather than collapsing similar titles is deliberate:
      // "Product Manager (Growth)" and "Product Manager (Platform)" are
      // genuinely different jobs, and any title-normalisation clever enough to
      // merge cities will eventually merge those too. The overflow is demoted to
      // the digest, never dropped — highest-scoring roles push first.
      const perCompany = settings.maxPushesPerCompany ?? 3;
      const pushed = new Map();
      const overflow = [];
      const ranked = [...urgent].sort(
        (a, b) => (b.evaluation?.score ?? 0) - (a.evaluation?.score ?? 0),
      );
      for (const m of ranked) {
        const key = (m.posting.company ?? '').toLowerCase();
        const n = pushed.get(key) ?? 0;
        if (n >= perCompany) overflow.push(m);
        else {
          pushed.set(key, n + 1);
          await deliverInstant(m.posting, m.evaluation, detectedAt);
        }
      }

      if (overflow.length) {
        const company = overflow[0].posting.company;
        await telegram.sendDigest(overflow, {
          heading: `${overflow.length} more from ${company}`,
          silent: true,
        });
        for (const { posting } of overflow) {
          store.markNotified(posting.fingerprint);
          store.recordAlert(posting.fingerprint, null, 'digest');
        }
        logger.info(`${id}: ${overflow.length} over the per-company cap, digested`);
      }

      if (backlog.length) {
        await telegram.sendDigest(backlog, {
          heading: `Older postings from ${target.name ?? target.tenant}`,
          silent: true,
        });
        for (const { posting } of backlog) {
          store.markNotified(posting.fingerprint);
          store.recordAlert(posting.fingerprint, null, 'digest');
        }
        logger.info(`${id}: ${backlog.length} stale match(es) digested instead of pushed`);
      }

      return {
        outcome: 'alerted',
        count: urgent.length - overflow.length,
        backlog: backlog.length,
        capped: overflow.length,
      };
    }

    // Slow lane: one batched digest. Aggregator postings are already 30+ minutes
    // stale by the time they are committed upstream, so instant delivery buys
    // nothing and only costs attention.
    //
    // A failed digest deliberately does NOT mark anything notified — the retry
    // sweep picks those rows up instead of losing them.
    await telegram.sendDigest(pushable, { heading: `New from ${target.name ?? target.ats}` });
    for (const { posting } of pushable) {
      store.markNotified(posting.fingerprint);
      store.recordAlert(
        posting.fingerprint,
        posting.postedAt ? detectedAt - posting.postedAt : null,
        'digest',
      );
    }
    logger.hit?.(`digest: ${pushable.length} from ${id}`);
    return { outcome: 'digest', count: pushable.length, dashboardOnly: dashboardOnly.length };
  }

  return { processTarget, retryPending };
}
