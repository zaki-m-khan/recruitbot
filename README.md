# job-radar

Sub-minute detection of new-grad job postings, pushed to Telegram.

Built for the 2027 new-grad cycle: product management/APM, AI/ML engineering,
data science, forward-deployed engineering, solutions engineering, and
strategy/BizOps.

---

## Why this exists

The usual advice is to watch curated lists. Measured against the real sources,
those lists cannot get you in first:

| Source | Update cadence | Measured |
|---|---|---|
| `SimplifyJobs/New-Grad-Positions` | ~30 min | median commit gap **29.7 min**; freshest *active* listing was **11.8 h old** |
| `apmlist.org` | hourly (self-reported) | no JSON API or RSS — data is embedded in a Next.js RSC payload |
| **Company ATS APIs** | **instant** | public JSON, no auth, updates the moment a recruiter hits publish |

Polling an aggregator faster than its own commit cadence buys nothing. So
job-radar polls **the company ATS boards directly** and keeps the aggregators
only as a safety net for employers not in the target list.

GitHub Actions is unusable for this: a 5-minute minimum plus 5–30 minutes of
documented queue drift, worst at `:00` and `:30` — exactly when feeds update.
That is why this is a long-running daemon with an in-process scheduler.

**Latency budget:** publish → API is ~instant · poll 0–60 s · classify + send
< 2 s · Telegram 1–3 s. Typically **30–90 seconds**, worst case ~2 minutes.

---

## Quick start

```bash
npm install
```

Create the Telegram bot:

1. Message [@BotFather](https://t.me/BotFather) and send `/newbot`.
2. Copy `.env.example` to `.env` and paste the token into `TELEGRAM_BOT_TOKEN`.
3. Send your new bot any message (e.g. "hi").

```bash
npm run test-notify
```

It prints your chat id if `TELEGRAM_CHAT_ID` is blank — put that in `.env` too,
then re-run. You should receive three messages: an instant alert, a digest, and
a notice.

Build the target list and seed:

```bash
npm run discover
```

```bash
npm run seed
```

`seed` is **required** before the first real run. It marks everything currently
posted as already-seen so the daemon doesn't fire ~50,000 alerts on startup. It
sends nothing.

Then start it:

```bash
npm start
```

---

## Dashboard

Telegram is the alert channel; the dashboard is the memory. It runs inside the
daemon on port **8787** and shows what the bot is actually doing, plus a tracker
for what you've applied to.

- **Stats** — open roles, total matched, alerts in 24h/7d, detection latency
  p50/p90, live vs disabled sources, total postings scanned
- **Alerts per day** for the last 14 days
- **Application tracker** — every matched posting with a status
  (`new → interested → applied → screen → interview → offer`, plus
  `rejected`/`skipped`), free-text notes, and a recruiter field for follow-ups.
  Filter by status, search by company or title, one-tap Apply link.
- **Source health** — every board, its tier, last successful poll, how many
  postings it has produced, and why anything is failing

Edits save on change, and the page auto-refreshes every 20s — except while a
field is focused, so it never overwrites something you're typing.

It binds to **loopback only** by default. Reach it over an SSH tunnel:

```bash
ssh -N -L 8787:localhost:8787 ubuntu@YOUR_SERVER
```

then open <http://localhost:8787>. To expose it directly instead, set
`DASHBOARD_BIND=0.0.0.0` **and** `DASHBOARD_TOKEN=<something long>` — the server
refuses to start bound publicly without a token, because otherwise your entire
job search is world-readable. With a token set, pass it as `?token=...` in the
URL. Locally, just run `npm start` and open <http://localhost:8787>.

Application state lives in its own `applications` table rather than as columns
on `seen`, so the detection path stays an append-only log and your edits can
never interfere with new-posting detection.

## Commands

| Command | What it does |
|---|---|
| `npm start` | Run the daemon |
| `npm run discover` | Rebuild `config/targets.yml` from the aggregator (add `--probe` to verify every board, `--top N` to change the tier-2 cap) |
| `npm run seed` | Mark all current postings as seen, silently. Safe to re-run |
| `npm run test-notify` | Verify Telegram end to end |
| `npm run latency` | Detection-latency percentiles and distribution |
| `npm run check-filter` | Filter assertions + what it does to 1,454 live titles |
| `npm run verify-adapters` | Smoke-test all six adapters against live endpoints |
| `npm test` | Pipeline behaviour tests (offline) |

Set `DRY_RUN=1` to run the full pipeline while logging alerts instead of
sending them.

---

## How targets are chosen

`npm run discover` mines the `url` field of the aggregator's ~17,800 listings.
Those URLs leak each employer's ATS tenant, which resolves **~2,559 company
boards** with no hand configuration:

```
https://job-boards.greenhouse.io/anthropic/jobs/510...  -> greenhouse:anthropic
https://jobs.lever.co/palantir/ac97...                  -> lever:palantir
https://jobs.ashbyhq.com/openai/8fb1...                 -> ashby:openai
https://nvidia.wd5.myworkdayjobs.com/NVIDIA.../job/...  -> workday:nvidia
```

Boards are then ranked by **how many of their listings match the role
taxonomy**, so polling slots go to employers who actually hire for these roles.

- **Tier 1** (60 s) — named companies from `TIER1_NAMES` in `scripts/discover.js`.
  Each is probed and dropped if it doesn't respond.
- **Tier 2** (5 min) — top-ranked boards on **ETag-capable ATSes only**.
- **Workday** is excluded from tier 2 on purpose. It has no ETag support, caps
  `limit` at 20, and needs up to 9 requests per poll. The ~1,278 discovered
  Workday boards would mean roughly 12 req/s against Akamai-protected hosts —
  a fast route to an IP ban. Those employers stay covered by the aggregator.

To pin a company permanently, add it to `config/targets.yml` with
`manual: true`; `discover` preserves those across regeneration.

---

## Tuning

All knobs live in `.env` (see `.env.example`). The one you're most likely to
touch is filtering, in `config/filters.yml`:

```yaml
mode: wide      # wide | balanced | tight
```

- `wide` — anything in a target family that isn't senior. High recall, you triage.
- `balanced` — same, but aggregator hits must carry a new-grad signal.
- `tight` — a new-grad signal is required everywhere.

Two things in that file are load-bearing and were derived from real data — read
the comments before editing:

1. **`manager` is deliberately absent from `seniority_exclude`.** 171 of the
   1,454 sampled titles contain `manager,` and many are exactly the target
   (`Product Manager, Safeguards Rare Harms`). Excluding that substring
   silently destroys the most important role family.
2. **No bare `strateg` pattern.** It matches `AWS Specialist Seller, Strategic
   Pursuits` and `Account Director, Strategic Banking`, which are sales roles.
   Every strategy pattern is anchored to an ops/product/corporate context.

Also worth knowing: Palantir's forward-deployed role is titled **"Deployment
Strategist"**, and OpenAI uses **"Deployed Product Manager"** and **"Applied AI
Architect"**. The taxonomy covers these; an intuition-built keyword list
wouldn't.

`npm run check-filter` re-runs 33 assertions covering all of the above.

---

## Deploying to a VPS

A laptop that sleeps is the failure mode this system exists to avoid, so the
real home for it is a always-on box. Any $4–6/mo Ubuntu VPS works (Hetzner CX22,
DigitalOcean, or the Oracle Cloud free tier).

From Windows, one command does everything:

```powershell
.\deploy\push.ps1 -Target root@YOUR_SERVER_IP
```

That packs the project (excluding `node_modules` and `data/`), copies it over
SSH, and runs [`deploy/install.sh`](deploy/install.sh) on the server, which:

1. installs Node 22.x if the box doesn't already have 22.5+ (required for the
   built-in `node:sqlite`),
