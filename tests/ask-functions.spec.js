// Unit tests for source citation and retrieval routing in
// netlify/functions/ask-pelham.js. No network: these call the pure helpers it
// exports for testing.

const { test, expect } = require('@playwright/test');
const { todayLine, isResultsQuestion, parseUsedSources, withSources, extractSearchTerms, extractProperNouns, buildSearchPlan, dedupeArticles, contestedIssueFor, sitePageLine } =
  require('../netlify/functions/ask-pelham')._test;
const { isAllowedSource } = require('../netlify/functions/allowed-sources');

const ARTICLES = [
  { title: 'First article', url: 'https://pelhamexaminer.com/1/latest-news/first-article/' },
  { title: 'Second article', url: 'https://pelhamexaminer.com/2/latest-news/second-article/' },
  { title: 'Third article', url: 'https://pelhamexaminer.com/3/latest-news/third-article/' },
];

/* ── USED_SOURCES parsing ──────────────────────────────────────────────── */

test('USED_SOURCES — a missing line cites nothing and leaves the answer alone', () => {
  const { text, used } = parseUsedSources('The board meets on Mondays.', 3);
  expect(used).toEqual([]);
  expect(text).toBe('The board meets on Mondays.');
});

test('USED_SOURCES — "none" cites nothing, and the line is removed', () => {
  const { text, used } = parseUsedSources("I don't have that information.\nUSED_SOURCES: none", 3);
  expect(used).toEqual([]);
  expect(text).toBe("I don't have that information.");
});

test('USED_SOURCES — valid indices are kept in order, without repeats', () => {
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 1,3', 3).used).toEqual([1, 3]);
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 3, 1', 3).used).toEqual([3, 1]);
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 2,2,1', 3).used).toEqual([2, 1]);
  // Markdown bold around the label, and a trailing full stop, are tolerated.
  expect(parseUsedSources('Answer.\n**USED_SOURCES:** 2.', 3).used).toEqual([2]);
});

test('USED_SOURCES — out-of-range numbers are dropped, in-range ones kept', () => {
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 2, 7, 0', 3).used).toEqual([2]);
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 4', 3).used).toEqual([]);
  expect(parseUsedSources('Answer.\nUSED_SOURCES: 1', 0).used).toEqual([]);
});

test('USED_SOURCES — anything malformed cites nothing', () => {
  for (const line of ['USED_SOURCES: 1 and 3', 'USED_SOURCES: article 1', 'USED_SOURCES: all',
    'USED_SOURCES: 1;2', 'USED_SOURCES:', 'USED_SOURCES: -1']) {
    const { text, used } = parseUsedSources(`Answer.\n${line}`, 3);
    expect(used, line).toEqual([]);
    expect(text, line).toBe('Answer.');
  }
});

test('USED_SOURCES — with several lines the last counts, and all are removed', () => {
  const { text, used } = parseUsedSources('Answer.\nUSED_SOURCES: 1\nMore.\nUSED_SOURCES: 2', 3);
  expect(used).toEqual([2]);
  expect(text).not.toContain('USED_SOURCES');
});

/* ── withSources ───────────────────────────────────────────────────────── */

test('withSources — an "I don\'t have that" answer gets no Sources block', () => {
  const out = withSources("I don't have that information in my records.\nUSED_SOURCES: none", ARTICLES);
  expect(out).toBe("I don't have that information in my records.");
});

test('withSources — only the articles the model names are listed', () => {
  const out = withSources('The answer.\nUSED_SOURCES: 2', ARTICLES);
  expect(out).toContain('Sources:\n• Second article — https://pelhamexaminer.com/2/latest-news/second-article/');
  expect(out).not.toContain('First article');
  expect(out).not.toContain('Third article');
  expect(out).not.toContain('USED_SOURCES');
});

test('withSources — no line at all means no sources, even with articles retrieved', () => {
  expect(withSources('The answer.', ARTICLES)).toBe('The answer.');
});

test('withSources — the line is stripped even when nothing was retrieved', () => {
  expect(withSources('The answer.\nUSED_SOURCES: 1', [])).toBe('The answer.');
});

test('withSources — Sources still go before the DEEPER_PROMPT line', () => {
  const out = withSources('The answer.\nUSED_SOURCES: 1\nDEEPER_PROMPT: Ask about X', ARTICLES);
  expect(out.indexOf('Sources:')).toBeLessThan(out.indexOf('DEEPER_PROMPT:'));
  expect(out.trim().endsWith('DEEPER_PROMPT: Ask about X')).toBe(true);
});

/* ── Retrieval routing ─────────────────────────────────────────────────── */

// Records the filters a search step would apply, in place of a query builder.
function stepFilters(step) {
  const calls = [];
  const q = {
    eq: (...a) => { calls.push(['eq', ...a]); return q; },
    ilike: (...a) => { calls.push(['ilike', ...a]); return q; },
    contains: (...a) => { calls.push(['contains', ...a]); return q; },
  };
  step.narrow(q);
  return calls;
}
const planFor = (question) => buildSearchPlan(extractSearchTerms(question)).map(stepFilters);

test('retrieval — abbreviations do not trigger a title search', () => {
  expect(extractProperNouns('bulk trash pick up in VOP')).toEqual([]);
  expect(extractProperNouns('Is the DPW, EMS, BOE, POM or TOP involved? And MTA?')).toEqual([]);
  // Real names still count.
  expect(extractProperNouns('What did Smithmeyer say?')).toEqual(['Smithmeyer']);

  const plan = planFor('What date is bulk trash pick up in VOP?');
  expect(plan.flat().some((c) => c[0] === 'ilike')).toBe(false);
  expect(plan).toEqual([]);
});

