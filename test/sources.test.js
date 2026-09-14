/**
 * Adapter, config-loading and classifier tests.
 *
 * Like the pipeline suite, every case here comes from something observed
 * against live board data rather than from imagination. They run offline
 * against a fake HTTP client.
 *
 * Run: npm test
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import * as workday from '../src/sources/workday.js';
import * as amazon from '../src/sources/amazon.js';
import * as eightfold from '../src/sources/eightfold.js';
import * as simplify from '../src/sources/simplify.js';
import { canonicalIdentity, fingerprint } from '../src/normalize.js';
import { loadTargets, loadEmployerExcludes, isExcludedEmployer } from '../src/config.js';
import { Filter } from '../src/filter.js';

/**
 * Fake Workday endpoint holding `size` postings, paginated 20 at a time.
 *
 * Mirrors three real quirks: `limit` is capped at 20 regardless of what is
 * asked for, only page 0 reports a truthful `total` (later pages report 0), and
 * an empty search returns the board newest-first.
 */
function fakeWorkday(size, { ageOf = (i) => i } = {}) {
  const calls = [];
  // Index 0 is the newest, matching the observed reverse-publication order.
  const all = Array.from({ length: size }, (_, i) => ({
    title: `Role ${i}`,
    externalPath: `/job/Role-${i}`,
    bulletFields: [`JR${i}`],
    locationsText: 'California - San Francisco',
    postedOn: ageOf(i) === 0 ? 'Posted Today' : `Posted ${ageOf(i)} Days Ago`,
  }));

  return {
    calls,
    async fetchJson(url, { body, etagKey = null } = {}) {
      calls.push({ searchText: body.searchText, offset: body.offset, etagKey });
      const page = all.slice(body.offset, body.offset + 20);
      return {
        status: 200,
        json: { jobPostings: page, total: body.offset === 0 ? all.length : 0 },
        notModified: false,
        ms: 1,
      };
    },
  };
}

const TARGET = { ats: 'workday', tenant: 'acme', site: 'NewGrad', host: 'acme.wd1.myworkdayjobs.com', name: 'Acme' };

describe('workday adapter', () => {
  test('a small board is enumerated in full, not keyword-searched', async () => {
    // Salesforce's Futureforce_NewGradRoles holds 36 postings. The three
    // default queries returned 34, 33 and 25 of them across 9 requests; an
    // empty search returns all 36 across 2. On a board that is already nothing
    // but new-grad roles, searching it can only subtract.
    const http = fakeWorkday(36);

    const res = await workday.fetchPostings(TARGET, http);

    assert.equal(res.postings.length, 36, 'every posting on the board is seen');
    assert.equal(res.fullyEnumerated, true);
    assert.equal(http.calls.length, 2, 'two requests for the whole board');
    assert.ok(
      http.calls.every((c) => c.searchText === ''),
      'no keyword search is issued for a board we can read in full',
    );
  });

  test('a large board reads the newest-first window and never keyword-searches', async () => {
    // Visa's board holds 731 reqs — 37 requests to enumerate. The old fallback
    // was a three-query keyword sweep, but searchText is a fuzzy ranker rather
    // than a filter ("product manager" matches 585 of Visa's 731, "new grad"
    // returns "Data Analyst"), so it yielded an arbitrary slice and a live
    // posting could sit outside every window we ever looked at.
    const http = fakeWorkday(731);

    const res = await workday.fetchPostings(TARGET, http);

    assert.equal(res.fullyEnumerated, false, 'we did not read the whole board');
    assert.equal(res.dateOrdered, true, 'but the window is a prefix, not a slice');
    assert.equal(http.calls.length, 3, 'three pages = the 60 newest');
    assert.ok(
      http.calls.every((c) => c.searchText === ''),
      'no keyword query is ever issued',
    );
    assert.deepEqual(
      http.calls.map((c) => c.offset),
      [0, 20, 40],
      'consecutive pages from the top of the list',
    );
  });

  test('the newest postings are the ones actually returned', async () => {
    // The whole strategy rests on this: anything published since the last poll
    // is at the top, so a 60-posting window is enough to detect it.
    const http = fakeWorkday(731, { ageOf: (i) => Math.floor(i / 10) });

    const { postings } = await workday.fetchPostings(TARGET, http);

    assert.equal(postings.length, 60);
    assert.equal(postings[0].title, 'Role 0');
    assert.ok(
      postings.every((p) => p.ageDays <= 6),
      'the window holds the freshest postings, not an arbitrary sample',
    );
  });

  test('the board-size probe is unconditional so a 304 cannot hide `total`', async () => {
    // `total` is the number the mode decision rests on, and it only arrives in
    // a real response body. If the probe could be answered 304 we would have no
    // basis to choose between enumerating and windowing.
    const http = fakeWorkday(731);

    await workday.fetchPostings(TARGET, http);

    assert.equal(http.calls[0].offset, 0);
    assert.equal(http.calls[0].searchText, '');
    assert.equal(http.calls[0].etagKey, null, 'the probe must not send If-None-Match');
    assert.ok(
      http.calls.slice(1).every((c) => typeof c.etagKey === 'string'),
      'every other page still revalidates',
    );
  });

  test('an unparseable postedOn is still reported as old', () => {
    // Deliberate fail-closed exception: on a board we can only see a slice of,
    // an unknown age is far more likely to be churn than a live posting.
    assert.equal(workday.parseAgeDays('Posted Today'), 0);
    assert.equal(workday.parseAgeDays('Posted Yesterday'), 1);
    assert.equal(workday.parseAgeDays('Posted 19 Days Ago'), 19);
    assert.equal(workday.parseAgeDays('Posted 30+ Days Ago'), 30);
    assert.equal(workday.parseAgeDays(''), 999);
    assert.equal(workday.parseAgeDays(undefined), 999);
  });
});

