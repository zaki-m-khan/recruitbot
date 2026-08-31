/**
 * Career-level classification tests.
 *
 * The fixtures are real titles taken from the live alert history — these are
 * the postings that actually reached the phone and could not be applied for.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';

import { Filter } from '../src/filter.js';
import { LevelClassifier, minYearsRequired } from '../src/level.js';

const filter = Filter.fromFile('config/filters.yml');
const level = (title, description = '') =>
  filter.evaluate({ title, location: 'San Francisco, CA', description });

describe('career level — measured leaks', () => {
  // Every one of these was pushed to the phone before this gate existed.
  const SENIOR = [
    'Founding AI Engineer',
    'Founding Machine Learning Engineer',
    'Founding Forward-Deployed ML Engineer',
    'Founding Sales Engineer',
    'Solutions Architect',
    'AI LLM Architect',
    'Resident Solution Architect (Databricks)',
    'Manager, Solutions Architect',
    'AI Large Language Model (LLM) Technology Architect',
  ];
  for (const title of SENIOR) {
    test(`senior: ${title}`, () => {
      const r = level(title);
      assert.equal(r.level, 'senior', `got ${r.level} via ${r.levelReason}`);
      assert.equal(r.pushable, false);
      // Still matched, so it remains visible in the dashboard rather than
      // vanishing — the rule is demote, not drop.
      assert.equal(r.match, true, 'senior roles stay in the tracker');
    });
  }

  const NEWGRAD = [
    'Machine Learning Engineer New Grad',
    'Associate Data Engineer (College Grad 2027)',
    'AI Product Manager Graduate - Product Social',
    'Forward Deployed Agent Engineer - Early Career',
    'Data Science New Grad',
    'Junior AI Engineer',
    'Data Analyst 1',
    'Machine Learning Engineer I, Network',
    'Entry Level Data Analyst / Business Analyst',
    'Quantitative Researcher - Full-Time Campus Hire',
    'Business Analyst - December 2026 - May 2027 Grads',
    'Associate Product Manager',
  ];
  for (const title of NEWGRAD) {
    test(`newgrad: ${title}`, () => {
      const r = level(title);
      assert.equal(r.level, 'newgrad', `got ${r.level} via ${r.levelReason}`);
      assert.equal(r.pushable, true);
    });
  }

  // Bare mid-level titles carry no rank word at all. They are the reason a
  // seniority word-list alone could not fix this.
  for (const title of ['Data Scientist', 'Product Manager', 'AI Engineer', 'Research Engineer']) {
    test(`unknown: ${title}`, () => {
      const r = level(title);
      assert.equal(r.level, 'unknown');
      assert.equal(r.pushable, false, 'unlabelled mid-level roles must not push');
      assert.equal(r.match, true, 'but they are still tracked');
    });
  }
});

describe('career level — precedence', () => {
  test('a strong marker beats a senior word elsewhere in the title', () => {
    // "Senior" here belongs to the business unit, not the role.
    const r = level('New Grad Data Scientist, Senior Business Unit');
    assert.equal(r.level, 'newgrad', `got ${r.level} via ${r.levelReason}`);
    assert.equal(r.match, true, 'the seniority hard-reject is overridden by the label');
  });

  test('a senior word beats a WEAK marker — "Associate Director" is a director', () => {
    // `director` is a hard seniority exclusion, so this never reaches the gate.
    const r = level('Associate Director, Data Science');
    assert.equal(r.match, false);
    assert.equal(r.pushable, false);
  });

  test('an entry-level prefix rescues an otherwise-senior architect title', () => {
    assert.equal(level('Associate Solutions Architect').level, 'newgrad');
    assert.equal(level('Solutions Architect').level, 'senior');
  });
});

describe('career level — description fallback', () => {
  test('a years requirement makes an unlabelled title senior', () => {
    const r = level('Data Analyst', 'You bring 5+ years of experience in analytics.');
    assert.equal(r.level, 'senior');
    assert.equal(r.years, 5);
  });

  test('a low years requirement makes an unlabelled title newgrad', () => {
    const r = level('Data Analyst', 'Requires 1 year of professional experience.');
    assert.equal(r.level, 'newgrad');
  });

  test('new-grad phrasing in the description promotes an unlabelled title', () => {
    const r = level('Data Analyst', 'This role is ideal for a recent graduate.');
    assert.equal(r.level, 'newgrad');
    assert.equal(r.pushable, true);
  });

  test('no description leaves an unlabelled title unknown, never senior', () => {
    assert.equal(level('Data Analyst', '').level, 'unknown');
  });
});

describe('minYearsRequired', () => {
  test('takes the minimum when several are stated', () => {
    assert.equal(
      minYearsRequired('3+ years of experience required. 8+ years of experience preferred.'),
      3,
    );
  });

  test('ignores year mentions unrelated to experience', () => {
    assert.equal(minYearsRequired('Founded 12 years ago and growing fast.'), null);
  });

  test('handles ranges', () => {
    assert.equal(minYearsRequired('We want 5-7 years of industry experience.'), 5);
  });

  test('returns null when no figure is present', () => {
    assert.equal(minYearsRequired('You will build great products.'), null);
  });
});

describe('push_levels is the volume dial', () => {
  test('adding unknown to push_levels restores unlabelled roles', () => {
    const wide = new LevelClassifier({ push_levels: ['newgrad', 'unknown'] }, []);
    assert.equal(wide.shouldPush('unknown'), true);
    assert.equal(wide.shouldPush('senior'), false);
  });
});