test('retrieval — "community church" searches titles, not the EMS station tag', () => {
  for (const q of ['What is the latest on Community Church sale?', 'is the community church for sale']) {
    expect(planFor(q), q).toEqual([[['ilike', 'title', '%community church%']]]);
  }
  // EMS questions still route to the EMS station issue.
  expect(planFor('where will the new ambulance station go?')[0]).toEqual([['eq', 'matched_issue', 'EMS station']]);
});

/* ── What the prompt carries ───────────────────────────────────────────── */

test('prompt — sanitation schedules and the Recreation Commission reach the AI', () => {
  const prompt = require('../netlify/functions/system-prompt');
  expect(prompt).toContain('Area A (Pelville, Chester Park): garbage Monday');
  expect(prompt).toContain('Area B: October 20, November 4 and 17, December 8 and 29');
  expect(prompt).toContain('north of Boston Post Road Mondays and Thursdays');
  expect(prompt).toContain('914-738-2015, option 2');
  expect(prompt).toContain('Want to serve on the Recreation Commission?');
  expect(prompt).toContain('Applications due November 6, 2026');
  expect(prompt).not.toMatch(/\bFini\b/);
});

/* ── Duplicate articles ────────────────────────────────────────────────── */

test('dedupe — one Examiner article moved between sections is listed once', () => {
  const rows = [
    { title: 'Statement (moved)', url: 'https://pelhamexaminer.com/84865/candidate-statements/kristen-burkes-campaign-statement/' },
    { title: 'Statement', url: 'https://pelhamexaminer.com/84865/showcase/kristen-burkes-campaign-statement/' },
    { title: 'Other', url: 'https://pelhamexaminer.com/84905/announcing/vop-trustee-candidates/' },
    { title: 'No id', url: 'https://townofpelhamny.gov/news/' },
    { title: 'No id again', url: 'https://townofpelhamny.gov/news' },
  ];
  expect(dedupeArticles(rows).map((r) => r.title)).toEqual(['Statement (moved)', 'Other', 'No id']);
});

/* ── Prompt guidance added October 8 ───────────────────────────────────── */

test('prompt — site pages, sanitation links, the tax cap question and assessments', () => {
  const prompt = require('../netlify/functions/system-prompt');
  for (const s of ['pelhamengagementproject.org/gov-101', 'pelhamengagementproject.org/taxes',
    'pelhamengagementproject.org/issues', 'pelhamengagementproject.org/meetings',
    'pelhamny.gov/164/Sanitation-Schedule-Information', 'pelhammanor.gov/242/Refuse-Recycling',
    'ask which village before', 'pelhamengagementproject.org/issues#rising-property-taxes-village-debt']) {
    expect(prompt, s).toContain(s);
  }
  // Verified figures come from facts.json, resolved, never as raw tokens.
  expect(prompt).toContain('the tax cap override (Local Law No. 1 of 2026) passed 5-0');
  expect(prompt).toContain('AA+ (stable outlook)');
  expect(prompt).toContain('designation of "No Designation"');
  // Claims sit under their attributions.
  const np = prompt.indexOf('Claims by Anzilotti, Long and Speros, who are running together');
  const inc = prompt.indexOf('Claims by the incumbent trustees');
  expect(np).toBeGreaterThan(-1);
  // Search from the section headings: both phrases also appear earlier, in the
  // issue card and candidate profiles.
  expect(prompt.indexOf('$780,000', np)).toBeLessThan(inc);
  expect(prompt.indexOf('No bond has been authorized', inc)).toBeGreaterThan(inc);
});

/* ── Site pages as sources; contested issues ───────────────────────────── */

test('USED_SOURCES — site pages and anchors are citable alongside article numbers', () => {
  const r = parseUsedSources('A.\nUSED_SOURCES: elections, issues#rising-property-taxes-village-debt, 2', 3);
  expect(r.used).toEqual([2]);
  expect(r.pages).toEqual(['elections', 'issues#rising-property-taxes-village-debt']);
  // An anchor that does not exist on a real page falls back to the page.
  expect(parseUsedSources('A.\nUSED_SOURCES: meetings#no-such-meeting', 0).pages).toEqual(['meetings']);
  // Unknown words still make the line malformed: nothing is cited.
  expect(parseUsedSources('A.\nUSED_SOURCES: elections, wikipedia', 0)).toMatchObject({ used: [], pages: [] });
});

test('withSources — voting answers cite site pages, not articles that were not the source', () => {
  const out = withSources('Here is what to know.\nUSED_SOURCES: elections, issues', ARTICLES);
  expect(out).toContain('Sources:\n• Pelham Engagement Project — 2026 Elections — https://pelhamengagementproject.org/elections');
  expect(out).toContain('https://pelhamengagementproject.org/issues');
  expect(out).not.toContain('pelhamexaminer.com');
});

test('withSources — a pinned issue card comes first, and makes the bare page redundant', () => {
  const out = withSources('Answer.\nUSED_SOURCES: issues, 1', ARTICLES, ['issues#rising-property-taxes-village-debt']);
  const lines = out.split('Sources:\n')[1].split('\n');
  expect(lines[0]).toBe(sitePageLine('issues#rising-property-taxes-village-debt'));
  expect(lines[0]).toContain('https://pelhamengagementproject.org/issues#rising-property-taxes-village-debt');
  expect(out).not.toMatch(/— https:\/\/pelhamengagementproject\.org\/issues$/m);
  expect(lines[1]).toBe('• First article — https://pelhamexaminer.com/1/latest-news/first-article/');
  // Pinned even when the model cites nothing.
  expect(withSources('Answer.\nUSED_SOURCES: none', ARTICLES, ['issues#rising-property-taxes-village-debt'])).toContain('Sources:');
});

