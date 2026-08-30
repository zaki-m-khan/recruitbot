/**
 * Persistent state, backed by node:sqlite (built in as of Node 22.5 — no native
 * compilation, which keeps local Windows dev friction-free).
 *
 * Every SQLite call in the project lives in this file, so swapping to
 * better-sqlite3 later is a one-file change.
 *
 * The `seen` table is the heart of the system: new-posting detection is a
 * set-difference against it. Timestamps are deliberately NOT the primary
 * detector — Workday only exposes "Posted 30+ Days Ago", and boards
 * occasionally backfill or re-index.
 */

import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS seen (
  fingerprint   TEXT PRIMARY KEY,
  ats           TEXT NOT NULL,
  tenant        TEXT NOT NULL,
  company       TEXT,
  title         TEXT,
  location      TEXT,
  url           TEXT,
  posted_at     INTEGER,          -- epoch ms, null when the ATS doesn't expose it
  first_seen_at INTEGER NOT NULL, -- epoch ms we first observed it
  notified      INTEGER NOT NULL DEFAULT 0,
  lane          TEXT,             -- 'fast' | 'slow'
  matched       TEXT              -- comma-joined role families that matched
);
CREATE INDEX IF NOT EXISTS idx_seen_first_seen ON seen(first_seen_at);
CREATE INDEX IF NOT EXISTS idx_seen_source     ON seen(ats, tenant);

