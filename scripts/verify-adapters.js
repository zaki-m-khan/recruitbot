/**
 * Smoke-test every adapter against its real live endpoint.
 * Run: node --no-warnings=ExperimentalWarning scripts/verify-adapters.js
 */

import { HttpClient } from '../src/http.js';
import { Store } from '../src/store.js';
import { ADAPTERS } from '../src/sources/index.js';

const CASES = [
  { ats: 'greenhouse', tenant: 'anthropic', name: 'Anthropic' },
  { ats: 'lever', tenant: 'palantir', name: 'Palantir' },
  { ats: 'ashby', tenant: 'openai', name: 'OpenAI' },
  { ats: 'smartrecruiters', tenant: 'abbvie', name: 'AbbVie', maxPages: 1 },
  {
    ats: 'workday',
    tenant: 'nvidia',
    host: 'nvidia.wd5.myworkdayjobs.com',
    site: 'NVIDIAExternalCareerSite',
    name: 'NVIDIA',
    maxPages: 1,
  },
  { ats: 'amazon', tenant: 'amazon', name: 'Amazon', limit: 20 },
  {
    ats: 'eightfold',
    tenant: 'netflix',
    host: 'explore.jobs.netflix.net',
    domain: 'netflix.com',
    name: 'Netflix',
  },
  { ats: 'simplify', tenant: 'newgrad', name: 'SimplifyJobs' },
];

const store = new Store(':memory:');
const http = new HttpClient({ store, maxPerHost: 2 });

let failures = 0;

for (const target of CASES) {
  const label = `${target.ats}:${target.tenant}`;
  try {
    const t0 = Date.now();
    const { postings, notModified } = await ADAPTERS[target.ats].fetchPostings(target, http);
    const ms = Date.now() - t0;

    if (!postings.length) {
      console.log(`FAIL ${label.padEnd(26)} 0 postings (notModified=${notModified})`);
      failures++;
      continue;
    }

    const withDates = postings.filter((p) => p.postedAt).length;
    const newest = postings
      .filter((p) => p.postedAt)
      .sort((a, b) => b.postedAt - a.postedAt)[0];
    const uniq = new Set(postings.map((p) => p.fingerprint)).size;

    console.log(
      `OK   ${label.padEnd(26)} ${String(postings.length).padStart(5)} postings  ` +
        `${String(ms).padStart(5)}ms  dates=${withDates}/${postings.length}  uniqFP=${uniq}`,
    );
    console.log(
      `       newest: ${newest ? new Date(newest.postedAt).toISOString() : 'n/a'} | ` +
        `${postings[0].title.slice(0, 46)}`,
    );
    console.log(`       url:    ${postings[0].url}`);

    if (uniq !== postings.length) {
      console.log(`       WARN duplicate fingerprints (${postings.length - uniq})`);
      failures++;
    }
    if (!postings[0].url?.startsWith('http')) {
      console.log('       WARN malformed url');
      failures++;
    }

    // Second call must hit the ETag cache and short-circuit (where supported).
    const again = await ADAPTERS[target.ats].fetchPostings(target, http);
    console.log(`       revalidate: notModified=${again.notModified}`);
  } catch (err) {
    console.log(`FAIL ${label.padEnd(26)} ${err.message}`);
    failures++;
  }
}

console.log(failures ? `\n${failures} problem(s)` : '\nall adapters OK');
store.close();
process.exit(failures ? 1 : 0);