test('contested — tax cap and debt questions use the issue card, with both sides', () => {
  for (const q of ['Why did the Village of Pelham override the tax cap?', 'How much debt does the Village of Pelham have?', 'What is the contingency fund?']) {
    const c = contestedIssueFor(q);
    expect(c, q).not.toBeNull();
    expect(c.anchor).toBe('issues#rising-property-taxes-village-debt');
    const urls = c.sources.map((x) => x.url).join(' ');
    // Only vetted sources: the challengers' statement (/announcing/) and the
    // incumbents' response (a letter) stay on the card but are not given to
    // the model.
    expect(c.sources.length, q).toBeGreaterThan(0);
    for (const x of c.sources) expect(isAllowedSource(x.url), x.url).toBe(true);
    expect(urls).not.toContain('pelhamexaminer.com/84905/');
    expect(urls).not.toContain('pelhamexaminer.com/84941/');
  }
  // Flood plan questions get the debt card, where both sides' flood claims are.
  expect(contestedIssueFor("What is the Neighborhood Party's position on flood mitigation?").anchor).toBe('issues#rising-property-taxes-village-debt');
  // Not contested: assessments and the school bond.
  expect(contestedIssueFor('How do I dispute my property tax assessment?')).toBeNull();
  expect(contestedIssueFor('What did the school bond vote decide?')).toBeNull();
});

test('prompt — latest meeting per board, floor-based public comment, citing and drafting rules', () => {
  const prompt = require('../netlify/functions/system-prompt');
  // Board of Education, November 18 Excellence for All work session: the
  // latest school board summary is in the prompt in full. Earlier meetings
  // stay citable.
  expect(prompt).toContain('(cite as meetings#board-of-ed-nov18-2026)');
  expect(prompt).toContain('(cite as meetings#board-of-ed-nov4-2026)');
  expect(prompt).toContain('(cite as meetings#board-of-ed-oct21-2026)');
  expect(prompt).toContain('young kids are not little adults');
  expect(prompt).toMatch(/fell from 52nd to 211th/);
  // Every board's latest summary is there.
  for (const id of ['pelham-board-nov10-2026', 'manor-board-nov23-2026', 'town-council-nov2026', 'board-of-ed-nov18-2026']) {
    expect(prompt, id).toContain(`### `);
    expect(prompt, id).toContain(`(cite as meetings#${id})`);
  }
  // Public comment: floor-based everywhere, never "sign in at the door".
  expect(prompt).not.toMatch(/sign in at the door before/i);
  const pc = prompt.replace(/\s+/g, ' ');
  expect(pc).toContain('No sign-up is required: nobody signs up or signs in, at the door or beforehand; never tell a resident to.');
  // No speaking time limit: the site has no source for one (the Manor has
  // been described as having none).
  expect(pc).not.toMatch(/2[–-]3 minutes/);
  expect(pc).toContain('Never state a speaking time limit, for any board');
  // Arrive early, with no invented reason.
  expect(pc).toContain('Arrive 10–15 minutes early. Say only that; do not add a reason.');
  // The Meetings page table agrees: floor-based, no sign-up.
  for (const b of require('../content/bodies.json').bodies) {
    const part = (b.meeting_schedule || {}).participation || '';
    expect(part, b.id).not.toMatch(/sign ?up for public comment|sign in/i);
    expect(b.public_comment_process || '', b.id).not.toMatch(/minutes per speaker/);
  }
  // Citing and drafting.
  expect(prompt).toContain('## Citing your sources');
  expect(prompt).toContain('(cite as issues#rising-property-taxes-village-debt)');
  // The template wraps lines, so compare against whitespace-normalized text.
  const flat = prompt.replace(/\s+/g, ' ');
  expect(flat).toContain("put that issue card's vetted source URLs");
  expect(flat).toContain('the timestamp would strengthen your comment significantly');
  expect(prompt).not.toMatch(/&ldquo;might&rdquo;|"might" receive/);
  expect(prompt).toContain('in anticipation of future revenue the Village expected to receive');
});

test('prompt — library governance, the corrections URL and meeting coverage scope', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(flat).toContain('The Town of Pelham appoints the Pelham Public Library Board of Trustees and funds the library. The Board of Trustees manages library operations independently.');
  expect(flat).not.toMatch(/Pelham Public Library \(Town-run\)|The library, recreation programs, and senior services are also Town-run/);
  expect(flat).toContain('pelhamengagementproject.org/about — scroll to the forms at the bottom of the page');
  expect(flat).toContain('Never say "if there\'s a contact form"');
  expect(flat).toContain('This site launched in fall 2026 and summarizes meetings going forward from mid-2026.');
});

/* ── Vetted sources in the prompt (November 2) ──────────────────────────── */