describe('amazon adapter', () => {
  const DAY = 86_400_000;
  const NOON = Date.parse('2026-08-04T12:00:00Z');

  test('relative update strings parse to an age', () => {
    assert.equal(amazon.parseUpdatedAge('less than a minute'), 0);
    assert.equal(amazon.parseUpdatedAge('4 minutes'), 4 * 60_000);
    assert.equal(amazon.parseUpdatedAge('about 1 hour'), 3_600_000);
    assert.equal(amazon.parseUpdatedAge('3 days'), 3 * DAY);
    assert.equal(amazon.parseUpdatedAge('about 2 months'), 2 * 30 * DAY);
    assert.equal(amazon.parseUpdatedAge('gibberish'), null);
    assert.equal(amazon.parseUpdatedAge(undefined), null);
  });

  test('a same-day posting gets a minute-accurate timestamp', () => {
    // posted_date is day-granular, which would report every same-day catch as
    // up to 24h slow and push it into the backfill bucket of the latency stats.
    // Note the double space Amazon actually emits.
    const at = amazon.publishedAt({ posted_date: 'August  4, 2026', updated_time: '10 minutes' }, NOON);
    assert.equal(at, NOON - 10 * 60_000);
  });

  test('an old posting edited minutes ago is NOT treated as new', () => {
    // updated_time tracks edits, not publication. Trusting it unconditionally
    // would fire an instant push for a months-old req a recruiter just touched.
    const at = amazon.publishedAt({ posted_date: 'March 2, 2026', updated_time: '5 minutes' }, NOON);
    assert.equal(at, Date.parse('March 2, 2026'), 'falls back to the posted date');
    assert.ok(at < NOON - 30 * DAY);
  });

  test('an unparseable date yields null rather than a guess', () => {
    assert.equal(amazon.publishedAt({ posted_date: '', updated_time: '5 minutes' }, NOON), null);
  });

  test('postings are keyed on the requisition number and interns are dropped', async () => {
    const http = {
      async fetchJson() {
        return {
          notModified: false,
          json: {
            jobs: [
              { title: 'Applied Scientist', id_icims: '10492181', job_path: '/en/jobs/10492181/applied-scientist',
                normalized_location: 'New York, New York, USA', posted_date: 'August  4, 2026', updated_time: '4 minutes' },
              { title: 'SDE Intern', id_icims: '999', job_path: '/en/jobs/999/x', is_intern: true,
                normalized_location: 'Seattle, Washington, USA', posted_date: 'August  4, 2026' },
            ],
          },
        };
      },
    };

    const { postings } = await amazon.fetchPostings({ ats: 'amazon', tenant: 'amazon', name: 'Amazon' }, http);

    assert.equal(postings.length, 1, 'the intern req is filtered on the explicit flag');
    assert.equal(postings[0].rawId, '10492181');
    assert.equal(postings[0].url, 'https://www.amazon.jobs/en/jobs/10492181/applied-scientist');
  });
});

