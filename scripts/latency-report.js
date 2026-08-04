/**
 * Detection latency report — the number that proves whether this system is
 * actually beating the lists it replaced.
 *
 * Latency = (moment we alerted) - (moment the ATS says the job went live).
 * Only sources that expose a real publish timestamp contribute; Workday is
 * excluded by construction because "Posted 30+ Days Ago" is not a timestamp.
 *
 * Usage: npm run latency [-- --days 7]
 */

import { loadSettings } from '../src/config.js';
import { Store } from '../src/store.js';

const argv = process.argv.slice(2);
const days = Number(argv[argv.indexOf('--days') + 1]) || 7;

const store = new Store(loadSettings().dbPath);
const since = Date.now() - days * 86_400_000;

const samples = store.latencySamples(since).sort((a, b) => a - b);
const alerts = store.alertsSince(since);

const fmt = (ms) => {
  if (ms == null) return 'n/a';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 90_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 5_400_000) return `${(ms / 60_000).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
};
const pct = (p) => (samples.length ? samples[Math.min(samples.length - 1, Math.floor(samples.length * p))] : null);

console.log(`\n=== job-radar latency, last ${days} day(s) ===\n`);

const byKind = alerts.reduce((a, x) => ((a[x.kind] = (a[x.kind] ?? 0) + 1), a), {});
console.log(`alerts sent: ${alerts.length}  ${JSON.stringify(byKind)}`);
console.log(`latency samples (postings with a real publish time): ${samples.length}\n`);

if (!samples.length) {
  console.log('No latency samples yet. Let the daemon run through a posting event first.');
  const c = store.counts();
  console.log(`\ntracked postings: ${c.seen}, active sources: ${c.sources}, disabled: ${c.disabled}`);
  store.close();
  process.exit(0);
}

for (const [label, p] of [['p50', 0.5], ['p75', 0.75], ['p90', 0.9], ['p99', 0.99]]) {
  console.log(`  ${label}  ${fmt(pct(p))}`);
}
console.log(`  min  ${fmt(samples[0])}`);
console.log(`  max  ${fmt(samples[samples.length - 1])}`);

// Bucket distribution — the shape matters more than the average here.
const buckets = [
  ['< 60s', 60_000],
  ['1-2 min', 120_000],
  ['2-5 min', 300_000],
  ['5-15 min', 900_000],
  ['15-60 min', 3_600_000],
  ['> 1 hour', Infinity],
];
console.log('\ndistribution:');
let prev = 0;
for (const [label, upper] of buckets) {
  const n = samples.filter((s) => s >= prev && s < upper).length;
  const bar = '█'.repeat(Math.round((40 * n) / samples.length));
  console.log(`  ${label.padEnd(10)} ${String(n).padStart(5)}  ${bar}`);
  prev = upper;
}

const within5 = samples.filter((s) => s <= 300_000).length;
console.log(
  `\n${within5}/${samples.length} (${((100 * within5) / samples.length).toFixed(1)}%) detected within 5 minutes.`,
);

store.close();