test('prompt — every URL is on the allowlist, and the neutrality rules are there', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const urls = prompt.match(/https?:\/\/[^\s<>"')\]]+/g) || [];
  expect(urls.length).toBeGreaterThan(0);
  for (const u of urls) expect(isAllowedSource(u.replace(/[.,;:!?]+$/, '')), u).toBe(true);
  expect(prompt).not.toMatch(/\/(showcase|announcing|letters-to-the-editor|opinion)\//);
  expect(prompt).not.toMatch(/vimeo\.com|youtube\.com|swagit|civicclerk/i);
  const flat = prompt.replace(/\s+/g, ' ');
  expect(prompt).toContain('## Vetted sources and neutrality');
  expect(flat).toContain('Never name private residents');
  expect(flat).toContain('Never use national party labels');
  expect(flat).toContain('No public response is included in our sources');
  expect(flat).toContain('Never tell anyone how to vote');
  expect(flat).toContain('flagged "verify at [official site]"');
  // Party is given only under "Ballot lines", and incumbency is explicit.
  expect(prompt).toContain('Ballot lines (as reported). Use these only when a resident asks');
  expect(prompt).not.toContain('Russell Solomon (Democratic Party)');
  expect(prompt).toMatch(/Not incumbents in this race: [^.]*Kristen Burke/);
  // Private residents named in the coverage are not in the prompt.
  for (const name of ['Argento', 'Courtien', 'Rowe']) expect(prompt, name).not.toContain(name);
});

test('build — blocked-at-build.txt lists the URLs kept out of the prompt', () => {
  const fs = require('fs');
  const path = require('path');
  const txt = fs.readFileSync(path.join(__dirname, '..', 'blocked-at-build.txt'), 'utf8');
  const rows = txt.split('\n').filter((l) => l && !l.startsWith('#'));
  expect(rows.length).toBeGreaterThan(0);
  for (const row of rows) {
    const [url, where] = row.split('\t');
    expect(isAllowedSource(url), url).toBe(false);
    expect(where, url).toBeTruthy();
  }
});

test('prompt — budget structure only as the site states it; the 40% is reported, not verified', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(flat).toContain("Never describe how a government's budget is structured");
  expect(flat).toContain('Attribute a claim only to the people your sources name for it; never add or substitute a speaker.');
  expect(flat).toContain('Village of Pelham FY2026–27 Budget: $20.5M general fund — no separate capital budget; capital items funded within the general fund');
  expect(flat).toContain('$21.9M total = $19.4M operating + about $2.5M capital');
  expect(flat).not.toMatch(/Derived: \$21\.9M/);
  expect(flat).toContain('Debt service is reported to have risen about 40%');
  expect(flat).not.toMatch(/Debt service rose 40%/);
  expect(flat).toContain('Never present either list as "the board\'s reasons"');
  expect(flat).toMatch(/debt service increase, FY2026-27: about 40% \[reported\]/);
});

/* ── Post-election (November 4) ─────────────────────────────────────────── */

test('todayLine — the date in New York, whatever the server clock zone', () => {
  // 03:30 UTC on November 4 is still November 3 in New York.
  expect(todayLine(new Date('2026-11-04T03:30:00Z'))).toBe("Today's date is Tuesday, November 3, 2026 (New York time).");
  expect(todayLine(new Date('2026-11-04T15:00:00Z'))).toBe("Today's date is Wednesday, November 4, 2026 (New York time).");
});

test('prompt — the election is over: official results, no logistics, attributed ballot-problem accounts', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(prompt).toContain('### The November 3, 2026 election: results');
  // The Board of Elections' official totals: attributed to the Board, stated
  // with their order as facts, never "won" in the AI's own voice.
  expect(flat).toContain('The Westchester County Board of Elections has published official results for every race: Westchester County Board of Elections, official results, updated Nov 25, 2026.');
  expect(flat).toContain('The official results are on the elections issue card');
  expect(flat).toContain('attribute them to the Board of Elections, in these words: "Westchester County Board of Elections, official results, updated Nov 25, 2026"');
  expect(flat).toContain('state the totals and the order of the candidates as facts, highest first, with the number of seats in the race');
  expect(flat).toContain('never in your own voice say "won", "win", "winner", "lost", "lose", "defeated", "beat", "conceded", "elected" or "projected"');
  expect(flat).toContain("the Pelham Examiner's earlier totals have been replaced by the official results: never give them, and never cite an Examiner report for a total");
  expect(flat).toContain('if asked about a recount, do not say whether there was or will be one');
  expect(flat).toContain('never use party labels or party framing, "sweep" or "blue wave"');
  expect(flat).toContain('- Village of Pelham Manor Board of Trustees (2 seats) — Westchester County Board of Elections, official results, updated Nov 25, 2026: Ryan Kurtz 1,498; Chris Dlutowski 1,489; Breda Bennett 1,430; Joe Liberatore 1,359.');
  expect(flat).toContain('- Town Supervisor — Westchester County Board of Elections, official results, updated Nov 25, 2026: Theresa Mohan 3,662; Scott Wolfgang 1,493.');
  // The unofficial and pending-count wording is gone.
  expect(flat).not.toMatch(/unofficial|not yet certified|final tally|65 votes|uncounted ballots|within 20 votes|appears that Kurtz/i);
  expect(flat).not.toMatch(/1,488|1,476|1,411|1,342|1,473|1,460|1,348|1,280/);
  expect(flat).not.toContain('Kurtz and Dlutowski defeated');
  expect(flat).not.toContain('certain of victory');
  // The superseded November 4 snapshot wording is gone.
  expect(flat).not.toContain('far from over');
  expect(flat).not.toMatch(/Manor race is undecided/i);
  expect(flat).not.toContain('appear poised to win');
  expect(flat).not.toContain('counting continued after it');
  expect(flat).toContain("held. Village of Pelham, Village of Pelham Manor and Town of Pelham races were all on this ballot. The Westchester County Board of Elections' official results (updated Nov 25, 2026) are on the elections issue card");
  expect(flat).toContain("Never fold Jenkins's words into the Examiner's characterization");
  expect(flat).toContain("Arthur Long's account of Daronco Townhouse");
  // The snapshot and attribution come from one fact, shared with the card and the function.
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  expect(fn).toContain('const RESULTS_SNAPSHOT = "Nov 25, 2026";');
  expect(fn).toContain('const RESULTS_ATTRIBUTION = "Westchester County Board of Elections, official results, updated Nov 25, 2026";');
  expect(fn).not.toContain('VILLAGE_TOWN_ATTRIBUTION');
  expect(fn).not.toContain('MANOR_ATTRIBUTION');
  const card = require('../content/issues.json').issues.find((i) => i.id === 'november-2026-elections');
  expect(card.status_label).toBe('Official results reported by the Westchester County Board of Elections');
  expect(card.description.startsWith('<strong>Official results &mdash; {{results:town-supervisor}}:</strong>')).toBe(true);
  expect(card.description).not.toMatch(/Democrats vs\.|Neighborhood Party\/Republican/);
  expect(flat).toContain('without projecting, extrapolating or explaining the totals, and without linking them to the ballot problem or the voter-registration investigation');
  expect(flat).toContain('Never state results that are not on the card');
  expect(flat).not.toContain('No results are in this prompt');
  expect(flat).not.toContain('no results are in this prompt');
  expect(flat).not.toContain('preliminary results could come that afternoon');
  expect(flat).toContain('westchestercountyny.gov/boe');
  expect(flat).toContain('never speculate on the cause of the problem or its effect');
  expect(flat).toContain('These accounts have not been reconciled.');
  expect(flat).toContain("never attribute the Examiner's estimates to the Board of Elections");
  expect(flat).toContain('Do not say counting was delayed, or that the ballot problem changed the timetable, unless a source says so');
  // The election-week timing estimates are overtaken: point to the reported results instead.
  expect(flat).toContain('Do not repeat the earlier timing estimates');
  expect(flat).toContain('say that the Westchester County Board of Elections has since published official results, and point to the elections issue card and westchestercountyny.gov/boe');
  expect(flat).toContain('"the Examiner reported long lines early that morning, citing social media posts"');
  expect(flat).toContain('never give a specific date for a future year. Say it is typically held in mid-May, and to confirm the date at pelhamschools.org.');
  expect(flat).toContain('point residents to elections.ny.gov and the Westchester County Board of Elections');
  expect(flat).toContain('The general election was held November 3, 2026.');
  // Pre-election logistics are out of the Key facts.
  expect(flat).not.toContain('Polling hours on general election day');
  expect(flat).not.toContain('Voter registration deadline for the November 2026 election');
  expect(flat).not.toContain('Early voting period, November 2026 election');
});