describe('eightfold adapter', () => {
  const position = (over = {}) => ({
    id: 790298014263,
    name: 'AI Engineer',
    display_job_id: 'AJRT30201',
    locations: ['USA - Remote'],
    t_create: 1721692800,
    t_update: 1779148800,
    canonicalPositionUrl: 'https://explore.jobs.netflix.net/careers/job/790298014263',
    ...over,
  });

  const TARGET = {
    ats: 'eightfold', tenant: 'netflix', name: 'Netflix',
    host: 'explore.jobs.netflix.net', domain: 'netflix.com',
  };

  test('publication time comes from t_create, not t_update', async () => {
    // t_update moves on any edit; using it would misreport an edited two-year-old
    // req as brand new. Both are epoch SECONDS.
    const http = { async fetchJson() { return { notModified: false, json: { positions: [position()] } }; } };

    const { postings } = await eightfold.fetchPostings(TARGET, http);

    assert.equal(postings[0].postedAt, 1721692800 * 1000);
    assert.equal(postings[0].rawId, 'AJRT30201');
    assert.equal(postings[0].location, 'USA - Remote');
  });

  test('only one page is requested, because page 1 holds everything new', async () => {
    // num is hard-capped at 10 server-side, so a 480-position board would take
    // 48 sequential requests to enumerate and there is no ETag to soften it.
    const calls = [];
    const http = {
      async fetchJson(url) {
        calls.push(url);
        return { notModified: false, json: { positions: Array.from({ length: 10 }, (_, i) => position({ id: i, display_job_id: `J${i}` })) } };
      },
    };

    await eightfold.fetchPostings(TARGET, http);

    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('num=10'), 'asks for the cap, not more');
    assert.ok(calls[0].includes('sort_by=timestamp'));
    assert.ok(calls[0].includes('domain=netflix.com'));
  });

  test('a short page stops pagination even when more are allowed', async () => {
    let n = 0;
    const http = {
      async fetchJson() {
        n++;
        return { notModified: false, json: { positions: [position({ display_job_id: `J${n}` })] } };
      },
    };

    const { postings } = await eightfold.fetchPostings({ ...TARGET, maxPages: 3 }, http);

    assert.equal(n, 1);
    assert.equal(postings.length, 1);
  });
});

describe('cross-source identity', () => {
  test('an aggregator row for a Greenhouse job fingerprints like the Greenhouse adapter', () => {
    // Robinhood's APM (New Grad) was caught on the board at 8:00 AM and pushed;
    // SimplifyJobs listed the same req at 11:00 under its own id and it went out
    // again — reading as "three hours late" when it had been 27 seconds early.
    const direct = fingerprint('greenhouse', 'robinhood', '8199973');
    for (const url of [
      'https://boards.greenhouse.io/robinhood/jobs/8199973?t=gh_src=&gh_jid=8199973',
      'https://boards.greenhouse.io/robinhood/jobs/8199973',
      'https://job-boards.greenhouse.io/robinhood/jobs/8199973',
    ]) {
      const i = canonicalIdentity(url);
      assert.equal(fingerprint(i.ats, i.tenant, i.rawId), direct, url);
    }
  });

  test('every direct adapter\'s id scheme is recovered from its public URL', () => {
    assert.deepEqual(canonicalIdentity('https://jobs.lever.co/palantir/ac978161-6f46-4f6b-ad9e-a258e642751c'),
      { ats: 'lever', tenant: 'palantir', rawId: 'ac978161-6f46-4f6b-ad9e-a258e642751c' });
    assert.deepEqual(canonicalIdentity('https://jobs.ashbyhq.com/openai/8fb1615c-34bf-47c4-a1d1-b7b2f836bbd3'),
      { ats: 'ashby', tenant: 'openai', rawId: '8fb1615c-34bf-47c4-a1d1-b7b2f836bbd3' });
    assert.deepEqual(canonicalIdentity('https://jobs.smartrecruiters.com/Visa/744000133907678'),
      { ats: 'smartrecruiters', tenant: 'Visa', rawId: '744000133907678' });
  });

  test('the Workday posting-revision suffix is dropped to match bulletFields[0]', () => {
    // The URL says JR2017419-1; the adapter keys on JR2017419. Verified live.
    const i = canonicalIdentity(
      'https://nvidia.wd5.myworkdayjobs.com/en-US/NVIDIAExternalCareerSite/job/Applied-AI-Innovation-Engineer_JR2024203-1',
    );
    assert.deepEqual(i, { ats: 'workday', tenant: 'nvidia', rawId: 'JR2024203' });
  });

  test('an unrecognised careers site keeps the aggregator identity', () => {
    assert.equal(canonicalIdentity('https://careers.bcg.com/global/en/job/59068'), null);
    assert.equal(canonicalIdentity('not a url'), null);
  });

  test('the simplify adapter adopts the canonical identity when it can', async () => {
    const http = {
      async fetchJson() {
        return {
          notModified: false,
          json: [
            { id: 'sj-1', active: true, company_name: 'Robinhood', title: 'APM New Grad',
              url: 'https://boards.greenhouse.io/robinhood/jobs/8199973', locations: ['NYC'], date_posted: 1757865600 },
            { id: 'sj-2', active: true, company_name: 'BCG', title: 'FDE AI Scientist - Campus',
              url: 'https://careers.bcg.com/global/en/job/59068', locations: ['Boston'], date_posted: 1757865600 },
          ],
        };
      },
    };

    const { postings } = await simplify.fetchPostings({ ats: 'simplify', tenant: 'newgrad' }, http);

    assert.equal(postings[0].fingerprint, fingerprint('greenhouse', 'robinhood', '8199973'));
    assert.equal(postings[0].company, 'Robinhood', 'the aggregator\'s display name is kept');
    assert.equal(postings[1].ats, 'simplify', 'unknown sites fall back to the aggregator identity');
    assert.equal(postings[1].rawId, 'sj-2');
  });
});

