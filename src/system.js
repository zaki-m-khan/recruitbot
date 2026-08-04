/**
 * Host and process vitals for the dashboard.
 *
 * This exists because `systemctl is-active` answers the wrong question. It
 * proves a process exists; it does not prove the radar is doing anything. The
 * failure mode that actually costs a job application is the silent one — the
 * daemon alive and polling into the void — which is why `pollFreshness` below
 * is the field worth looking at first, and everything else is context for it.
 *
 * Everything here is read from the kernel and the process itself. Nothing shells
 * out: the systemd unit runs with NoNewPrivileges and ProtectSystem=strict, and
 * a dashboard endpoint that spawns a subprocess per request is a liability on a
 * 1 GB box.
 */

import { hostname, platform, release, totalmem, freemem, loadavg, cpus, uptime as osUptime } from 'node:os';
import { statfs, readFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** meta keys — daemon restarts are counted by us, not read back from systemd. */
export const STARTS_KEY = 'daemon_starts';
export const STARTED_AT_KEY = 'daemon_started_at';

/**
 * Record that the daemon has booted. Called once from index.js.
 *
 * Counting starts ourselves rather than parsing `systemctl show -p NRestarts`
 * keeps this working when run outside systemd (locally, in Docker) and avoids
 * spawning a process. The count is cumulative across the life of the database,
 * so a jump in it between two glances at the dashboard means it crashed.
 */
export function noteDaemonStart(store) {
  const n = Number(store.getMeta(STARTS_KEY, '0')) + 1;
  store.setMeta(STARTS_KEY, n);
  store.setMeta(STARTED_AT_KEY, Date.now());
  return n;
}

/**
 * Memory actually available to the process.
 *
 * `os.freemem()` maps to MemFree on Linux, which excludes the page cache and so
 * reads as alarmingly low on a healthy box — a dashboard built on it would show
 * "95% used" permanently and train you to ignore it. MemAvailable is the kernel's
 * own estimate of what a new allocation could actually get.
 */
async function memory() {
  const total = totalmem();
  let available = freemem();
  let swapTotal = null;
  let swapFree = null;

  try {
    const info = await readFile('/proc/meminfo', 'utf8');
    const field = (name) => {
      const m = info.match(new RegExp(`^${name}:\\s+(\\d+) kB`, 'm'));
      return m ? Number(m[1]) * 1024 : null;
    };
    available = field('MemAvailable') ?? available;
    swapTotal = field('SwapTotal');
    swapFree = field('SwapFree');
  } catch {
    // Not Linux, or /proc is not mounted. os.freemem() is the best we have.
  }

  return {
    total,
    available,
    usedPct: total ? Math.round(((total - available) / total) * 100) : null,
    // install.sh adds swap on small instances specifically so a spike in JSON
    // parsing spills instead of getting the process OOM-killed, so whether it
    // is actually there is worth showing.
    swapTotal,
    swapUsed: swapTotal != null && swapFree != null ? swapTotal - swapFree : null,
  };
}

/** Free space on the filesystem holding the database. */
async function disk(dbPath) {
  try {
    const fs = await statfs(dirname(dbPath) || '.');
    const total = fs.blocks * fs.bsize;
    const free = fs.bavail * fs.bsize;
    return { total, free, usedPct: total ? Math.round(((total - free) / total) * 100) : null };
  } catch {
    // statfs is unavailable on some platforms; absence is reported, not faked.
    return null;
  }
}

/**
 * How long ago the most recent source last parsed successfully.
 *
 * The single most useful number on the page. Tier-1 boards poll every 60s, so
 * on a healthy system this is seconds. Minutes means something is wrong with
 * the network or with every adapter at once, and it means so regardless of what
 * `systemctl` thinks.
 */
function pollFreshness(store) {
  const row = store.newestSuccess();
  return {
    lastSuccessAt: row?.last_success_at ?? null,
    neverSucceeded: row?.never ?? 0,
  };
}

export async function systemStatus({ store, settings, scheduler = null }) {
  const started = Number(store.getMeta(STARTED_AT_KEY, '0')) || null;

  return {
    host: {
      hostname: hostname(),
      platform: `${platform()} ${release()}`,
      cpus: cpus().length,
      // Zeros on Windows — os.loadavg() is not implemented there.
      load: loadavg().map((n) => Math.round(n * 100) / 100),
      uptimeS: Math.round(osUptime()),
      memory: await memory(),
      disk: await disk(settings.dbPath ?? 'data/radar.db'),
    },
    process: {
      pid: process.pid,
      node: process.version,
      uptimeS: Math.round(process.uptime()),
      startedAt: started,
      starts: Number(store.getMeta(STARTS_KEY, '0')) || 0,
      rss: process.memoryUsage().rss,
      heapUsed: process.memoryUsage().heapUsed,
      // systemd sets both of these for units it manages. Their absence means
      // nothing is going to restart this process if it dies.
      supervised: Boolean(process.env.INVOCATION_ID || process.env.JOURNAL_STREAM),
      dryRun: Boolean(settings.dryRun),
    },
    polling: {
      ...pollFreshness(store),
      scheduler: scheduler?.stats() ?? null,
    },
    serverTime: Date.now(),
  };
}