test('prompt — earlier meetings carry their lead paragraph, so the model can route to them', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(flat).toContain("(cite as meetings#board-of-ed-oct2026). Covered: A long business meeting built around three presentations: the district's approach to technology and screen time");
});

test('isResultsQuestion — results questions get the results reminder; others do not', () => {
  for (const q of ['Who won the Village of Pelham trustee race?', 'Who is leading in the Town Supervisor race?',
    'What are the Pelham Manor results?', 'Did Breda Bennett lose?', 'Is Ryan Kurtz going to win?',
    'I heard Arthur Long won. Is that right?', 'What were the vote totals?']) {
    expect(isResultsQuestion(q), q).toBe(true);
  }
  for (const q of ['When is bulk trash pickup in Pelham Manor?', 'What happened with the voting machines on Election Day?',
    'Can I still register to vote?', 'How do I dispute my property tax assessment?', 'What did the Board of Education discuss at its last meeting?']) {
    expect(isResultsQuestion(q), q).toBe(false);
  }
});

test('qa_log — logging has no end date, and test traffic is still never logged', () => {
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  const logQa = fn.slice(fn.indexOf('async function logQa('), fn.indexOf('async function logBlocked('));
  expect(fn).not.toContain('QA_LOG_UNTIL');
  expect(logQa).not.toMatch(/Date\.now\(\)/);
  expect(logQa).toContain("if (headers && headers['x-test-request']) return;");
  expect(logQa).toContain("supabase.from('qa_log').insert(row)");
});

test('sources — 85683 has a neutral label; loaded or partisan stored headlines fall back to a generic one', () => {
  const { sourceLabelFor } = require('../netlify/functions/ask-pelham')._test;
  const base = 'https://pelhamexaminer.com/85683/latest-news/mohan-and-miller-beat-wolfgang-borsella-democrats-hold-off-challengers-in-village-manor-trustee-race-too-close-to-call/';
  const label = "Pelham Examiner — election results report, November 5, 2026 (superseded by the Westchester County Board of Elections' official results, updated Nov 25, 2026)";
  // Keyed by Examiner article id, whatever the stored headline or section.
  expect(sourceLabelFor({ url: base, title: 'Mohan and Miller beat Wolfgang, Borsella; Democrats hold off challengers', published_at: '2026-11-05T05:17:09+00:00' })).toBe(label);
  expect(sourceLabelFor({ url: base.replace('latest-news', 'election-2026'), title: 'Pelham’s blue wave reaches the Manor', published_at: '2026-11-05T22:00:09+00:00' })).toBe(label);
  // Party names or loaded words: a generic label with the New York date.
  const at = (title, published_at = '2026-11-04T03:00:00Z') => sourceLabelFor({ url: 'https://pelhamexaminer.com/99999/latest-news/x/', title, published_at });
  expect(at('Democrats sweep the Village')).toBe('Pelham Examiner report, November 3, 2026');
  expect(at('Republican slate announced')).toBe('Pelham Examiner report, November 3, 2026');
  expect(at('Neighborhood Party unveils platform')).toBe('Pelham Examiner report, November 3, 2026');
  expect(at('County-wide election turns into ‘debacle’')).toBe('Pelham Examiner report, November 3, 2026');
  expect(at('A red wave? Not here', null)).toBe('Pelham Examiner report');
  // Ordinary headlines are left alone.
  expect(at('Wild day at polling places ends with Pelham Police taking 10 cases of paper ballots to Ardsley')).toBe('Wild day at polling places ends with Pelham Police taking 10 cases of paper ballots to Ardsley');
});

test('sources — the label replaces the headline before the model sees it, so it cannot be quoted', () => {
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  // Applied to retrieved rows, which feed both the context block and the Sources line.
  expect(fn).toContain('if (rows.length) return rows.map(withSourceLabel);');
  const { withSources } = require('../netlify/functions/ask-pelham')._test;
  const row = { url: 'https://pelhamexaminer.com/85683/latest-news/x/', title: 'Pelham Examiner — election results report, November 5, 2026' };
  const out = withSources('Totals are on the card.\nUSED_SOURCES: 1', [row]);
  expect(out).toContain('• Pelham Examiner — election results report, November 5, 2026 — https://pelhamexaminer.com/85683/latest-news/x/');
  expect(out).not.toMatch(/blue wave|Democrats hold off/i);
});