2. creates an unprivileged `radar` service user,
3. installs production dependencies,
4. **seeds the database** — without this the first tick treats every open
   posting as new and fires tens of thousands of alerts,
5. installs and starts the [systemd unit](deploy/job-radar.service) with
   `Restart=always`.

It is idempotent. Re-running it after a code change redeploys and restarts, and
deliberately **preserves `data/`** on the server — wiping it would restart
seeding and make every open posting look new again.

Only manual step afterwards, so the daily digest lands in your morning:

```bash
sudo timedatectl set-timezone America/New_York
```

Then:

```bash
ssh root@YOUR_SERVER_IP 'journalctl -u job-radar -f'
```

The unit runs with `NoNewPrivileges`, `ProtectSystem=strict` and `ProtectHome`,
with write access limited to `/opt/job-radar/data`. `StartLimitIntervalSec=0`
disables systemd's default "give up after 5 restarts" rule, which would
otherwise leave the radar permanently dead after one transient crash loop.

---

## Operational notes

**Cold start.** The first poll of any source is seeded silently. This applies
per-source, so adding a company to `targets.yml` later won't flood you either.

**Flood guard.** More than `FLOOD_THRESHOLD` (default 25) new postings from one
source in one poll is a re-index, not real hiring. You get one summary message
instead of 25 pushes.

**Retry sweep.** Postings are written to `seen` *before* being sent, so a crash
mid-send can't cause a re-alert storm on restart. The cost of that ordering is
that a failed send would otherwise be lost forever — the row is already "seen",
so set-difference will never surface it again. A sweep every 2 minutes
re-delivers anything still un-notified, giving up after 6 hours.

**Dark-source alarm.** The failure that actually matters is silent: if an ATS
changes its response shape, the adapter returns zero postings forever and that
looks identical to a quiet morning. The daemon alarms on the *absence* of
successful parses (default 30 min), not on errors.

**Workday churn.** Workday reports `total: 2000` for nearly every query while
capping `limit` at 20, so which slice you see shifts between polls and
set-difference alone reports months-old jobs as new. Postings are therefore
age-gated on Workday's coarse `postedOn` label, and unparseable labels are
treated as old. This is a deliberate fail-closed exception — everywhere else the
system fails open, because a missed posting costs a job application while a
spurious alert costs three seconds.

**Politeness.** An IP ban would defeat the whole purpose. The client caps
concurrency per host, honours `429 Retry-After` with a host-wide cooldown,
backs off exponentially on 5xx, and jitters every schedule so boards on the same
host never fire in lockstep.

---

## One non-obvious implementation detail

Node's `fetch` (undici) injects `cache-control: no-cache` and `pragma: no-cache`
into every request. Lever and SmartRecruiters run Express, whose `fresh()` check
explicitly refuses to answer `304` when a request carries `no-cache`. With
undici's defaults, Lever returned a **full 5.8 MB uncompressed body on every
single poll** — and Lever doesn't gzip. Overriding those two headers in
`src/http.js` restores conditional GET: **5,829,231 bytes → 0**.

Five of six sources now revalidate at zero bytes. Don't remove that override.

---

## Before the season

Detection at 60 seconds is wasted if applying takes 20 minutes. Ahead of the
September/October peak: pre-create accounts on the Workday and Greenhouse
portals of your tier-1 targets, keep a tailored resume PDF plus standard answers
(work authorization, graduation date, location preferences) in one folder, and
have a "why this company" paragraph ready to adapt.
