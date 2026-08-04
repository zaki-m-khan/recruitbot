/**
 * Filter regression + corpus check.
 *
 * The assertion table below encodes the traps found while sampling real board
 * data. They are cheap to re-run and expensive to rediscover, so they stay.
 *
 * Run: npm run check-filter
 */

import { Filter } from '../src/filter.js';
import { makePosting } from '../src/normalize.js';
import { HttpClient } from '../src/http.js';
import { ADAPTERS } from '../src/sources/index.js';

const filter = Filter.fromFile('config/filters.yml');

const p = (title, location = 'San Francisco, CA') =>
  makePosting({ ats: 't', tenant: 't', company: 'T', title, location, url: 'https://x', rawId: title });

// [title, location, shouldMatch, why]
const CASES = [
  // --- Trap 1: naive `manager,` exclusion destroys the top role family -------
  ['Product Manager, Safeguards Rare Harms', 'SF', true, 'TRAP: "manager," must not be excluded'],
  ['Deployed Product Manager, Codex', 'SF', true, 'TRAP: deployed PM is a target role'],
  ['Product Manager, Growth', 'SF', true, 'plain PM'],

  // --- Trap 2: bare "strateg" matches sales roles ---------------------------
  ['AWS Specialist Seller, Strategic Pursuits', 'SF', false, 'TRAP: sales role, not strategy'],
  ['Account Director, Strategic Banking', 'NY', false, 'TRAP: sales role, not strategy'],
  ['Business Operations Associate', 'SF', true, 'real BizOps role'],
  ['Chief of Staff', 'SF', true, 'target role despite the word "chief"'],

  // --- Forward-deployed synonyms --------------------------------------------
  ['Deployment Strategist', 'NY', true, "Palantir's name for FDE"],
  ['Forward Deployed Engineer', 'SF', true, 'canonical FDE'],
  ['Applied AI Architect', 'SF', true, 'OpenAI applied-AI title'],

  // --- Seniority must be excluded -------------------------------------------
  ['Senior Product Manager', 'SF', false, 'senior'],
  ['Staff Machine Learning Engineer', 'SF', false, 'staff'],
  ['Senior Technical Program Manager - Security', 'SF', false, 'senior TPM'],
  ['Engineering Manager, ML', 'SF', false, 'people-manager role'],
  ['Director of Product', 'SF', false, 'director'],
  ['Data Scientist III', 'SF', false, 'level 3 ladder'],
  ['Head of Data Science', 'SF', false, 'head of'],

  // --- Should match ----------------------------------------------------------
  ['Machine Learning Engineer, New Grad', 'Seattle, WA', true, 'core AI/ML new grad'],
  ['Data Scientist, University Graduate 2027', 'NY', true, 'new grad DS'],
  ['Associate Product Manager (APM) 2027', 'Mountain View, CA', true, 'APM program'],
  ['Solutions Engineer', 'Austin, TX', true, 'solutions family'],
  ['Technical Program Manager', 'Seattle, WA', true, 'TPM family'],
  ['AI Engineer', 'Remote', true, 'remote is neutral, kept'],

  // --- Hard exclusions -------------------------------------------------------
  ['Product Manager Intern', 'SF', false, 'internship'],
  ['Machine Learning Engineer, PhD Residency', 'SF', false, 'PhD'],

  // --- Location -------------------------------------------------------------
  ['Product Manager, Payments', 'London, United Kingdom', false, 'non-US'],
  ['Data Scientist', 'Bengaluru, India', false, 'non-US'],
  ['Product Manager', 'Remote - Canada', false, 'non-US remote'],
  ['Product Manager', 'San Francisco, CA · London', true, 'dual-listed incl. US -> keep'],
  ['Product Manager', '', true, 'unknown location -> fail open'],

  // --- Out of scope ----------------------------------------------------------
  ['Account Executive, Public Sector', 'SF', false, 'sales'],
  ['Administrative Business Partner', 'SF', false, 'not a target family'],
  ['Recruiter, Technical', 'SF', false, 'not a target family'],
];

let failed = 0;
console.log('=== assertions ===');
for (const [title, loc, expected, why] of CASES) {
  const r = filter.evaluate(p(title, loc));
  const ok = r.match === expected;
  if (!ok) {
    failed++;
    console.log(`FAIL  "${title}" [${loc}]`);
    console.log(`        expected match=${expected}, got ${r.match} (${r.reason}) — ${why}`);
  }
}
console.log(failed ? `${failed}/${CASES.length} assertions FAILED` : `all ${CASES.length} assertions passed`);

// --- Live corpus: what does this actually do to real boards? ----------------
console.log('\n=== live corpus ===');
const http = new HttpClient({ maxPerHost: 2 });
const boards = [
  { ats: 'greenhouse', tenant: 'anthropic', name: 'Anthropic' },
  { ats: 'ashby', tenant: 'openai', name: 'OpenAI' },
  { ats: 'lever', tenant: 'palantir', name: 'Palantir' },
];

const all = [];
for (const b of boards) {
  const { postings } = await ADAPTERS[b.ats].fetchPostings(b, http);
  all.push(...postings);
}

const matched = [];
const byReason = new Map();
for (const post of all) {
  const r = filter.evaluate(post);
  if (r.match) matched.push({ post, r });
  else {
    const key = r.reason.replace(/\(.*\)/, '(...)');
    byReason.set(key, (byReason.get(key) ?? 0) + 1);
  }
}

console.log(`${all.length} live titles -> ${matched.length} matched (${((100 * matched.length) / all.length).toFixed(1)}%)`);
console.log('\nrejection breakdown:');
for (const [reason, n] of [...byReason].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(n).padStart(4)}  ${reason}`);
}

const famCount = new Map();
for (const m of matched) for (const f of m.r.families) famCount.set(f, (famCount.get(f) ?? 0) + 1);
console.log('\nmatches by family:');
for (const [f, n] of [...famCount].sort((a, b) => b[1] - a[1])) {
  console.log(`  ${String(n).padStart(4)}  ${f}`);
}

console.log('\ntop 12 by score:');
for (const m of matched.sort((a, b) => b.r.score - a.r.score).slice(0, 12)) {
  console.log(
    `  ${String(m.r.score).padStart(3)}  ${m.post.company.padEnd(10)} ${m.post.title.slice(0, 52).padEnd(52)} [${m.r.families.join(',')}]`,
  );
}

console.log('\nsample of 15 REJECTED titles (check nothing important is here):');
const rejects = all.filter((x) => !filter.evaluate(x).match);
for (let i = 0; i < 15 && i < rejects.length; i++) {
  const idx = Math.floor((i * rejects.length) / 15);
  console.log(`  ${rejects[idx].title.slice(0, 68)}`);
}

process.exit(failed ? 1 : 0);