test('prompt — each board\'s meeting schedule, from the site, with "confirm on the calendar"', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(prompt).toContain('## When the boards meet');
  expect(flat).toContain('always add that meetings can move');
  expect(flat).toContain('- Village of Pelham Board of Trustees: 2nd & 4th Tuesday of each month (Regular at 8pm');
  expect(flat).toContain('Location: Village Hall, 200 Fifth Ave, 1st floor Meeting Room.');
  expect(flat).toContain('- Village of Pelham Manor Board of Trustees: 2nd and 4th Monday of each month at 8:15pm.');
  expect(flat).toContain('- Town of Pelham Town Board: Monthly.');
  expect(flat).toContain('- Pelham Board of Education: Monthly + special budget sessions');
  // No guessing a schedule, place or contact detail the prompt does not give.
  expect(flat).toContain('Never state when, where or how often a body meets, or give a phone number, email or address for it, unless that detail is in this prompt.');
  expect(flat).toContain('Never estimate or fill a gap with a guess such as "roughly monthly"');
});


test('sources — results-report overrides win over whatever the pipeline stores, and carry no totals', () => {
  const { sourceLabelFor, summaryFor } = require('../netlify/functions/ask-pelham')._test;
  const superseded = "superseded by the Westchester County Board of Elections' official results, updated Nov 25, 2026";
  const u83 = 'https://pelhamexaminer.com/85683/latest-news/anything/';
  const neutral = `Examiner report of early results in the Village of Pelham, Pelham Manor and Town of Pelham races. Its totals are ${superseded}.`;
  expect(sourceLabelFor({ url: u83, title: 'Mohan and Miller beat Wolfgang, Borsella; Democrats hold off challengers' }))
    .toBe(`Pelham Examiner — election results report, November 5, 2026 (${superseded})`);
  const u777 = 'https://pelhamexaminer.com/85777/latest-news/breda-and-joe-the-election-in-pelham-manor-aint-over-til-its-over/';
  expect(sourceLabelFor({ url: u777, title: 'Breda and Joe: the election in Pelham Manor ain’t over ’til it’s over!' }))
    .toBe(`Pelham Examiner report, November 8, 2026 (${superseded})`);
  expect(summaryFor({ url: u777, summary: 'Republican Neighborhood Party candidates ... are contesting the results ... a mandatory recount possible' }))
    .toBe(`Examiner report on the Pelham Manor trustee race, November 8, 2026. Its totals are ${superseded}.`);
  const u942 = 'https://pelhamexaminer.com/85942/latest-news/democrats-ryan-kurtz-and-chris-dlutowski-now-certain-of-victory-in-pelham-manor-trustee-race/';
  expect(sourceLabelFor({ url: u942, title: 'Democrats Ryan Kurtz and Chris Dlutowski now certain of victory in Pelham Manor trustee race' }))
    .toBe(`Pelham Examiner — Pelham Manor trustee race report, November 12, 2026, updated November 13 (${superseded})`);
  const s942 = summaryFor({ url: u942, summary: 'Democrats Kurtz and Dlutowski are certain of victory.' });
  expect(s942).toBe(`Examiner report on the Pelham Manor trustee race, November 12, 2026, updated November 13. Its totals are ${superseded}.`);
  // No totals, pending count, outcome or party label in any of them.
  for (const text of [neutral, s942, summaryFor({ url: u777 })]) {
    expect(text).not.toMatch(/\d,\d{3}|unofficial|tally|uncounted|won|democrat|republican|certain of victory/i);
  }
  expect(summaryFor({ url: u83, summary: 'Democrats swept all contested races in Pelham.' })).toBe(neutral);
  expect(summaryFor({ url: u83.replace('latest-news', 'election-2026'), summary: 'Preliminary results.' })).toBe(neutral);
  expect(summaryFor({ url: 'https://pelhamexaminer.com/85639/latest-news/x/', summary: 'Ballots went to Ardsley.' })).toBe('Ballots went to Ardsley.');
  expect(sourceLabelFor({ url: 'https://pelhamexaminer.com/85639/latest-news/wild-day/', title: 'Wild day at polling places ends with Pelham Police taking 10 cases of paper ballots to Ardsley; counting to begin Wednesday morning' }))
    .toBe('Pelham Examiner report, November 4, 2026');
});

test('schedule reminder — added next to meeting questions, with the confirm-on-the-calendar line', () => {
  const { isScheduleQuestion, withExaminerContext } = require('../netlify/functions/ask-pelham')._test;
  for (const q of ['When does the Village of Pelham Board of Trustees meet?', 'When is the next Pelham Manor board meeting?',
    'What is the Board of Education meeting schedule?', 'Where does the Town Council meet?']) {
    expect(isScheduleQuestion(q), q).toBe(true);
  }
  for (const q of ['Who won the Village of Pelham trustee race?', 'What happened with the voting machines?', 'When is bulk trash pickup?']) {
    expect(isScheduleQuestion(q), q).toBe(false);
  }
  const msgs = [{ role: 'user', content: 'When does the Town board meet?' }];
  const out = withExaminerContext(msgs, [], null, false, true)[0].content;
  expect(out.replace(/\s+/g, ' ')).toContain('"Meetings can move; confirm on the board\'s calendar at <website>."');
  expect(out.endsWith('When does the Town board meet?')).toBe(true);
  expect(withExaminerContext(msgs, [], null, false, false)).toBe(msgs);
});