CREATE TABLE IF NOT EXISTS etags (
  key        TEXT PRIMARY KEY,
  etag       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sources (
  id                   TEXT PRIMARY KEY,   -- "greenhouse:anthropic"
  ats                  TEXT NOT NULL,
  tenant               TEXT NOT NULL,
  tier                 INTEGER NOT NULL DEFAULT 2,
  last_attempt_at      INTEGER,
  last_success_at      INTEGER,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  last_error           TEXT,
  last_count           INTEGER,
  -- Last time this source returned at least one posting. A board can answer
  -- HTTP 200 with an empty list indefinitely, and nothing else in this table
  -- tells that apart from a genuinely quiet week. See Store#emptySources.
  last_nonempty_at     INTEGER,
  disabled             INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alerts (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  fingerprint TEXT NOT NULL,
  sent_at     INTEGER NOT NULL,
  latency_ms  INTEGER,            -- detected_at - posted_at, null when unknown
  kind        TEXT NOT NULL       -- 'instant' | 'digest' | 'flood' | 'health'
);
CREATE INDEX IF NOT EXISTS idx_alerts_sent ON alerts(sent_at);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT
);

-- Application tracking, driven from the dashboard. Kept in its own table
-- rather than as columns on "seen" so that the detection path stays a pure
-- append-only log and user edits can never interfere with set-difference.
CREATE TABLE IF NOT EXISTS applications (
  fingerprint TEXT PRIMARY KEY,
  status      TEXT NOT NULL DEFAULT 'new',
  notes       TEXT,
  recruiter   TEXT,
  applied_at  INTEGER,
  updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_app_status ON applications(status);

-- Partial index: the tracker only ever lists postings that matched the
-- taxonomy, which is a tiny fraction of the ~50k rows in seen.
CREATE INDEX IF NOT EXISTS idx_seen_matched ON seen(first_seen_at) WHERE matched IS NOT NULL;
`;

/** Application pipeline stages, in order. Shared by the API and the UI. */
export const STATUSES = ['new', 'interested', 'applied', 'screen', 'interview', 'offer', 'rejected', 'skipped'];

/**
 * Ceiling for a latency sample to count as a detection measurement rather than
 * backfill. See latencyProfile().
 */
export const LATENCY_SAMPLE_MAX_MS = 60 * 60_000;

export class Store {
  constructor(dbPath = 'data/radar.db') {
    if (dbPath !== ':memory:') mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    // WAL keeps reads fast while the poller writes, and survives hard kills.
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this.#migrate();

    this.q = {
      getEtag: this.db.prepare('SELECT etag FROM etags WHERE key = ?'),
      setEtag: this.db.prepare(
        'INSERT INTO etags(key, etag, updated_at) VALUES(?, ?, ?) ' +
          'ON CONFLICT(key) DO UPDATE SET etag = excluded.etag, updated_at = excluded.updated_at',
      ),
      isSeen: this.db.prepare('SELECT 1 FROM seen WHERE fingerprint = ?'),
      insertSeen: this.db.prepare(
        `INSERT OR IGNORE INTO seen
         (fingerprint, ats, tenant, company, title, location, url, posted_at, first_seen_at, notified, lane, matched, level)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ),
      markNotified: this.db.prepare('UPDATE seen SET notified = 1 WHERE fingerprint = ?'),
      upsertSource: this.db.prepare(
        `INSERT INTO sources(id, ats, tenant, tier) VALUES(?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET tier = excluded.tier`,
      ),
      sourceAttempt: this.db.prepare('UPDATE sources SET last_attempt_at = ? WHERE id = ?'),
      sourceOk: this.db.prepare(
        `UPDATE sources SET last_success_at = ?, consecutive_failures = 0,
         last_error = NULL, last_count = ?,
         last_nonempty_at = CASE WHEN ? > 0 THEN ? ELSE last_nonempty_at END
         WHERE id = ?`,
      ),
      sourceFail: this.db.prepare(
        `UPDATE sources SET consecutive_failures = consecutive_failures + 1,
         last_error = ? WHERE id = ?`,
      ),
      disableSource: this.db.prepare('UPDATE sources SET disabled = 1, last_error = ? WHERE id = ?'),
      recordAlert: this.db.prepare(
        'INSERT INTO alerts(fingerprint, sent_at, latency_ms, kind) VALUES(?, ?, ?, ?)',
      ),
      getMeta: this.db.prepare('SELECT v FROM meta WHERE k = ?'),
      setMeta: this.db.prepare(
        'INSERT INTO meta(k, v) VALUES(?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v',
      ),
    };
  }

  /**
   * Additive schema migrations.
   *
   * node:sqlite has no "ADD COLUMN IF NOT EXISTS" and throws on a duplicate,
   * so the table shape is probed first. Existing rows are backfilled from
   * last_success_at where the source has been returning postings, so an
   * upgrade does not report every healthy board as newly empty.
   */
  #migrate() {
    const cols = this.db.prepare('PRAGMA table_info(sources)').all().map((c) => c.name);
    if (!cols.includes('last_nonempty_at')) {
      this.db.exec('ALTER TABLE sources ADD COLUMN last_nonempty_at INTEGER');
      this.db.exec('UPDATE sources SET last_nonempty_at = last_success_at WHERE last_count > 0');
    }

    // Career level (see level.js). Existing rows backfill as NULL, which reads
    // as "predates the classifier" — correct, and the dashboard shows them as
    // unclassified rather than guessing.
    const seenCols = this.db.prepare('PRAGMA table_info(seen)').all().map((c) => c.name);
    if (!seenCols.includes('level')) {
      this.db.exec('ALTER TABLE seen ADD COLUMN level TEXT');
    }
  }

  // --- ETag cache -----------------------------------------------------------

  getEtag(key) {
    return this.q.getEtag.get(key)?.etag ?? null;
  }

  setEtag(key, etag) {
    this.q.setEtag.run(key, etag, Date.now());
  }

  // --- Posting set-diff -----------------------------------------------------

  /** @returns {boolean} */
  isSeen(fingerprint) {
    return this.q.isSeen.get(fingerprint) !== undefined;
  }

  /**
   * Partition a freshly-fetched batch into postings we've never seen before and
   * ones we have. This is the core detector.
   * @param {import('./normalize.js').Posting[]} postings
   */
  partitionNew(postings) {
    const fresh = [];
    for (const p of postings) if (!this.isSeen(p.fingerprint)) fresh.push(p);
    return fresh;
  }

  /**
   * Record postings as seen. `notified` is 0 for anything we intend to alert on
   * (flipped to 1 once delivery succeeds) and 1 for silent seeding.
   */
  recordSeen(postings, { notified = false, lane = 'fast', matched = null } = {}) {
    const now = Date.now();
    const flag = notified ? 1 : 0;
    this.db.exec('BEGIN');
    try {
      for (const p of postings) {
        this.q.insertSeen.run(
          p.fingerprint,
          p.ats,
          p.tenant,
          p.company ?? null,
          p.title ?? null,
          p.location ?? null,
          p.url ?? null,
          p.postedAt ?? null,
          now,
          flag,
          lane,
          matched ?? (p.matched ? p.matched.join(',') : null),
          p.level ?? null,
        );
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  markNotified(fingerprint) {
    this.q.markNotified.run(fingerprint);
  }

  /**
   * Matched postings whose delivery never succeeded.
   *
   * A posting is written to `seen` before it is sent, so a crash or a Telegram
   * blip mid-send can't cause a re-alert storm on restart. The cost of that
   * ordering is that a failed send would otherwise be lost forever: the row is
   * already "seen", so set-difference will never surface it again. This query
   * is what makes the retry sweep possible.
   *
   * Bounded by age so a permanently-undeliverable posting eventually ages out
   * instead of being retried until the end of time.
   */
  pendingNotifications(maxAgeMs = 6 * 3600_000, limit = 50) {
    return this.db
      .prepare(
        `SELECT * FROM seen
         WHERE notified = 0 AND first_seen_at >= ?
         ORDER BY first_seen_at
         LIMIT ?`,
      )
      .all(Date.now() - maxAgeMs, limit);
  }

  // --- Source health --------------------------------------------------------

  registerSource(id, ats, tenant, tier) {
    this.q.upsertSource.run(id, ats, tenant, tier);
  }

  noteAttempt(id) {
    this.q.sourceAttempt.run(Date.now(), id);
  }

  getSource(id) {
    return this.db.prepare('SELECT * FROM sources WHERE id = ?').get(id) ?? null;
  }

  /**
   * True when this source has never produced a successful parse. Its first
   * batch must be seeded silently — otherwise adding one new company to
   * targets.yml would fire hundreds of alerts for postings that are months old.
   */
  isFirstRun(id) {
    return (this.getSource(id)?.last_success_at ?? null) === null;
  }

  noteSuccess(id, count) {
    const now = Date.now();
    this.q.sourceOk.run(now, count, count, now, id);
  }

  noteFailure(id, error) {
    this.q.sourceFail.run(String(error).slice(0, 300), id);
  }

  disableSource(id, reason) {
    this.q.disableSource.run(String(reason).slice(0, 300), id);
  }

  /**
   * Sources that have attempted recently but produced no successful parse within
   * the window. Silent failure is the top killer of systems like this — if an
   * ATS changes its response shape, the daemon otherwise reports "0 new" forever.
   */
  darkSources(minutes) {
    const cutoff = Date.now() - minutes * 60_000;
    return this.db
      .prepare(
        `SELECT id, ats, tenant, consecutive_failures, last_error, last_success_at
         FROM sources
         WHERE disabled = 0
           AND last_attempt_at IS NOT NULL
           AND (last_success_at IS NULL OR last_success_at < ?)
         ORDER BY consecutive_failures DESC`,
      )
      .all(cutoff);
  }

  enabledSources() {
    return this.db.prepare('SELECT * FROM sources WHERE disabled = 0').all();
  }

  // --- Alerts / reporting ---------------------------------------------------

  recordAlert(fingerprint, latencyMs, kind) {
    this.q.recordAlert.run(fingerprint, Date.now(), latencyMs ?? null, kind);
  }

  alertsSince(sinceMs) {
    return this.db.prepare('SELECT * FROM alerts WHERE sent_at >= ? ORDER BY sent_at').all(sinceMs);
  }

  /**
   * Samples for the detection-speed percentiles, and the count of what was
   * excluded.
   *
   * `latency_ms` is `detectedAt - postedAt`, which only measures OUR speed when
   * the posting was actually new when we first saw it. Three things produce a
   * huge value that says nothing about detection: a board newly added to
   * targets.yml, a rotating pagination window shifting, and aggregator lag.
   *
   * This is not hypothetical. The live database holds "latencies" of 70, 98,
   * 158, 193, 294, 348 and 4,324 days alongside the real ones of 31s, 46s and
   * 71s. Ungated, seven such rows drag p90 to 97 days and make a working system
   * look broken on its own dashboard.
   *
   * The cap is one hour because the slowest lane polls every five minutes:
   * nothing above that can be explained by our own cadence, so it is the
   * posting having pre-dated us rather than us being slow. Excluded rows are
   * counted, not silently dropped — a rising backfill count is itself a signal
   * that a board is churning.
   */
  latencyProfile(sinceMs, { maxMs = LATENCY_SAMPLE_MAX_MS } = {}) {
    const rows = this.db
      .prepare('SELECT latency_ms FROM alerts WHERE latency_ms IS NOT NULL AND sent_at >= ?')
      .all(sinceMs)
      .map((r) => r.latency_ms);
    const samples = rows.filter((ms) => ms <= maxMs).sort((a, b) => a - b);
    return { samples, backfilled: rows.length - samples.length };
  }

  /** Uncapped samples. Only for the offline latency report, which shows the tail. */
  latencySamples(sinceMs) {
    return this.db
      .prepare('SELECT latency_ms FROM alerts WHERE latency_ms IS NOT NULL AND sent_at >= ?')
      .all(sinceMs)
      .map((r) => r.latency_ms);
  }

  /**
   * Sources that poll successfully but have not returned a posting in a long
   * time — or ever.
   *
   * This is the failure health.js was always meant to catch and could not: a
   * stale board answers HTTP 200 with an empty list, so consecutive_failures
   * stays 0, last_success_at stays fresh, and it never looks dark. The
   * SmartRecruiters tenant "Visa" sat in the target list like this while the
   * real Visa board (Workday, 729 postings) went unpolled — the reason an
   * APM opening was missed entirely.
   */
  emptySources(hours = 24) {
    const cutoff = Date.now() - hours * 3_600_000;
    return this.db
      .prepare(
        `SELECT id, ats, tenant, last_count, last_success_at, last_nonempty_at
         FROM sources
         WHERE disabled = 0
           AND last_success_at IS NOT NULL
           AND last_success_at >= ?
           AND (last_nonempty_at IS NULL OR last_nonempty_at < ?)
         ORDER BY id`,
      )
      .all(cutoff, cutoff);
  }

  counts() {
    const one = (sql) => this.db.prepare(sql).get();
    return {
      seen: one('SELECT COUNT(*) AS n FROM seen').n,
      sources: one('SELECT COUNT(*) AS n FROM sources WHERE disabled = 0').n,
      disabled: one('SELECT COUNT(*) AS n FROM sources WHERE disabled = 1').n,
      alerts: one('SELECT COUNT(*) AS n FROM alerts').n,
    };
  }

  /**
   * The most recent successful parse across every enabled source, plus how many
   * have never managed one.
   *
   * Aggregated in SQL rather than by loading sourceHealth() and reducing in JS,
   * because this is polled by the dashboard every 20 seconds and there are ~420
   * source rows.
   */
  newestSuccess() {
    return this.db
      .prepare(
        `SELECT MAX(last_success_at) AS last_success_at,
                SUM(CASE WHEN last_success_at IS NULL THEN 1 ELSE 0 END) AS never
         FROM sources WHERE disabled = 0`,
      )
      .get();
  }

  // --- Dashboard queries ----------------------------------------------------

  /**
   * Matched postings joined with their application status, newest first.
   * This is the tracker view — only postings that passed the filter appear,
   * never the ~50k that were recorded purely for set-difference.
   */
  trackedPostings({ status = null, query = null, level = null, limit = 200, offset = 0 } = {}) {
    const where = ['s.matched IS NOT NULL'];
    const params = [];

    if (status === 'open') {
      // Everything still actionable.
      where.push("COALESCE(a.status,'new') NOT IN ('rejected','skipped')");
    } else if (status) {
      where.push("COALESCE(a.status,'new') = ?");
      params.push(status);
    }
    if (query) {
      where.push('(s.title LIKE ? OR s.company LIKE ?)');
      params.push(`%${query}%`, `%${query}%`);
    }
    if (level) {
      // Rows predating the classifier have level NULL; group them with unknown
      // so the tracker never hides anything behind a filter.
      if (level === 'unknown') where.push("COALESCE(s.level,'unknown') = 'unknown'");
      else {
        where.push('s.level = ?');
        params.push(level);
      }
    }

    params.push(limit, offset);
    return this.db
      .prepare(
        `SELECT s.fingerprint, s.company, s.title, s.location, s.url, s.ats,
                s.posted_at, s.first_seen_at, s.matched, s.lane,
                COALESCE(s.level, 'unknown') AS level,
                COALESCE(a.status,'new') AS status, a.notes, a.recruiter, a.applied_at
         FROM seen s LEFT JOIN applications a ON a.fingerprint = s.fingerprint
         WHERE ${where.join(' AND ')}
         ORDER BY s.first_seen_at DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);
  }

  trackedCount(status = null) {
    if (status === 'open') {
      return this.db
        .prepare(
          `SELECT COUNT(*) n FROM seen s LEFT JOIN applications a ON a.fingerprint = s.fingerprint
           WHERE s.matched IS NOT NULL AND COALESCE(a.status,'new') NOT IN ('rejected','skipped')`,
        )
        .get().n;
    }
    if (status) {
      return this.db
        .prepare(
          `SELECT COUNT(*) n FROM seen s LEFT JOIN applications a ON a.fingerprint = s.fingerprint
           WHERE s.matched IS NOT NULL AND COALESCE(a.status,'new') = ?`,
        )
        .get(status).n;
    }
    return this.db.prepare('SELECT COUNT(*) n FROM seen WHERE matched IS NOT NULL').get().n;
  }

  /** Matched postings grouped by career level, for the dashboard. */
  levelBreakdown() {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(level,'unknown') AS level, COUNT(*) AS n
         FROM seen WHERE matched IS NOT NULL GROUP BY 1`,
      )
      .all();
    return Object.fromEntries(rows.map((r) => [r.level, r.n]));
  }

  statusBreakdown() {
    const rows = this.db
      .prepare(
        `SELECT COALESCE(a.status,'new') AS status, COUNT(*) AS n
         FROM seen s LEFT JOIN applications a ON a.fingerprint = s.fingerprint
         WHERE s.matched IS NOT NULL GROUP BY 1`,
      )
      .all();
    return Object.fromEntries(rows.map((r) => [r.status, r.n]));
  }

  setApplication(fingerprint, { status, notes, recruiter } = {}) {
    const existing = this.db
      .prepare('SELECT * FROM applications WHERE fingerprint = ?')
      .get(fingerprint) ?? { status: 'new', notes: null, recruiter: null, applied_at: null };

    const next = {
      status: status ?? existing.status,
      notes: notes !== undefined ? notes : existing.notes,
      recruiter: recruiter !== undefined ? recruiter : existing.recruiter,
      // Stamp the moment it first reaches "applied" and keep it thereafter.
      applied_at:
        existing.applied_at ?? (status === 'applied' ? Date.now() : null),
    };

    this.db
      .prepare(
        `INSERT INTO applications(fingerprint, status, notes, recruiter, applied_at, updated_at)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(fingerprint) DO UPDATE SET
           status = excluded.status, notes = excluded.notes,
           recruiter = excluded.recruiter, applied_at = excluded.applied_at,
           updated_at = excluded.updated_at`,
      )
      .run(fingerprint, next.status, next.notes, next.recruiter, next.applied_at, Date.now());

    return this.db.prepare('SELECT * FROM applications WHERE fingerprint = ?').get(fingerprint);
  }

  /** Per-source health + volume, for the dashboard table. */
  sourceHealth() {
    return this.db
      .prepare(
        `SELECT s.id, s.ats, s.tenant, s.tier, s.last_success_at, s.last_attempt_at,
                s.consecutive_failures, s.last_error, s.last_count, s.disabled,
                (SELECT COUNT(*) FROM seen WHERE ats = s.ats AND tenant = s.tenant) AS postings
         FROM sources s
         ORDER BY s.disabled, s.tier, s.consecutive_failures DESC, s.id`,
      )
      .all();
  }

  /** Alerts bucketed by day, for the activity chart. */
  alertsByDay(days = 14) {
    const since = Date.now() - days * 86_400_000;
    return this.db
      .prepare(
        `SELECT date(sent_at / 1000, 'unixepoch', 'localtime') AS day,
                COUNT(*) AS n
         FROM alerts WHERE sent_at >= ? AND kind IN ('instant','digest')
         GROUP BY day ORDER BY day`,
      )
      .all(since);
  }

  /** Matched-posting volume per role family. */
  familyBreakdown() {
    const rows = this.db
      .prepare("SELECT matched FROM seen WHERE matched IS NOT NULL AND matched <> ''")
      .all();
    const counts = {};
    for (const r of rows) {
      for (const f of r.matched.split(',')) {
        if (f) counts[f] = (counts[f] ?? 0) + 1;
      }
    }
    return counts;
  }

  getMeta(k, fallback = null) {
    return this.q.getMeta.get(k)?.v ?? fallback;
  }

  setMeta(k, v) {
    this.q.setMeta.run(k, String(v));
  }

  close() {
    this.db.close();
  }
}