describe('target loading', () => {
  test('the same Workday board spelled two ways is scheduled once', () => {
    // Both casings return HTTP 200 from the same NVIDIA board, and targets.yml
    // is generated, so this really did produce two scheduler slots polling one
    // Akamai-protected host.
    const dir = mkdtempSync(join(tmpdir(), 'radar-targets-'));
    const path = join(dir, 'targets.yml');
    writeFileSync(
      path,
      `targets:
  - name: NVIDIA
    ats: workday
    tenant: nvidia
    host: nvidia.wd5.myworkdayjobs.com
    site: NVIDIAExternalCareerSite
  - name: NVIDIA
    ats: workday
    tenant: nvidia
    host: nvidia.wd5.myworkdayjobs.com
    site: nvidiaexternalcareersite
  - name: Anthropic
    ats: greenhouse
    tenant: anthropic
`,
    );

    const { targets } = loadTargets(path);

    assert.equal(targets.length, 2);
    assert.equal(targets.filter((t) => t.ats === 'workday').length, 1);
    assert.equal(targets[0].site, 'NVIDIAExternalCareerSite', 'the first spelling wins');
  });

  test('excluded employers are dropped, by name or by tenant', () => {
    // The bar is a standing EY AI & Data offer, so same-tier professional
    // services firms are a lateral move — and they publish huge volumes of
    // near-miss titles that match the taxonomy perfectly.
    const dir = mkdtempSync(join(tmpdir(), 'radar-targets-'));
    const path = join(dir, 'targets.yml');
    const excl = join(dir, 'employers.yml');
    writeFileSync(
      path,
      `targets:
  - { name: Accenture Federal Services, ats: greenhouse, tenant: accenturefederal }
  - { name: Anthropic, ats: greenhouse, tenant: anthropic }
  - { name: Some Reseller, ats: lever, tenant: collabera }
  - { name: OpenAI, ats: ashby, tenant: openai }
`,
    );
    writeFileSync(excl, "exclude:\n  - '\\baccenture\\b'\n  - '\\bcollabera\\b'\n");

    const { targets, excluded } = loadTargets(path, { excludesPath: excl });

    assert.equal(excluded, 2);
    assert.deepEqual(targets.map((t) => t.name), ['Anthropic', 'OpenAI']);
  });

  test('a missing exclusion file excludes nothing', () => {
    const dir = mkdtempSync(join(tmpdir(), 'radar-targets-'));
    const path = join(dir, 'targets.yml');
    writeFileSync(path, 'targets:\n  - { name: Anthropic, ats: greenhouse, tenant: anthropic }\n');

    const { targets, excluded } = loadTargets(path, { excludesPath: join(dir, 'nope.yml') });

    assert.equal(excluded, 0);
    assert.equal(targets.length, 1);
  });

  test('the real exclusion list drops the EY-tier firms and keeps the good boards', () => {
    const pats = loadEmployerExcludes('config/employers.yml');
    const drop = (name, tenant = '') => isExcludedEmployer({ name, tenant }, pats);

    for (const n of ['Accenture', 'Accenture Federal Services', 'Deloitte', 'Capco',
                     'Sia Partners', 'Jobs for Humanity', 'Collabera', 'Eurofins', 'EY']) {
      assert.equal(drop(n), true, `${n} should be excluded`);
    }
    // Over-broad patterns here would silently delete real targets, which is the
    // expensive direction of this mistake.
    for (const n of ['Anthropic', 'OpenAI', 'Salesforce', 'SpaceX', 'Palantir', 'Scale AI',
                     'Roblox', 'Databricks', 'Netflix', 'Amazon', 'NVIDIA', 'Snowflake',
                     'Anduril', 'Shield AI', 'Glean', 'Verkada', 'Stripe', 'Figma']) {
      assert.equal(drop(n), false, `${n} must NOT be excluded`);
    }
  });

  test('distinct sites under one tenant are kept', () => {
    // Salesforce runs External_Career_Site, Slack and Futureforce_NewGradRoles
    // off the same tenant. These are different boards, not duplicates.
    const dir = mkdtempSync(join(tmpdir(), 'radar-targets-'));
    const path = join(dir, 'targets.yml');
    writeFileSync(
      path,
      `targets:
  - { name: Salesforce, ats: workday, tenant: salesforce, host: h, site: External_Career_Site }
  - { name: Slack, ats: workday, tenant: salesforce, host: h, site: Slack }
  - { name: Futureforce, ats: workday, tenant: salesforce, host: h, site: Futureforce_NewGradRoles }
`,
    );

    assert.equal(loadTargets(path).targets.length, 3);
  });
});