test('prompt — full titles, and each body\'s official pages from bodies.json', () => {
  const prompt = require('../netlify/functions/system-prompt');
  const flat = prompt.replace(/\s+/g, ' ');
  expect(flat).toContain('Lindsey Luft is the Village Manager/Clerk of Pelham Manor, not "Village Clerk". Never shorten, merge or paraphrase a title.');
  expect(prompt).toContain("## Each body's official pages");
  expect(flat).toContain('- Village of Pelham: website https://www.pelhamny.gov.');
  expect(flat).toContain('Meeting Agendas: https://www.pelhamny.gov/AgendaCenter');
  expect(flat).toContain('Meeting Agendas: https://www.pelhammanor.gov/AgendaCenter');
  expect(flat).toContain('- Westchester County: website https://www.westchestercountyny.gov.');
  expect(flat).toContain("never guess a page address");
  expect(flat).toContain('never say a page posts agendas or minutes unless its label says "Agendas".');
});

test('results — one data block of official totals; the card paragraph and the prompt carry exactly its totals', () => {
  const e = require('../content/elections.json');
  const res = e.results;
  const name = (id) => e.candidates.find((c) => c.id === id).name;
  const card = require('../content/issues.json').issues.find((i) => i.id === 'november-2026-elections').description;
  const para = card.split('<br><br>')[0];
  expect(para.startsWith('<strong>Official results &mdash; {{results:town-supervisor}}:</strong>')).toBe(true);
  expect(para).not.toMatch(/unofficial|certified|tally|recount|Democrat|Republican|Neighborhood Party/i);
  // One attribution for every race; no review date; no Examiner outcome or update lines.
  expect(res.review_by).toBeUndefined();
  for (const race of res.races) {
    expect(race.attribution, race.id).toBe('{{fact:election-results-snapshot-2026}}');
    expect(race.examiner_outcome, race.id).toBeUndefined();
    expect(race.update_note, race.id).toBeUndefined();
  }
  expect(res.source.url).toBe('https://www.westchestercountyny.gov/boe');
  const snap = require('../content/facts.json').facts.find((f) => f.id === 'election-results-snapshot-2026');
  expect(snap.display).toBe('Westchester County Board of Elections, official results, updated Nov 25, 2026');
  const prompt = require('../netlify/functions/system-prompt').replace(/\s+/g, ' ');
  let pairs = 0;
  for (const race of res.races) {
    for (const t of race.totals) {
      const n = name(t.candidate_id);
      const v = t.votes.toLocaleString('en-US');
      expect(para, `${n} on the card`).toContain(`${n} ${v}`);
      expect(prompt, `${n} in the prompt`).toContain(`${n} ${v}`);
      pairs += 1;
    }
  }
  // Every "Name 1,234" pair on the card is one from the block, and no others.
  const onCard = para.match(/[A-Z][a-z]+ [A-Z][a-z]+ \d{1,3}(,\d{3})*/g) || [];
  expect(onCard.length).toBe(pairs);
  expect(prompt).toContain('cite as elections#results');
  // The verified totals, digit for digit.
  const flat = Object.fromEntries(res.races.flatMap((r) => r.totals.map((t) => [t.candidate_id, t.votes])));
  expect(flat).toEqual({
    'theresa-mohan': 3662, 'scott-wolfgang': 1493, 'eileen-miller': 3542, 'maureen-borsella': 1618,
    'kristen-burke': 1815, 'krystal-howell': 1767, 'russell-solomon': 1726, 'paul-anzilotti': 877, 'arthur-long': 844, 'everitt-speros': 836,
    'ryan-kurtz': 1498, 'chris-dlutkowski': 1489, 'breda-bennett': 1430, 'joe-liberatore': 1359,
  });
});

test('answers — bracketed source markers never reach the reader; quotes exact; cable attributed to the Oct 27 meeting', () => {
  const { stripSourceMarkers } = require('../netlify/functions/ask-pelham')._test;
  expect(stripSourceMarkers('Police Chief Sanzo [name unconfirmed in the record] said so.')).toBe('Police Chief Sanzo said so.');
  expect(stripSourceMarkers('A parade on October 30 [VERIFY]; and a 10K [verify] on Sunday.')).toBe('A parade on October 30; and a 10K on Sunday.');
  expect(stripSourceMarkers('See [the card] for details.')).toBe('See [the card] for details.');
  const flat = require('../netlify/functions/system-prompt').replace(/\s+/g, ' ');
  expect(flat).toContain('Never print [VERIFY] or any other bracketed note from a source in an answer.');
  expect(flat).toContain('For a person marked [VERIFY], leave the name out and use the title alone ("the Police Chief").');
  expect(flat).toContain('quote a statement exactly as your source gives it, in quotation marks, or leave it out.');
  expect(flat).toContain('say it was reported at the October 27 meeting (cite as meetings#pelham-board-oct27-2026), never as a current listing.');
  expect(flat).not.toContain('names marked [VERIFY] are unconfirmed, so say so');
});

test('results — a results question always cites elections#results; BOE calendar link from bodies.json', () => {
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  expect(fn).toContain("...(isResultsQuestion(question) ? ['elections#results'] : []),");
  const { withSources } = require('../netlify/functions/ask-pelham')._test;
  const out = withSources('Totals are on the card.\nUSED_SOURCES: issues#november-2026-elections', [], ['elections#results']);
  expect(out).toContain('• Pelham Engagement Project — Election results (official, Westchester County Board of Elections) — https://pelhamengagementproject.org/elections#results');
  const cal = 'https://www.pelhamschools.org/board-of-education/meetings-and-coffee/board-of-education-calendar';
  const schools = require('../content/bodies.json').bodies.find((b) => b.id === 'pelham-schools');
  expect(schools.source_links.map((s) => s.url)).toContain(cal);
  const flat = require('../netlify/functions/system-prompt').replace(/\s+/g, ' ');
  expect(flat).toContain(`Board of Education Calendar: ${cal}`);
  expect(flat).toContain(`Location: District offices / Pelham Middle School. Calendar: ${cal}`);
  expect(flat).toContain('never say what a page contains or links to beyond that label');
});

