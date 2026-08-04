/**
 * Poll scheduler.
 *
 * Deliberately an in-process loop rather than cron. Cron platforms cap out at a
 * 1-minute (Cloudflare) or 5-minute (GitHub Actions) granularity, and GitHub
 * adds 5-30 minutes of queue drift that lands worst at :00 and :30 — precisely
 * when job feeds update. An in-process loop gives an honest 60s cadence, keeps
 * the ETag cache warm between polls, and lets each source back off on its own.
 *
 * One shared timer drives every source rather than one timer per source, so the
 * design scales to thousands of targets without thousands of live handles.
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class Scheduler {
  /**
   * @param {object} opts
   * @param {(target:object)=>Promise<void>} opts.poll  Work function per source.
   * @param {number} opts.maxConcurrent  Global in-flight poll cap.
   */
  constructor({ poll, maxConcurrent = 12, tickMs = 1000, logger = console }) {
    this.poll = poll;
    this.maxConcurrent = maxConcurrent;
    this.tickMs = tickMs;
    this.log = logger;
    /** @type {Array<{target:object, intervalMs:number, nextRunAt:number, failures:number, inFlight:boolean}>} */
    this.entries = [];
    this.running = false;
    this.inFlight = 0;
  }

  /**
   * Register a source. The initial run time is spread pseudo-randomly across
   * the first interval so that N boards on the same host don't all fire on the
   * same second — a self-inflicted thundering herd is the fastest way to get
   * rate-limited.
   */
  add(target, intervalMs, id = null) {
    this.entries.push({
      id: id ?? `${target.ats}:${target.tenant}`,
      target,
      intervalMs,
      nextRunAt: Date.now() + Math.random() * Math.min(intervalMs, 60_000),
      failures: 0,
      inFlight: false,
    });
  }

  /**
   * Stop polling a source.
   *
   * Needed because disabling a source only writes to the database, and the
   * scheduler's list lives in memory. Without this, a dead board (404 slug from
   * a stale aggregator entry) is polled forever and re-runs the disable path on
   * every backoff cycle — observed in production as the same seven boards being
   * "disabled" every ten minutes.
   *
   * @returns {boolean} whether an entry was actually removed
   */
  remove(id) {
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    return this.entries.length !== before;
  }

  get size() {
    return this.entries.length;
  }

  /** Exponential backoff on consecutive failures, capped at 30 minutes. */
  #reschedule(entry, failed) {
    if (failed) {
      entry.failures++;
      const backoff = Math.min(entry.intervalMs * 2 ** Math.min(entry.failures, 5), 30 * 60_000);
      entry.nextRunAt = Date.now() + backoff + Math.random() * 5000;
    } else {
      entry.failures = 0;
      // Jitter every cycle, not just the first, so schedules don't re-converge.
      entry.nextRunAt = Date.now() + entry.intervalMs + Math.random() * 0.1 * entry.intervalMs;
    }
  }

  async start() {
    this.running = true;
    this.log.info(`scheduler started with ${this.entries.length} sources`);

    while (this.running) {
      const now = Date.now();

      // Oldest-due first, so a backlog drains fairly instead of starving
      // whichever source happens to sit late in the array.
      const due = this.entries
        .filter((e) => !e.inFlight && e.nextRunAt <= now)
        .sort((a, b) => a.nextRunAt - b.nextRunAt);

      for (const entry of due) {
        if (this.inFlight >= this.maxConcurrent) break;
        entry.inFlight = true;
        this.inFlight++;

        // Intentionally not awaited: polls run concurrently up to the cap.
        this.poll(entry.target)
          .then(() => this.#reschedule(entry, false))
          .catch((err) => {
            this.#reschedule(entry, true);
            this.log.warn(`poll failed [${entry.target.name ?? entry.target.tenant}]: ${err.message}`);
          })
          .finally(() => {
            entry.inFlight = false;
            this.inFlight--;
          });
      }

      await sleep(this.tickMs);
    }
  }

  stop() {
    this.running = false;
  }

  /** Snapshot for the daily digest / debugging. */
  stats() {
    const now = Date.now();
    return {
      sources: this.entries.length,
      inFlight: this.inFlight,
      overdue: this.entries.filter((e) => e.nextRunAt < now - 5000).length,
      backedOff: this.entries.filter((e) => e.failures > 0).length,
    };
  }
}