describe('location filtering', () => {
  const filter = Filter.fromFile('config/filters.yml');
  const verdict = (location) => filter.evaluate({ title: 'Product Manager', location }, { lane: 'fast' }).match;

  test('drops the country codes that leaked through in production', () => {
    // Seven of the first 67 alerts were non-US. Four came from SmartRecruiters
    // tenants that emit a bare ISO country code, which no city list can catch.
    for (const loc of ['Riyadh · SA', 'Baabda · LB', 'Dammam · SA', 'Jdeideh · LB']) {
      assert.equal(verdict(loc), false, `${loc} should be excluded`);
    }
  });

  test('drops the named locations that leaked through in production', () => {
    for (const loc of ['Dubai', 'Middle East - Doha', 'Dhaka, Bangladesh']) {
      assert.equal(verdict(loc), false, `${loc} should be excluded`);
    }
  });

  test('a US state code is never mistaken for a country code', () => {
    // IL is Illinois before it is Israel, MA is Massachusetts before Morocco,
    // IN is Indiana before India. Getting this wrong destroys US recall.
    for (const loc of ['Mettawa · IL · US', 'Santa Monica · CA · US', 'Cambridge, MA USA', 'Indianapolis, IN']) {
      assert.equal(verdict(loc), true, `${loc} should be kept`);
    }
  });

  test('US cities named after foreign ones survive on their state tail', () => {
    for (const loc of [
      'Melbourne, FL', 'Athens, GA', 'Athens, OH', 'Vienna, VA', 'Dublin, OH',
      'Dublin, CA', 'Vancouver, WA', 'Belfast, ME', 'Bristol, VA', 'Warsaw, IN',
      'Panama City, FL', 'New Lebanon, IN', 'West Athens, CA', 'Sydney, CA',
    ]) {
      assert.equal(verdict(loc), true, `${loc} is in the US and should be kept`);
    }
  });

  test('a foreign subdivision code does not read as a US state', () => {
    // SmartRecruiters formats as "City · REGION · CC". Noord-Holland is NH and
    // Catalonia is CT, which is why the US state rule requires a comma.
    for (const loc of ['Amsterdam · NH · NL', 'Barcelona · CT · ES', 'Amersfoort · UT · NL']) {
      assert.equal(verdict(loc), false, `${loc} should be excluded`);
    }
  });

  test('a posting offering a US office alongside a foreign one is kept', () => {
    for (const loc of ['Burlington, MA · Dublin, Ireland', 'San Francisco, CA | London, UK']) {
      assert.equal(verdict(loc), true, `${loc} should be kept — the US office is real`);
    }
  });

  test('New Mexico is not Mexico', () => {
    for (const loc of ['New Mexico', 'Remote - New Mexico', 'Albuquerque, NM']) {
      assert.equal(verdict(loc), true, `${loc} should be kept`);
    }
    assert.equal(verdict('Mexico City, Mexico'), false);
  });

  test('unknown and remote-only locations still fail open', () => {
    for (const loc of ['', 'Remote', '4 Locations', 'San Francisco Bay Area']) {
      assert.equal(verdict(loc), true, `"${loc}" is unknown and must be kept`);
    }
  });
});