test('lookup reminder — added next to "where do I find" and "how do I contact" questions', () => {
  const { isLookupQuestion, withExaminerContext } = require('../netlify/functions/ask-pelham')._test;
  for (const q of ['Where do I find Board of Education agendas?', 'How do I contact the Board of Elections?',
    'Where can I find the Village budget?', 'What are the Town Clerk\'s hours?', 'Where are the minutes for the Manor board?',
    'What is the phone number for the Village Clerk?']) {
    expect(isLookupQuestion(q), q).toBe(true);
  }
  for (const q of ['Who won the Village of Pelham trustee race?', 'What happened with the voting machines?',
    'Why is the Village budget so much higher?', 'When does the Town board meet?']) {
    expect(isLookupQuestion(q), q).toBe(false);
  }
  const msgs = [{ role: 'user', content: 'How do I contact the Board of Elections?' }];
  const out = withExaminerContext(msgs, [], null, false, false, true)[0].content.replace(/\s+/g, ' ');
  expect(out).toContain('Describe each link only by its label: never say what a page contains, will have or links to, or where something is "typically posted".');
  expect(out).toContain("If a detail is not in the site's data, say so plainly and give the link to that body's website.");
  expect(out.endsWith('How do I contact the Board of Elections?')).toBe(true);
});

test('results reminder — fires on Manor, ballot and recount questions, not on budget or trash', () => {
  const { isResultsQuestion } = require('../netlify/functions/ask-pelham')._test;
  for (const q of ['Who won the Pelham Manor trustee race?', 'Did Breda Bennett lose?', 'Did Kurtz and Dlutowski win?',
    'Is the Manor result final?', 'How many ballots are left to count?', 'What does Bennett need to win?',
    'Will there be a recount?', 'Who won the Village of Pelham trustee race?']) {
    expect(isResultsQuestion(q), q).toBe(true);
  }
  for (const q of ['What is the final village budget?', 'When is bulk trash pickup in Pelham Manor?']) {
    expect(isResultsQuestion(q), q).toBe(false);
  }
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  const reminder = fn.slice(fn.indexOf('const RESULTS_REMINDER = ['), fn.indexOf("].join('\\n');", fn.indexOf('const RESULTS_REMINDER = [')));
  const { withExaminerContext } = require('../netlify/functions/ask-pelham')._test;
  const given = withExaminerContext([{ role: 'user', content: 'Who won?' }], [], null, true)[0].content.replace(/\s+/g, ' ');
  expect(given).toContain('official totals on the elections issue card, attributed in these words: "Westchester County Board of Elections, official results, updated Nov 25, 2026".');
  expect(given).toContain('State the totals and the order of the candidates as facts, highest first, with the number of seats in the race');
  expect(given).toContain('Never say "won", "win", "winner", "lost", "defeated", "beat", "conceded" or "elected" in your own voice');
  expect(reminder).not.toMatch(/unofficial|certified|final tally|65|democrat|republican|certain of victory|extremely unlikely|150/i);
  expect(reminder).not.toContain('Kurtz and Dlutowski defeated');
});

test('recount and results questions — no claim about a recount; the Examiner results reports never given or cited for results', () => {
  const { isRecountQuestion, isManorResultsQuestion, withExaminerContext } = require('../netlify/functions/ask-pelham')._test;
  expect(isRecountQuestion('Will there be a recount?')).toBe(true);
  expect(isRecountQuestion('Who won the Pelham Manor trustee race?')).toBe(false);
  for (const q of ['Will there be a recount?', 'How many ballots are left to count?', 'Who won the Pelham Manor trustee race?',
    'Is the Manor result final?', 'Did Breda Bennett lose?', 'Did Kurtz and Dlutowski win?']) {
    expect(isManorResultsQuestion(q), q).toBe(true);
  }
  for (const q of ['Who won the Village of Pelham trustee race?', 'Who won Town Clerk?', 'Where can I see the election results?']) {
    expect(isManorResultsQuestion(q), q).toBe(false);
  }
  const msgs = [{ role: 'user', content: 'Will there be a recount?' }];
  const out = withExaminerContext(msgs, [], null, 'recount')[0].content.replace(/\s+/g, ' ');
  expect(out).toContain('Do not say whether there was or will be a recount.');
  expect(out).toContain('attributed in these words: "Westchester County Board of Elections, official results, updated Nov 25, 2026", and point to westchestercountyny.gov/boe.');
  expect(out).not.toMatch(/within 20 votes|not yet official|unofficial/);
  const fn = require('fs').readFileSync(require('path').join(__dirname, '..', 'netlify', 'functions', 'ask-pelham.js'), 'utf8');
  expect(fn).toContain("const SUPERSEDED_FOR_RESULTS = ['examiner:85683', 'examiner:85777', 'examiner:85942'];");
  expect(fn).toContain('.filter((a) => !(resultsQuestion && SUPERSEDED_FOR_RESULTS.includes(examinerArticleKey(a.url))));');
  expect(fn).toContain("...(manorResults ? ['issues#november-2026-elections'] : []),");
});

test('elections card — no party labels and no private residents named; Examiner attribution kept', () => {
  const card = require('../content/issues.json').issues.find((i) => i.id === 'november-2026-elections');
  const text = `${card.description} ${card.sources.map((s) => s.label).join(' ')}`;
  expect(text).not.toMatch(/\b(Democrat\w*|Republican\w*|Neighborhood Party)\b/);
  expect(text).not.toMatch(/Cardwell|Shekane/);
  expect(card.description).toContain('Ahead of the election, a Pelham Manor resident who ran for Mayor in 2025 submitted affidavits');
  expect(card.description).toContain('(Pelham Examiner, October 26, 2026)');
  expect(card.description).toContain('(Pelham Examiner, November 2, 2026)');
});
