/**
 * Health monitoring.
 *
 * The failure mode that actually matters here is silent: if an ATS changes its
 * response shape, or a board slug goes stale, the adapter keeps returning zero
 * postings and the daemon cheerfully reports "no new jobs" forever. During
 * recruiting season that looks identical to a quiet morning, and you'd never
 * know until the season was over.
 *
 * So the system alarms on the ABSENCE of successful parses, not on errors.
 */

export class Health {
  constructor({ store, telegram, settings, scheduler, logger = console }) {
    this.store = store;
    this.telegram = telegram;
    this.settings = settings;
    this.scheduler = scheduler;
    this.log = logger;
    // One set per check. They used to share one, and checkDarkSources cleared
    // every id it did not recognise as dark — which included every empty-source
    // alarm, every five minutes. checkEmptySources then re-raised them on the
    // hour. Result: the same "12 sources returning nothing" message, every hour
    // on the hour, for two weeks. 340 messages.
    this.darkAlarmed = new Set();
    this.emptyAlarmed = new Set();
    this.timers = [];
  }

  start() {
    this.timers.push(setInterval(() => this.checkDarkSources().catch(() => {}), 5 * 60_000));
    // Hourly, not every 5 minutes: an empty board is a slow-burning problem,
    // and the alarm is deduplicated by id anyway.
    this.timers.push(setInterval(() => this.checkEmptySources().catch(() => {}), 60 * 60_000));
    this.timers.push(setInterval(() => this.maybeDailyDigest().catch(() => {}), 10 * 60_000));
  }

  stop() {
    for (const t of this.timers) clearInterval(t);
  }

  async checkDarkSources() {
    const dark = this.store.darkSources(this.settings.darkSourceMinutes);

    // Only alarm on sources that have failed repeatedly. A single blip inside
    // the window is normal and not worth waking anyone up for.
    const serious = dark.filter((d) => d.consecutive_failures >= 3);
    const fresh = serious.filter((d) => !this.darkAlarmed.has(d.id));

    // Clear alarms for sources that recovered.
    for (const id of [...this.darkAlarmed]) {
      if (!serious.some((d) => d.id === id)) this.darkAlarmed.delete(id);
    }

    if (!fresh.length) return;

    for (const d of fresh) this.darkAlarmed.add(d.id);

    const lines = fresh
      .slice(0, 15)
      .map((d) => `• <code>${d.id}</code> — ${d.consecutive_failures} fails — ${(d.last_error ?? '').slice(0, 70)}`);
    const more = fresh.length > 15 ? `\n…and ${fresh.length - 15} more` : '';

    await this.telegram.sendNotice(
      `⚠️ <b>${fresh.length} source(s) went dark</b>\n` +
        `No successful parse in ${this.settings.darkSourceMinutes}m:\n${lines.join('\n')}${more}`,
    );
    this.store.recordAlert('health', null, 'health');
  }

  /**
   * Alarm on sources that poll fine but return nothing.
   *
   * checkDarkSources keys on failure, which is precisely the signal a stale
   * board does not emit: it answers HTTP 200 with an empty list, so it stays
   * at zero consecutive failures and a fresh last_success_at forever. That is
   * how a decoy SmartRecruiters tenant occupied the "Visa" slot in the target
   * list while the real Visa board was never polled at all.
   *
   * A board with genuinely no openings trips this too. That is intended —
   * either way it is contributing no coverage and is worth knowing about.
   */
  async checkEmptySources() {
    const empty = this.store.emptySources(this.settings.emptySourceHours ?? 24);
    const fresh = empty.filter((d) => !this.emptyAlarmed.has(d.id));

    for (const id of [...this.emptyAlarmed]) {
      if (!empty.some((d) => d.id === id)) this.emptyAlarmed.delete(id);
    }
    if (!fresh.length) return;
    for (const d of fresh) this.emptyAlarmed.add(d.id);

    const lines = fresh
      .slice(0, 15)
      .map(
        (d) =>
          `• <code>${d.id}</code> — ` +
          (d.last_nonempty_at ? 'nothing returned in a while' : 'never returned a posting'),
      );
    const more = fresh.length > 15 ? `\n…and ${fresh.length - 15} more` : '';

    await this.telegram.sendNotice(
      `🕳 <b>${fresh.length} source(s) returning nothing</b>\n` +
        'They poll successfully but the board is empty — often a dead slug ' +
        `masking a real employer:\n${lines.join('\n')}${more}`,
    );
    this.store.recordAlert('health', null, 'health');
  }

  /** One summary per calendar day, so the system proves it is still alive. */
  async maybeDailyDigest() {
    const today = new Date().toISOString().slice(0, 10);
    if (this.store.getMeta('last_daily_digest') === today) return;

    // Send in the morning local time; skip until then.
    if (new Date().getHours() < 8) return;
    this.store.setMeta('last_daily_digest', today);

    const since = Date.now() - 24 * 3600_000;
    const alerts = this.store.alertsSince(since).filter((a) => a.kind !== 'health');
    const { samples: latencies } = this.store.latencyProfile(since);
    const counts = this.store.counts();
    const sched = this.scheduler?.stats() ?? {};

    const p50 = latencies.length ? latencies[Math.floor(latencies.length * 0.5)] : null;
    const p90 = latencies.length ? latencies[Math.floor(latencies.length * 0.9)] : null;
    const fmt = (ms) => (ms == null ? 'n/a' : ms < 90_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

    await this.telegram.sendNotice(
      `📊 <b>Daily radar report</b>\n` +
        `Alerts (24h): <b>${alerts.length}</b>\n` +
        `Detection latency: p50 ${fmt(p50)} · p90 ${fmt(p90)}\n` +
        `Sources: ${counts.sources} active, ${counts.disabled} disabled, ${sched.backedOff ?? 0} backing off\n` +
        `Postings tracked: ${counts.seen.toLocaleString()}`,
    );
  }
}
