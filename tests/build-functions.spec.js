// Unit tests for scripts/build.js generators that have no content to render
// yet, so the page tests cannot reach them. No browser: the generator is fed
// the real content files plus a sample entry.

const { test, expect } = require('@playwright/test');
const build = require('../scripts/build');

function setup() {
  const data = build.phase1();
  const r = build.makeResolver(data.facts);
  const race = data.elections.races.find((x) => x.id === 'town-supervisor-and-clerk');
  return { data, r, race };
}

const SAMPLE = {
  title: 'Town Supervisor',
  date: '2026-10-26',
  recording_url: 'https://example.org/recording',
  topics: [
    { topic: 'Taxes', positions: [
      { candidate_id: 'theresa-mohan', point: 'Says point one.' },
      { candidate_id: 'scott-wolfgang', point: 'Says point two.' },
    ] },
    { topic: 'Ambulance', positions: [
      { candidate_id: 'scott-wolfgang', point: 'Says point three.' },
    ] },
  ],
};

test('debate summary — collapsed, disclaimer and recording link first, then topics listing only the candidates who spoke', () => {
  const { data, r, race } = setup();
  const html = build.generateDebateSummary(race, SAMPLE, data, r);

  expect(html).toMatch(/^\s*<details class="debate-summary-fold" id="debate-summary-town-supervisor-and-clerk-2026-10-26">/);
  expect(html).not.toMatch(/<details[^>]* open/);
  expect(html).toContain('View debate summary <span aria-hidden="true">▾</span>');
  expect(build.DEBATE_SUMMARY_DISCLAIMER).toBe('AI-generated summary from the debate recording. May contain errors. Watch the full recording:');
  expect(html.indexOf(build.DEBATE_SUMMARY_DISCLAIMER)).toBeLessThan(html.indexOf('debate-topic-title'));
  expect(html).toMatch(/<a href="https:\/\/example\.org\/recording" target="_blank" rel="noopener">Town Supervisor debate, October 26, 2026 →<\/a>/);

  const topics = [...html.matchAll(/class="debate-topic-title">([^<]+)</g)].map((m) => m[1]);
  expect(topics).toEqual(['Taxes', 'Ambulance']);
  const ambulance = html.slice(html.indexOf('>Ambulance<'));
  expect(ambulance).toContain('Scott Wolfgang');
  expect(ambulance).not.toContain('Theresa Mohan');
  const points = [...html.matchAll(/class="debate-position-point">([^<]+)</g)].map((m) => m[1]);
  expect(points).toEqual(['Says point one.', 'Says point two.', 'Says point three.']);
});

test('debate summary — a candidate from another race is a build error, not a silent entry', () => {
  const { data, r, race } = setup();
  const before = build.errors.length;
  const bad = { ...SAMPLE, topics: [{ topic: 'Taxes', positions: [{ candidate_id: 'arthur-long', point: 'Says something.' }] }] };
  const html = build.generateDebateSummary(race, bad, data, r);
  expect(build.errors.slice(before).join('\n')).toContain('arthur-long is not in race town-supervisor-and-clerk');
  expect(html).not.toContain('Arthur Long');
  build.errors.length = before;
});

test('debate summary — with no recording yet, the disclaimer says so and links nothing', () => {
  const { data, r, race } = setup();
  const html = build.generateDebateSummary(race, { ...SAMPLE, recording_url: null }, data, r);
  expect(html).toContain(build.DEBATE_SUMMARY_DISCLAIMER_NO_RECORDING);
  expect(html).not.toContain(build.DEBATE_SUMMARY_DISCLAIMER + ' <a');
  expect(html.match(/debate-summary-disclaimer">[^<]*<\/p>/)).not.toBeNull();
});

// ── [VERIFY] markers never reach a public page ──────────────────────────────

const FLAG = '<span class="verify-flag" title="Name transcribed by AI; not yet verified against official records">[VERIFY]</span>';
const meeting = (id, extra = {}) => ({
  id, status: 'published',
  exec_summary_file: `content/meetings/${id}.exec.html`,
  detailed_summary_file: `content/meetings/${id}.detailed.html`,
  transcript_file: `content/meetings/${id}.transcript.html`,
  ...extra,
});
const pagesOf = (files) => (f) => files[f] || '';

test('verify markers — counted as flag spans, bare speaker labels and "check minutes" notes, not UNABLE_TO_VERIFY', () => {
  expect(build.countVerifyMarkers(`Dr. X ${FLAG} said`)).toBe(1);
  expect(build.countVerifyMarkers('DR. COMERFORD [VERIFY]: New York State')).toBe(1);
  expect(build.countVerifyMarkers('the remark <span class="verify-flag">[VERIFY: check minutes]</span>')).toBe(1);
  expect(build.countVerifyMarkers('<span class="verify-flag" title="x"></span>')).toBe(1);
  expect(build.countVerifyMarkers('certificate error UNABLE_TO_VERIFY_LEAF_SIGNATURE; verify the site')).toBe(0);
});

test('verify markers — a new meeting page with a marker fails the build, naming the page and file', () => {
  const m = meeting('new-board-jan2027');
  const errs = build.verifyMarkerErrors([m], pagesOf({ [m.detailed_summary_file]: `Chair Y ${FLAG} spoke.` }), []);
  expect(errs).toHaveLength(1);
  expect(errs[0]).toContain('new-board-jan2027 → 1 [VERIFY] marker(s) would be published');
  expect(errs[0]).toContain(m.detailed_summary_file);
});

test('verify markers — a marker in a meetings.json field (e.g. the disclaimer) also fails', () => {
  const m = meeting('new-board-jan2027', { disclaimer_extra: 'Names that could not be verified are marked [VERIFY].' });
  const errs = build.verifyMarkerErrors([m], pagesOf({}), []);
  expect(errs[0]).toContain('meetings.json disclaimer_extra (1)');
});

test('verify markers — clean new pages, unpublished drafts and listed exceptions pass', () => {
  const clean = meeting('clean-jan2027');
  const draft = meeting('draft-jan2027', { status: 'draft' });
  const old = meeting('old-board-nov2026');
  const files = { [draft.exec_summary_file]: FLAG, [old.exec_summary_file]: FLAG };
  expect(build.verifyMarkerErrors([clean, draft, old], pagesOf(files), ['old-board-nov2026'])).toEqual([]);
});

test('verify markers — a listed exception with no markers left must be removed from the list', () => {
  const errs = build.verifyMarkerErrors([meeting('old-board-nov2026')], pagesOf({}), ['old-board-nov2026']);
  expect(errs).toEqual(['old-board-nov2026 → has no [VERIFY] markers left; remove it from VERIFY_MARKER_EXCEPTIONS in scripts/build.js.']);
});

test('verify markers — the real content passes, and every listed exception still has markers to clean', () => {
  const fs = require('fs');
  const path = require('path');
  const root = path.join(__dirname, '..');
  const { meetings } = require('../content/meetings.json');
  const read = (f) => (fs.existsSync(path.join(root, f)) ? fs.readFileSync(path.join(root, f), 'utf8') : '');
  expect(build.verifyMarkerErrors(meetings, read)).toEqual([]);
  const ids = new Set(meetings.map((m) => m.id));
  for (const id of build.VERIFY_MARKER_EXCEPTIONS) expect(ids.has(id), id).toBe(true);
});
