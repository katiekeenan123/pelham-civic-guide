#!/usr/bin/env node
//
// Pelham Civic Guide — single source of truth build.
//
// Reads content/*.json (+ the 18 meeting partials and prompt-template.md) and
// regenerates the parts of index.html marked with BUILD anchors, plus the
// Ask Pelham system prompt. Nothing outside an anchor is touched.
//
//   node scripts/build.js            write index.html and the system prompt
//   node scripts/build.js --check    generate in memory, exit 1 on any diff
//
// --check is the CI guard: it fails if the committed output does not match
// what the content files produce, which catches someone hand-editing
// generated HTML instead of the JSON behind it.
//
//   node scripts/build.js --verify-sources   (npm run verify:sources)
//
// Checks every cited URL over the network and reports what came back. It never
// writes files and always exits 0: run it before a major content update or a
// launch, not on every build.
//
// Phases:
//   1  load + validate (ajv 2020-12), foreign keys, token resolution
//   2  generate the system prompt as a JS module
//   3  run the nine HTML generators
//   4  splice the results into index.html between its BUILD anchors
//   5  validate the output and print a summary

'use strict';

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv/dist/2020');
const addFormats = require('ajv-formats');

const ROOT = path.resolve(__dirname, '..');
const CONTENT = path.join(ROOT, 'content');
const CHECK = process.argv.includes('--check');

const p = (...s) => path.join(ROOT, ...s);
const read = (f) => fs.readFileSync(f, 'utf8');
const readJson = (f) => JSON.parse(read(f));

// Files whose content is data. Each must have a matching schema sidecar.
const DATA_FILES = [
  'facts', 'bodies', 'officials', 'issues', 'elections',
  'meetings', 'sources', 'taxes', 'quick-reference', 'hero', 'pages',
];

let errors = [];
const fail = (where, msg) => errors.push(`${where}: ${msg}`);

// ── [VERIFY] markers never reach a public page ───────────────────────────
// A [VERIFY] marker (bare, or a <span class="verify-flag">) is a note to the
// editor that a name or figure is unconfirmed. Resolve it against a published
// source, or reword so the page does not depend on it, before publishing.
//
// Meetings published before this check existed still show markers. They are
// listed here until each page is cleaned; the build fails if a listed page no
// longer has any, so remove its id when you clean it. Never add an id.
const VERIFY_MARKER_EXCEPTIONS = [
  'pelham-board-dec8-2026', 'pelham-board-nov24-2026', 'pelham-board-nov10-2026',
  'pelham-board-oct2026', 'pelham-board-sep22-2026', 'pelham-board-sep2026',
  'manor-board-nov23-2026', 'manor-board-nov9-2026', 'manor-board-oct26-2026',
  'manor-board-oct2026', 'manor-board-sep28-2026',
  'town-council-dec2026', 'town-council-nov2026', 'town-council-oct2026',
  'board-of-ed-nov18-2026', 'board-of-ed-nov4-2026', 'board-of-ed-oct21-2026',
  'board-of-ed-oct2026', 'board-of-ed-sep2026',
];
// Counts "[VERIFY]" / "[VERIFY: ...]" in any case; a verify-flag span with
// no bracketed text still counts once, so an empty badge cannot slip through.
const countVerifyMarkers = (text) => {
  const s = String(text || '');
  const brackets = (s.match(/\[\s*VERIFY\b/gi) || []).length;
  return brackets || (s.match(/class="verify-flag"/g) || []).length;
};

// Returns error strings (empty when clean). `readFile` maps a content path to
// its text, so tests can feed sample pages without touching disk.
function verifyMarkerErrors(meetings, readFile, exceptions = VERIFY_MARKER_EXCEPTIONS) {
  const out = [];
  const known = new Set(exceptions);
  for (const m of meetings) {
    if (m.status !== 'published') continue;
    let n = 0;
    const where = [];
    for (const k of ['exec_summary_file', 'detailed_summary_file', 'transcript_file']) {
      if (!m[k]) continue;
      const c = countVerifyMarkers(readFile(m[k]));
      if (c) { n += c; where.push(`${m[k]} (${c})`); }
    }
    for (const [k, v] of Object.entries(m)) {
      const c = typeof v === 'string' ? countVerifyMarkers(v) : 0;
      if (c) { n += c; where.push(`meetings.json ${k} (${c})`); }
    }
    if (n && !known.has(m.id)) {
      out.push(`${m.id} → ${n} [VERIFY] marker(s) would be published: ${where.join(', ')}. `
        + 'Confirm each against a published source or reword without it.');
    } else if (!n && known.has(m.id)) {
      out.push(`${m.id} → has no [VERIFY] markers left; remove it from VERIFY_MARKER_EXCEPTIONS in scripts/build.js.`);
    }
  }
  return out;
}

// Maintainer comments removed from partials on the way into index.html.
const stripped = [];

// ── html helpers ───────────────────────────────────────────────────────────
// Content fields carry a deliberate safe subset of HTML (<strong>, <em>, <a>,
// <br>), so prose is emitted raw. Only values that should never contain markup
// — URLs, ids, class fragments — go through esc().
const esc = (s) =>
  String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const indent = (block, pad) =>
  block.split('\n').map((l) => (l.trim() ? pad + l : l)).join('\n');

// Maintainer comments in the meeting partials are notes to whoever edits the
// file, not content for readers, so they are dropped on the way into
// index.html. The partial keeps them — it is the source of truth, and an
// unresolved REVIEW flag should stay visible to anyone opening that file.
//
// Matched on the comment's first word rather than a literal "<!-- REVIEW:"
// prefix: the flags in the July partials open with a newline and read
// "REVIEW FLAG - ...", so a strict prefix match would silently strip nothing.
// Leading whitespace and the colon are both optional.
const MAINTAINER_COMMENT = /<!--\s*(REVIEW|NOTE|BUILD)\b[\s\S]*?-->\n?/gi;

function stripMaintainerComments(text, file, stats) {
  return text.replace(MAINTAINER_COMMENT, (m) => {
    const kind = /<!--\s*([A-Z]+)/i.exec(m)[1].toUpperCase();
    stats.push({ file, kind });
    return '';
  });
}

// =========================================================================
// PHASE 1 — load and validate
// =========================================================================
function phase1() {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);

  const data = {};
  for (const name of DATA_FILES) {
    const dataPath = p('content', `${name}.json`);
    const schemaPath = p('content', 'schema', `${name}.schema.json`);
    if (!fs.existsSync(schemaPath)) {
      fail(name, `no schema sidecar at content/schema/${name}.schema.json`);
      continue;
    }
    const doc = readJson(dataPath);
    const validate = ajv.compile(readJson(schemaPath));
    if (!validate(doc)) {
      for (const e of validate.errors) {
        fail(`${name}.json`, `${e.instancePath || '(root)'} ${e.message}`);
      }
    }
    data[name] = doc;
  }
  if (errors.length) return data;

  // ── foreign keys ────────────────────────────────────────────────────────
  const bodyIds = new Set(data.bodies.bodies.map((b) => b.id));
  const factIds = new Set(data.facts.facts.map((f) => f.id));

  const checkBody = (file, id, ref) => {
    if (ref && !bodyIds.has(ref)) fail(`${file}.json`, `${id} → unknown governing_body "${ref}"`);
  };
  data.officials.officials.forEach((o) => checkBody('officials', o.id, o.governing_body));
  data.meetings.meetings.forEach((m) => checkBody('meetings', m.id, m.governing_body));
  data.elections.races.forEach((r) => checkBody('elections', r.id, r.body));
  data.issues.issues.forEach((i) => i.governing_body.forEach((g) => checkBody('issues', i.id, g)));
  data['quick-reference'].entries.forEach((q) => q.governing_body.forEach((g) => checkBody('quick-reference', q.id, g)));
  data.sources.sources.forEach((s) => checkBody('sources', s.id, s.governing_body));
  data.taxes.bars.forEach((b) => checkBody('taxes', b.id, b.governing_body));
  data.taxes.explainers.forEach((e) => checkBody('taxes', e.id, e.governing_body));
  ((data.taxes.comparison || {}).entries || []).forEach((e) => checkBody('taxes', e.id, e.governing_body));

  // An "N-member" board size in a Governing Body row must match the elected
  // seats in officials.json — the school card once said 9 against a roster of 7.
  data.bodies.bodies.forEach((b) => {
    const row = (b.detail_rows || []).find((x) => x.key === 'Governing Body');
    const m = row && /^(\d+)-member\b/.exec(row.value);
    if (!m) return;
    const elected = data.officials.officials.filter((o) => o.governing_body === b.id && o.seat_type === 'elected').length;
    if (Number(m[1]) !== elected) fail('bodies.json', `${b.id} says a ${m[1]}-member board but officials.json has ${elected} elected seats`);
  });
  // "Mayor + N Trustees" must match the elected seats in officials.json.
  data.bodies.bodies.filter((b) => b.type === 'village' && b.composition).forEach((b) => {
    const m = /^Mayor \+ (\d+) Trustees$/.exec(b.composition);
    const elected = data.officials.officials.filter((o) => o.governing_body === b.id && o.seat_type === 'elected').length;
    if (!m) fail('bodies.json', `${b.id}.composition should read "Mayor + N Trustees"`);
    else if (Number(m[1]) !== elected - 1) fail('bodies.json', `${b.id}.composition says ${m[1]} trustees but officials.json has ${elected - 1} besides the mayor`);
  });
  data.bodies.bodies.forEach((b) => {
    const bd = b.budget && b.budget.breakdown;
    if (bd && !bd.single_fund) for (const k of ['operating_fact_ref', 'capital_fact_ref']) {
      if (!factIds.has(bd[k])) fail('bodies.json', `${b.id}.budget.breakdown.${k} → unknown fact "${bd[k]}"`);
    }
  });
  data.bodies.bodies.forEach((b) => {
    if (b.budget && !factIds.has(b.budget.fact_ref)) {
      fail('bodies.json', `${b.id}.budget.fact_ref → unknown fact "${b.budget.fact_ref}"`);
    }
  });

  // An issue's latest meeting coverage must point at a meeting the site
  // actually publishes, or the card links to a summary that is not there.
  const publishedMeetings = new Set(data.meetings.meetings.filter((m) => m.status === 'published').map((m) => m.id));
  data.issues.issues.forEach((i) => {
    const u = i.last_meeting_update;
    if (u && !publishedMeetings.has(u.meeting_id)) {
      fail('issues.json', `${i.id}.last_meeting_update → "${u.meeting_id}" is not a published meeting in meetings.json`);
    }
  });

  const raceIds = new Set(data.elections.races.map((r) => r.id));
  data.elections.candidates.forEach((c) => {
    if (!raceIds.has(c.race_id)) fail('elections.json', `${c.id} → unknown race_id "${c.race_id}"`);
    // Every slot of the template must be present, so a candidate cannot be
    // rendered through a shorter shape than the one beside them. null is a
    // valid value — an absent KEY is not, because it would silently skip the
    // "not found in the public record" line the template depends on.
    for (const [key] of PROFILE_SLOTS) {
      if (!(key in c.profile)) fail('elections.json', `${c.id} → profile missing "${key}"`);
    }
    // A "no statement published" note must not outlive the statement.
    if (c.no_statement_as_of && c.profile.why_running) {
      fail('elections.json', `${c.id} → no_statement_as_of is set but why_running has content; remove the note`);
    }
  });

  // ── no citation may point at a site's front door ────────────────────────
  // A source audit found seven fields citing pelhamexaminer.com itself rather
  // than an article — five of them on tax or budget figures, which are the
  // numbers most likely to be challenged. A front page is not evidence: it
  // changes daily and cannot support the claim attached to it.
  // Scoped to the Examiner deliberately. A government front page at least
  // leads to a stable document tree; a news front page is a moving feed, and
  // it was where every one of the seven bad citations pointed.
  const FRONT_DOORS = ['https://pelhamexaminer.com', 'https://www.pelhamexaminer.com'];
  const isFrontDoor = (u) => FRONT_DOORS.includes(String(u || '').replace(/\/+$/, ''));
  data.facts.facts.forEach((f) => {
    if (isFrontDoor((f.source || {}).url)) {
      fail('facts.json', `${f.id} → cites a site front page, not a document: ${f.source.url}`);
    }
  });
  data.issues.issues.forEach((i) => {
    i.sources.forEach((s) => {
      if (isFrontDoor(s.url)) {
        fail('issues.json', `${i.id} → cites a site front page, not an article: ${s.url}`);
      }
    });
  });
  data.elections.candidates.forEach((c) => {
    if (isFrontDoor(c.source_url)) {
      fail('elections.json', `${c.id} → cites a site front page, not an article: ${c.source_url}`);
    }
  });

  // ── meeting partials exist ──────────────────────────────────────────────
  for (const m of data.meetings.meetings) {
    if (m.status !== 'published') continue;
    for (const k of ['exec_summary_file', 'detailed_summary_file', 'transcript_file']) {
      if (!m[k]) fail('meetings.json', `${m.id}.${k} is null but status is "published"`);
      else if (!fs.existsSync(p(m[k]))) fail('meetings.json', `${m.id}.${k} → missing file ${m[k]}`);
    }
  }

  // ── no [VERIFY] markers on public pages ─────────────────────────────────
  const readIfThere = (f) => (fs.existsSync(p(f)) ? read(p(f)) : '');
  verifyMarkerErrors(data.meetings.meetings, readIfThere).forEach((e) => fail('meetings.json', e));
  for (const f of DATA_FILES.filter((x) => x !== 'meetings')) {
    const c = countVerifyMarkers(read(p('content', `${f}.json`)));
    if (c) fail(`${f}.json`, `${c} [VERIFY] marker(s) would be published; confirm or reword.`);
  }
  for (const f of fs.readdirSync(p('content', 'pages')).filter((x) => x.endsWith('.html'))) {
    const c = countVerifyMarkers(read(p('content', 'pages', f)));
    if (c) fail(`pages/${f}`, `${c} [VERIFY] marker(s) would be published; confirm or reword.`);
  }

  return data;
}

// ── token resolution ───────────────────────────────────────────────────────
// {{fact:<id>}} resolves to that fact's `display`. Unknown tokens are a build
// error naming the token and where it came from, never a silent passthrough.
function makeResolver(facts, results) {
  const byId = new Map(facts.facts.map((f) => [f.id, f]));
  const used = new Map();
  const races = new Map(((results && results.races) || []).map((x) => [x.id, x]));

  // {{fact:id}} → display, {{fact:id.short}} → display_short (falling back to
  // display). The short form exists because the same fact is legitimately
  // written two ways: "November 3, 2026" in prose, "Nov 3, 2026" in a
  // voter-info box.
  const resolve = (text, where) => {
    if (typeof text !== 'string') return text;
    // {{results:<race id>}} -> the race's one attribution phrase from the
    // elections.json results block (which may itself carry fact tokens).
    text = text.replace(/\{\{results:([a-z0-9-]+)\}\}/g, (whole, id) => {
      const race = races.get(id);
      if (!race) {
        fail(where, `unresolved token ${whole}`);
        return whole;
      }
      return race.attribution;
    });
    return text.replace(/\{\{fact:([a-z0-9-]+)(\.short)?\}\}/g, (whole, id, short) => {
      const f = byId.get(id);
      if (!f) {
        fail(where, `unresolved token ${whole}`);
        return whole;
      }
      if (!used.has(id)) used.set(id, new Set());
      used.get(id).add(where);
      return short ? (f.display_short || f.display) : f.display;
    });
  };
  resolve.used = used;
  resolve.byId = byId;
  return resolve;
}


const NL = '\n';

// Prompt blocks are plain text; content fields carry a little inline HTML.
const plain = (t) => String(t)
  .replace(/<br\s*\/?>/gi, ' ')
  .replace(/<[^>]+>/g, '')
  .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
  .replace(/\s+/g, ' ')
  .trim();

// =========================================================================
// PHASE 2 — system prompt
// =========================================================================
// The Ask Pelham allowlist. The prompt is filtered against it at build time,
// so the model never sees a URL it is not allowed to cite; the function
// enforces it again at retrieval and citation time.
const { isAllowedSource } = require(p('netlify', 'functions', 'allowed-sources.js'));
const URL_IN_PROMPT = /https?:\/\/[^\s<>"')\]]+/g;
// URLs removed from the prompt at build time, written to blocked-at-build.txt.
const promptBlocked = new Map();
function blockAtBuild(url, where) {
  if (!promptBlocked.has(url)) promptBlocked.set(url, new Set());
  promptBlocked.get(url).add(where);
}

function buildPrompt(data, r) {
  let t = read(p('content', 'prompt-template.md'));

  // Strip the maintainer header: everything above the first horizontal rule is
  // instructions for whoever edits the template, not for the model.
  const rule = t.indexOf('\n---\n');
  if (rule === -1) fail('prompt-template.md', 'missing the `---` divider that ends the maintainer header');
  t = rule === -1 ? t : t.slice(rule + 5).trimStart();

  const blocks = {
    'current-issues': () => {
      const out = ['The issues the site is actively tracking. Each is sourced; cite the source when you use one.'];
      for (const i of sortedIssues(data)) {
        out.push(`- ${plain(r(i.title, 'issues.json'))} [${i.status}: ${plain(r(i.status_label, 'issues.json'))}] (cite as issues#${i.id})`);
        out.push(`    ${plain(r(i.description, 'issues.json'))}`);
        // Vetted sources only. Campaign statements, press releases, letters
        // and recordings stay on the card for readers but are not given to
        // the model; it cites the card itself (issues#<id>).
        for (const s of i.sources) {
          if (!/^https?:/.test(s.url)) continue;
          if (!isAllowedSource(s.url)) { blockAtBuild(s.url, `issues.json ${i.id}`); continue; }
          out.push(`    Source: ${s.label}${s.date ? ` (${s.date})` : ''} ${s.url}`);
        }
        // Lets the assistant answer "what's the latest on X?" with the
        // meeting that last covered it, and send the reader to that summary.
        const u = i.last_meeting_update;
        const m = u && data.meetings.meetings.find((x) => x.id === u.meeting_id);
        if (m) {
          out.push(`    Recent meeting coverage: discussed at ${m.title} (${m.date}) — ${plain(r(u.note, 'issues.json'))} Summary: /meetings#${m.id}`);
        }
      }
      return out.join(NL);
    },

    elections: () => {
      const e = data.elections;
      const out = [`The general election was held ${r('{{fact:election-date-2026}}', 'elections.json')}. Races and candidates as they stood during the campaign:`];
      const ballotLines = e.candidates.filter((c) => c.party).map((c) => `  - ${c.name}: ${c.party}`);
      for (const race of e.races) {
        const body = data.bodies.bodies.find((b) => b.id === race.body);
        const seats = race.show_seats === false ? '' : `, ${race.seats} seat(s)`;
        out.push(`  ${body.name} — ${race.title}${seats}, ${race.term_length}${race.badge ? ` (${race.badge})` : ''}`);
        if (race.context) out.push(`    Context: ${plain(r(race.context, 'elections.json'))}`);
        // Stated outright: candidates running together are otherwise
        // described as a slate of incumbents even when one is not.
        const inRace = e.candidates.filter((x) => x.race_id === race.id);
        const incumbents = inRace.filter((x) => x.incumbent).map((x) => x.name);
        const others = inRace.filter((x) => !x.incumbent).map((x) => x.name);
        out.push(`    Incumbents in this race: ${incumbents.join(', ') || 'none'}. Not incumbents in this race: ${others.join(', ') || 'none'}. Never call a candidate in the second list an incumbent, even if they run alongside incumbents or hold another office.`);
        for (const c of inRace) {
          const office = c.office ? ` for ${c.office}` : '';
          // Party is listed separately, under "Ballot lines", so the model
          // does not label candidates by party unless asked.
          out.push(`    - ${c.name}${office}${c.incumbent ? ' — INCUMBENT' : ' — NOT an incumbent in this race'}: ${plain(r(c.meta, 'elections.json'))}`);
          // The same six slots the page renders, so the model cannot describe
          // one candidate in more depth than the record supports. An unfilled
          // slot is stated as unfilled rather than omitted, otherwise the
          // model fills the silence from training knowledge.
          for (const [label, text] of profileSlots(c, r)) {
            out.push(`        ${label}: ${plain(text)}`);
          }
          if (isAllowedSource(c.source_url)) {
            out.push(`        Source: ${c.source_label} — ${c.source_url}`);
          } else {
            // A campaign statement or press release: the model cites this
            // site's Elections page, which summarizes it, not the statement.
            blockAtBuild(c.source_url, `elections.json ${c.id}`);
            out.push(`        Source: ${c.source_label}, as summarized on this site (cite as elections)`);
          }
        }
        // Same summaries the Candidate Debates block shows, by topic, flagged
        // as AI-generated so the model passes the caveat on and points to the
        // recording.
        for (const entry of race.debate_summary || []) {
          out.push(`    Debate summary — ${entry.title}, ${entry.date} (AI-generated from the debate recording; may contain errors; cite as elections — the Elections page links the recording):`);
          for (const topic of entry.topics) {
            const rows = debateTopicPositions(race, entry, topic, data);
            if (!rows.length) continue;
            out.push(`      ${topic.topic}:`);
            for (const { c, point } of rows) out.push(`        - ${c.name}: ${plain(r(point, 'elections.json'))}`);
          }
        }
      }
      const d = e.debates;
      if (d) {
        out.push('');
        out.push(`Candidate debates, organized by the League of Women Voters, ${r('{{fact:debates-2026}}', 'elections.json')} (source: ${d.source_label}${isAllowedSource(d.source_url) ? ` — ${d.source_url}` : ''}). After ${d.hide_after} they are over; say so rather than presenting them as upcoming.`);
        for (const ev of d.events) {
          const f = debateFact(ev, r);
          if (!f) continue;
          out.push(`  - ${ev.title}: ${plain(f.display)}. ${plain(r(f.qualifier || '', 'facts.json'))}`.trimEnd());
        }
        out.push(`  Residents submit questions to the League through its online form, linked on this site's Elections page (or the QR code printed in the Examiner article). The League vets the questions and selects a range covering different topics.${d.organizer_url ? ` The League's website: ${d.organizer_url}` : ''}`);
        out.push("  The site's Elections page lists the debates at pelhamengagementproject.org/elections#debates.");
      }
      if (ballotLines.length) {
        out.push('');
        out.push('Ballot lines (as reported). Use these only when a resident asks about party affiliation or ballot lines; otherwise refer to candidates by name:');
        out.push(...ballotLines);
      }
      return out.join(NL);
    },

    'processed-meetings': () => {
      const pub = data.meetings.meetings.filter((m) => m.status === 'published');
      const out = ['Meetings the site has processed and published summaries for. Point residents to the site for detail, and to the recording to verify.'];
      for (const m of pub) {
        const body = data.bodies.bodies.find((b) => b.id === m.governing_body);
        // The lead paragraph of the executive summary, so the model knows
        // what an earlier meeting covered and can send the reader to it; only
        // the latest meeting per board is in the prompt in full.
        const lead = (parseExec(m).summary.match(/<p>([\s\S]*?)<\/p>/) || [])[1];
        out.push(`- ${body.name}, ${m.date}${m.chair ? ` — ${m.chair}` : ''}. Summary and recording link on this site (cite as meetings#${m.id})${lead ? `. Covered: ${plain(lead)}` : ''}`);
      }
      return out.join(NL);
    },

    // The latest summary from each board, in full: the executive summary and
    // its votes. Without this the prompt only knew a meeting's date, and
    // questions about what a board discussed got "I don't have that".
    'recent-meetings': () => {
      const pub = data.meetings.meetings.filter((m) => m.status === 'published');
      const out = [];
      for (const m of latestPerBody(pub)) {
        const ex = parseExec(m);
        const paras = [...ex.summary.matchAll(/<p>([\s\S]*?)<\/p>/g)].map((x) => plain(x[1]));
        const votes = [...ex.votes.body.matchAll(/<div class="vote-row">([\s\S]*?)<\/div>/g)].map((x) => plain(x[1]));
        out.push(`### ${m.title} (cite as meetings#${m.id})`, '', ...paras.map((t) => `${t}`), '');
        if (votes.length) out.push(`Votes: ${votes.join('; ')}`, '');
      }
      return out.join(NL).trim();
    },

    'sources-used': () =>
      data.sources.sources.filter((s) => s.in_prompt !== false)
        .map((s) => `- ${s.domain} (${s.description})`).join('\n'),

    officials: () => {
      const out = [];
      for (const b of data.bodies.bodies) {
        const people = data.officials.officials
          .filter((o) => o.governing_body === b.id && o.in_prompt !== false);
        if (!people.length) continue;
        out.push(`  ${b.name.toUpperCase()}:`);
        for (const o of people) {
          const who = o.vacant ? 'VACANT' : o.name;
          const bits = [];
          if (o.term_end) bits.push(`term ends ${o.term_end}`);
          if (o.seat_type !== 'elected') bits.push(o.seat_type);
          const tail = bits.length ? ` (${bits.join('; ')})` : '';
          out.push(`    ${o.title}: ${who}${tail}`);
          if (o.phone) out.push(`      phone: ${o.phone}`);
          if (o.notes) out.push(`      note: ${r(o.notes, 'officials.json')}`);
        }
        if (b.clerk) out.push(`    Clerk's office: ${clerkLine(b.clerk)}`);
      }
      return [`Current elected officials and senior staff (roster verified ${data.officials.verified}):`,
        ...out].join('\n');
    },

    'key-facts': () => {
      const cats = [...new Set(data.facts.facts.map((f) => f.category))];
      const out = [];
      for (const c of cats) {
        const rows = data.facts.facts.filter((f) => f.category === c && f.in_prompt !== false);
        if (!rows.length) continue;
        out.push(`${c.toUpperCase()}:`);
        for (const f of rows) {
          const q = f.qualifier ? ` — ${r(f.qualifier, 'facts.json')}` : '';
          const conf = f.confidence && f.confidence !== 'verified' ? ` [${f.confidence}]` : '';
          out.push(`- ${f.fact}: ${f.display}${conf}${q} (as at ${f.as_of}; source: ${f.source.name})`);
        }
        out.push('');
      }
      // Budget structure, from the same bodies.json fields as the Gov 101
      // cards, so the model can say how a budget is organized only where the
      // site does (prompt rule 9).
      const structure = [];
      for (const b of data.bodies.bodies) {
        const bd = b.budget && b.budget.breakdown;
        if (!bd) continue;
        const total = r(`{{fact:${b.budget.fact_ref}}}`, 'bodies.json');
        if (bd.single_fund) {
          structure.push(`- ${b.name} ${b.budget.label}: ${total} general fund — ${bd.note} (source: ${bd.source.label})`);
        } else {
          const ops = r(`{{fact:${bd.operating_fact_ref}}}`, 'bodies.json');
          const cap = r(`{{fact:${bd.capital_fact_ref}}}`, 'bodies.json');
          structure.push(`- ${b.name} ${b.budget.label}: ${total} total = ${ops} operating + ${cap} capital (the capital amount is the difference between the two)`);
        }
      }
      if (structure.length) out.push('BUDGET STRUCTURE (as shown on this site\'s Gov 101 page; nothing more is known about how these budgets are organized):', ...structure, '');
      return out.join('\n').trimEnd();
    },

    'critical-facts': () =>
      data.facts.facts.filter((f) => f.caution && f.in_prompt !== false)
        .map((f) => `- ${f.fact} — ${f.display}.\n  ${r(f.caution, 'facts.json')}`).join('\n'),

    'issue-cautions': () =>
      data.issues.issues.filter((i) => i.prompt_caution)
        .map((i) => `- ${i.title}\n  ${r(i.prompt_caution, 'issues.json')}`).join('\n'),

    // The "Who to call for what?" card, so the model routes a resident to the
    // same office, number and page the card does.
    'quick-reference': () =>
      data['quick-reference'].entries.map((q) => {
        const bodies = q.governing_body
          .map((g) => data.bodies.bodies.find((b) => b.id === g).name).join(' or ');
        const bits = [`${plain(q.question)} → ${plain(q.route_to)} (${bodies})`];
        if (q.phone) bits.push(`phone ${r(q.phone, 'quick-reference.json')}`);
        if (q.note) bits.push(plain(r(q.note, 'quick-reference.json')));
        // An unvetted link (a form host, a non-government site) is not given to
        // the model; the reader finds it on this site's Gov 101 or Get Involved page.
        if (q.url && isAllowedSource(q.url)) bits.push(q.url);
        else if (q.url) {
          blockAtBuild(q.url, `quick-reference.json ${q.id}`);
          bits.push('linked on this site (pelhamengagementproject.org/gov-101 and /get-involved)');
        }
        // Schedules and dates, so "when is bulk pickup?" gets a real answer.
        const details = (q.details || []).map((d) => `    ${plain(r(d, 'quick-reference.json'))}`);
        return [`- ${bits.join(' — ')}`, ...details].join('\n');
      }).join('\n'),

    // The same schedules Get Involved shows (generateMeetingChips), with the
    // detail line and the board's website so the model can say where to
    // confirm. Participation notes are left out: the public comment section
    // of the prompt covers that.
    'meeting-schedules': () =>
      data.bodies.bodies.filter((b) => b.meeting_schedule && b.board_name)
        .map((b) => {
          const ms = b.meeting_schedule;
          const display = ms.address_display || ms.address || '';
          const name = ms.location_name || '';
          const where = name && !display.toLowerCase().includes(name.toLowerCase())
            ? [name, display].filter(Boolean).join(', ')
            : display;
          const when = plain(ms.cadence_detail || ms.cadence).replace(/([^.])$/, '$1.');
          const cal = (b.source_links || []).find((s) => /calendar/i.test(s.label || ''));
          const calendar = (cal && cal.url) || b.website;
          return `- ${b.board_name}: ${when}${where ? ` Location: ${where}.` : ''}${calendar ? ` Calendar: ${calendar}` : ''}`;
        }).join('\n'),
    // The Board of Elections' official totals, from the same elections.json
    // block as the Elections page #results section.
    'election-results': () => {
      const res = data.elections.results;
      if (!res) return '(No results block.)';
      return res.races.map((race) => {
        const totals = race.totals.slice().sort((a, b) => b.votes - a.votes)
          .map((t) => `${resultsCandidateName(data, t.candidate_id)} ${t.votes.toLocaleString('en-US')}`).join('; ');
        const notes = race.notes.map((n) => ` ${plain(r(n, 'elections.json'))}`).join('');
        const attribution = plain(r(`{{results:${race.id}}}`, 'elections.json'));
        return `- ${race.caption} — ${attribution}: ${totals}.${notes}`;
      }).join('\n');
    },
    // Each body's website and the links Gov 101 shows for it (agendas,
    // budgets, notices), so the model can say where records are posted
    // instead of guessing a page. Allowlist-checked like any prompt URL.
    'official-pages': () =>
      data.bodies.bodies.filter((b) => b.website)
        .map((b) => {
          const links = (b.source_links || [])
            .filter((s) => s && s.url && isAllowedSource(s.url))
            .map((s) => `${s.label}: ${s.url}`);
          return `- ${b.name}: website ${b.website}${links.length ? `. ${links.join('; ')}` : ''}`;
        }).join('\n'),
    'public-comment-by-body': () =>
      data.bodies.bodies.filter((b) => b.public_comment_process)
        .map((b) => `- ${b.name}: ${b.public_comment_process}`).join('\n'),
  };

  t = t.replace(/\{\{generated:([a-z-]+)\}\}/g, (_, name) => {
    if (!blocks[name]) {
      fail('prompt-template.md', `unknown block {{generated:${name}}}`);
      return '';
    }
    return blocks[name]();
  });

  t = r(t, 'prompt-template.md');
  // Final sweep: any URL still not on the allowlist (hand-written in the
  // template, or inside a description) is removed and recorded.
  t = t.replace(URL_IN_PROMPT, (match) => {
    const url = match.replace(/[.,;:!?]+$/, '');
    if (isAllowedSource(url)) return match;
    blockAtBuild(url, 'prompt text');
    return '[link removed]' + match.slice(url.length);
  });
  return t.replace(/\n{3,}/g, '\n\n').trim() + '\n';
}

// blocked-at-build.txt: every URL the build kept out of the AI prompt, and
// where it came from. Regenerated on each build; review it to see what the
// assistant cannot cite.
function writeBlockedAtBuild() {
  const lines = [...promptBlocked.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([url, where]) => `${url}\t${[...where].sort().join('; ')}`);
  return '# URLs removed from the Ask Pelham system prompt because they are not on the\n'
    + '# vetted-source allowlist (netlify/functions/allowed-sources.js). Generated by\n'
    + '# `npm run build`; do not edit. Format: URL<TAB>where it appeared.\n'
    + lines.join('\n') + (lines.length ? '\n' : '');
}

// ask-pelham.js gets the prompt as a required module, not a file read. Netlify's
// bundler follows `require`; it does not pick up a sibling .txt, so a
// readFileSync would work locally and throw ENOENT in the deployed function.
function writePromptModule(text) {
  const body = '// GENERATED by scripts/build.js from content/prompt-template.md\n'
    + '// and content/*.json. Do not edit — run `npm run build` instead.\n'
    + '//\n'
    + '// Shipped as a module rather than a .txt because Netlify\'s function\n'
    + '// bundler follows require() but does not include arbitrary sibling files.\n'
    + `module.exports = ${JSON.stringify(text)};\n`;
  return body;
}

// =========================================================================
// SHARED NAVIGATION
// =========================================================================
//
// One nav, rendered per page with the current item marked. Every page pulls
// from content/pages.json, so the desktop bar, the More menu and the mobile
// drawer cannot list different things — the failure mode this exists to
// prevent is a tenth page that appears in one of the three and not the others.
//
// generateNav(activePage, data) -> HTML string
//   activePage is a pages.json id ('home', 'elections', …) or null for a page
//   that is not in the nav. An unknown id is a build error rather than a nav
//   with nothing highlighted.

// A badge disappears on its own date. Emitting it conditionally at build time
// alone is not enough — the site is only rebuilt when content changes, so a
// "Nov 3" badge would sit there into December if nobody touched the content.
// It is rendered with the date attached and app.js removes it once the date
// passes, so the page self-corrects without a rebuild.
function navBadge(badge) {
  if (!badge) return '';
  return ` <span class="nav-badge" data-hide-after="${esc(badge.until)}">${esc(badge.label)}</span>`;
}

function generateNav(activePage, data) {
  const pages = data.pages.pages;

  if (activePage !== null && !pages.some((x) => x.id === activePage)) {
    fail('pages.json', `generateNav called with unknown page "${activePage}"`);
  }

  // The badge date is duplicated from elections.json by necessity — the nav
  // needs it without loading the whole elections file at runtime — so the
  // build checks the two agree rather than trusting them to.
  for (const pg of pages) {
    if (pg.badge && pg.badge.until !== data.elections.election_date) {
      fail('pages.json', `${pg.id} badge.until (${pg.badge.until}) does not match elections.election_date (${data.elections.election_date})`);
    }
  }

  const link = (pg, cls) => {
    const active = pg.id === activePage;
    const classes = [cls, active ? 'is-active' : ''].filter(Boolean).join(' ');
    const current = active ? ' aria-current="page"' : '';
    return `<a href="${esc(pg.url)}" class="${classes}"${current}>${esc(pg.label)}${navBadge(pg.badge)}</a>`;
  };

  const primary = pages.filter((x) => x.group === 'primary');
  const more = pages.filter((x) => x.group === 'more');
  const moreActive = more.some((x) => x.id === activePage);

  const out = [];
  out.push('<a class="skip-link" href="#main">Skip to content</a>');
  out.push('<nav class="nav-bar" aria-label="Primary">');
  out.push('  <div class="nav-inner">');

  // Hamburger first in source order so it is the first thing a keyboard or
  // screen-reader user reaches on small screens, where it is the only way in.
  out.push('    <button class="nav-burger" id="nav-burger" aria-label="Open menu" aria-expanded="false" aria-controls="nav-drawer">');
  out.push('      <span></span><span></span><span></span>');
  out.push('    </button>');

  out.push('    <a href="/" class="nav-brand">Pelham Engagement Project</a>');

  out.push('    <div class="nav-links">');
  for (const pg of primary) out.push(`      ${link(pg, 'nav-link')}`);
  out.push('      <div class="nav-more-wrap">');
  out.push(`        <button class="nav-link nav-more-trigger${moreActive ? ' is-active' : ''}" id="nav-more" aria-expanded="false" aria-haspopup="true" aria-controls="nav-more-menu">Learn More <span aria-hidden="true">▾</span></button>`);
  out.push('        <div class="nav-more-menu" id="nav-more-menu" role="menu">');
  for (const pg of more) {
    const active = pg.id === activePage;
    out.push(`          <a href="${esc(pg.url)}" role="menuitem" class="${active ? 'is-active' : ''}"${active ? ' aria-current="page"' : ''}><span class="nav-ico" aria-hidden="true">${pg.icon}</span>${esc(pg.label)}</a>`);
  }
  out.push('        </div>');
  out.push('      </div>');
  out.push('    </div>');
  out.push('  </div>');
  out.push('</nav>');

  // Mobile drawer. Lists every page, not just the primary five — on a phone
  // this replaces both the bar and the More menu, so hiding four pages behind
  // a second interaction would be the wrong trade.
  out.push('<div class="nav-scrim" id="nav-scrim" hidden></div>');
  out.push('<aside class="nav-drawer" id="nav-drawer" hidden aria-label="Site menu">');
  out.push('  <div class="nav-drawer-head">');
  out.push('    <span class="nav-drawer-title">Pelham Engagement Project</span>');
  out.push('    <button class="nav-drawer-close" id="nav-drawer-close" aria-label="Close menu">×</button>');
  out.push('  </div>');
  out.push('  <ul class="nav-drawer-list">');
  for (const pg of pages.filter((x) => x.group !== 'none')) {
    const active = pg.id === activePage;
    out.push(`    <li><a href="${esc(pg.url)}" class="${active ? 'is-active' : ''}"${active ? ' aria-current="page"' : ''}><span class="nav-ico" aria-hidden="true">${pg.icon}</span><span class="nav-drawer-label">${esc(pg.label)}</span>${navBadge(pg.badge)}</a></li>`);
  }
  out.push('  </ul>');
  if (data.pages.drawer_note) {
    out.push(`  <p class="nav-drawer-note">${esc(data.pages.drawer_note)}</p>`);
  }
  out.push('</aside>');

  return out.join(NL);
}

// =========================================================================
// PHASE 3 — the nine HTML generators
// =========================================================================

// Display order for issue cards, shared by the Issues page, the home digest
// and the AI prompt so they can never disagree: active, then watch, then
// resolved; within a status, most recently updated first. Array.sort is
// stable, so issues.json order breaks ties. (The RAG keyword map keeps its own
// pinned rag_order; reordering it would change question routing.)
const ISSUE_STATUS_RANK = { active: 0, watch: 1, resolved: 2 };
function sortedIssues(data) {
  return data.issues.issues.slice().sort((a, b) =>
    (ISSUE_STATUS_RANK[a.status] - ISSUE_STATUS_RANK[b.status])
    || String(b.last_updated).localeCompare(String(a.last_updated)));
}

function generateIssueCards(data, r) {
  const shown = sortedIssues(data).filter((i) => i.show_on_home !== false);
  const cards = shown.map((i) => {
    const status = `<div class="issue-status"><div class="status-dot dot-${i.status}"></div>${r(i.status_label, 'issues.json')}</div>`;
    // One link per source. A card citing both sides of an exchange needs both
    // visible, so they stack rather than collapsing into "coverage".
    const links = i.sources.map((s) => {
      const external = !s.url.startsWith('#') && !s.url.startsWith('/');
      return `<a href="${esc(s.url)}"${external ? ' target="_blank"' : ''} class="issue-source-link">${r(s.label, 'issues.json')}</a>`;
    }).join('');
    // Hand-maintained pointer to the latest meeting summary on the issue.
    // The link text is the meeting's own title, so it cannot drift.
    const u = i.last_meeting_update;
    const meeting = u && data.meetings.meetings.find((m) => m.id === u.meeting_id);
    const coverage = meeting
      ? `<div class="issue-meeting-update"><strong>Latest meeting coverage:</strong> ${r(u.note, 'issues.json')} `
        + `<a href="/meetings#${esc(meeting.id)}" class="issue-meeting-link">${esc(meeting.title)} →</a></div>`
      : '';
    return `      <div class="issue-card fade-in" id="${esc(i.id)}"><span class="issue-tag tag-${i.tag_style}">${i.tag}</span>`
      + `<h3>${r(i.title, 'issues.json')}</h3><p>${r(i.description, 'issues.json')}</p>${status}${coverage}`
      + `<div class="issue-sources">${links}</div></div>`;
  });
  return [`    <p class="section-intro">${r(data.issues.section_intro, 'issues.json')}</p>`,
    '    <div class="issues-grid">', ...cards, '    </div>'].join('\n');
}

// The candidate profile template. Fixed order, fixed labels, applied to all
// fourteen candidates in all three races — the audit found candidate depth
// varied with how much the Examiner happened to have written, which reads as
// the site rating the campaigns. A slot the record does not fill says so.
const PROFILE_SLOTS = [
  ['background', 'Background'],
  ['why_running', 'Why they say they’re running'],
  ['prior_service', 'Prior public service'],
  ['priorities', 'Stated priorities'],
  ['quotes', 'Relevant quotes'],
];
const NO_RECORD = 'Not found in the public record reviewed for this profile.';

// What an empty slot says. For why_running, a candidate checked and found to
// have published no statement says that, with the date of the check.
function emptySlotText(c, key) {
  if (key === 'why_running' && c.no_statement_as_of) {
    const when = new Date(c.no_statement_as_of + 'T12:00:00Z').toLocaleDateString('en-US',
      { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    return `No campaign statement has been published as of ${when}.`;
  }
  return NO_RECORD;
}

// Flattened for the AI prompt: lists collapse to one line, empties are stated.
function profileSlots(c, r) {
  return PROFILE_SLOTS.map(([key, label]) => {
    const v = c.profile[key];
    if (!v || (Array.isArray(v) && !v.length)) return [label, emptySlotText(c, key)];
    const text = Array.isArray(v) ? v.join('; ') : v;
    return [label, r(text, 'elections.json')];
  });
}

// Candidate Debates, at the top of the elections page. Each event's when and
// where is a facts.json display string, not text held here, so this block, the
// home banner and the AI prompt read the same values.
//
// The block outlives the debates, because a finished debate's summary lives in
// it. What goes stale is retired by app.js through data-hide-after, without a
// rebuild: each card's "Help me write a question" button after that debate's
// date, and the question-submission section after the last debate.
//
// Each card's button opens /ask with a draft question in the box (app.js reads
// ?q= and fills the box without sending), so the reader adds their own concern.
function debateFact(ev, r) {
  const f = r.byId.get(ev.fact_ref);
  if (!f) fail('elections.json', `debates: unknown fact_ref ${ev.fact_ref}`);
  return f;
}

function debateAskHref(ev, f) {
  const day = new Date(f.value + 'T12:00:00Z').toLocaleDateString('en-US',
    { month: 'long', day: 'numeric', timeZone: 'UTC' });
  const q = `Help me write a question for the ${ev.title} candidate debate on ${day}. My concern is: `;
  return '/ask?q=' + encodeURIComponent(q);
}

// Debate summaries are written by hand from an AI transcript once a debate is
// over, and kept on their race (races[].debate_summary). Each is shown under its
// own debate card: matched on race and date, and on title too where one race
// holds two debates that day (Town Clerk and Town Supervisor). A summary that
// matches no card, or more than one, is a build error rather than a summary
// that silently never appears.
const DEBATE_SUMMARY_DISCLAIMER = 'AI-generated summary from the debate recording. May contain errors. Watch the full recording:';
const DEBATE_SUMMARY_DISCLAIMER_NO_RECORDING = 'AI-generated summary from the debate recording. May contain errors. The recording has not been published yet.';

function debateSummaryFor(ev, f, data) {
  const race = data.elections.races.find((x) => x.id === ev.race_id);
  const sameDay = data.elections.debates.events.filter((x) => {
    const xf = data.facts.facts.find((k) => k.id === x.fact_ref);
    return x.race_id === ev.race_id && xf && xf.value === f.value;
  });
  const mine = (race.debate_summary || []).filter((s) => s.date === f.value
    && (sameDay.length === 1 || s.title === ev.title));
  if (mine.length > 1) fail('elections.json', `debate_summary: more than one summary for the ${ev.title} debate on ${f.value}`);
  return mine[0] || null;
}

function checkDebateSummaries(data, r) {
  for (const race of data.elections.races) {
    for (const s of race.debate_summary || []) {
      const hits = (data.elections.debates ? data.elections.debates.events : []).filter((ev) => {
        const f = debateFact(ev, r);
        return f && debateSummaryFor(ev, f, data) === s;
      });
      if (hits.length !== 1) fail('elections.json', `debate_summary "${s.title}" (${s.date}) matches ${hits.length} debates in debates.events; it needs exactly one`);
    }
  }
}

// Each topic lists only the candidates who spoke to it, in the order written.
function debateTopicPositions(race, entry, topic, data) {
  return topic.positions.map((x) => {
    const c = data.elections.candidates.find((k) => k.id === x.candidate_id);
    if (!c) fail('elections.json', `debate_summary "${entry.title}": unknown candidate_id ${x.candidate_id}`);
    else if (c.race_id !== race.id) fail('elections.json', `debate_summary "${entry.title}": ${x.candidate_id} is not in race ${race.id}`);
    return { c, point: x.point };
  }).filter((x) => x.c && x.c.race_id === race.id);
}

// Collapsed by default; the disclaimer and recording link open with it.
function generateDebateSummary(race, entry, data, r) {
  const out = [];
  const id = entry.anchor || `debate-summary-${race.id}-${entry.date}`;
  out.push(`          <details class="debate-summary-fold" id="${esc(id)}">`);
  out.push('            <summary class="debate-summary-toggle">View debate summary <span aria-hidden="true">▾</span></summary>');
  out.push('            <div class="debate-summary">');
  // A summary can go up before the recording is public; say so rather
  // than link nowhere.
  const recording = entry.recording_url
    ? `${DEBATE_SUMMARY_DISCLAIMER} <a href="${esc(entry.recording_url)}" target="_blank" rel="noopener">${esc(entry.title)} debate, ${longDate(entry.date)} →</a>`
    : DEBATE_SUMMARY_DISCLAIMER_NO_RECORDING;
  out.push(`              <p class="debate-summary-disclaimer">${recording}</p>`);
  for (const topic of entry.topics) {
    const rows = debateTopicPositions(race, entry, topic, data);
    if (!rows.length) continue;
    out.push('              <div class="debate-topic">');
    out.push(`                <h5 class="debate-topic-title">${esc(topic.topic)}</h5>`);
    out.push('                <ul class="debate-topic-positions">');
    for (const { c, point } of rows) {
      out.push(`                  <li class="debate-position"><span class="debate-position-name">${c.name}</span> <span class="debate-position-party ${c.party_style}">${c.party}</span><span class="debate-position-point">${r(point, 'elections.json')}</span></li>`);
    }
    out.push('                </ul>');
    out.push('              </div>');
  }
  out.push('            </div>');
  out.push('          </details>');
  return out.join('\n');
}

function generateDebates(data, r) {
  const d = data.elections.debates;
  const raceIds = new Set(data.elections.races.map((x) => x.id));
  checkDebateSummaries(data, r);
  const out = [];
  out.push('    <section class="debates-block" id="debates">');
  out.push('      <div class="debates-head">');
  out.push(`        <h3 class="debates-title">${d.title}</h3>`);
  const org = d.organizer_url
    ? `<a href="${esc(d.organizer_url)}" target="_blank" rel="noopener">League of Women Voters</a>`
    : 'League of Women Voters';
  out.push(`        <span class="debates-when">${org} · ${r('{{fact:debates-2026}}', 'elections.json')}</span>`);
  out.push('      </div>');
  out.push(`      <p class="debates-intro">${r(d.intro, 'elections.json')}</p>`);
  out.push('      <div class="debates-grid">');
  for (const ev of d.events) {
    if (!raceIds.has(ev.race_id)) fail('elections.json', `debates: unknown race_id ${ev.race_id}`);
    const f = debateFact(ev, r);
    if (!f) continue;
    const race = data.elections.races.find((x) => x.id === ev.race_id);
    const summary = race && debateSummaryFor(ev, f, data);
    out.push(`        <div class="debate-card${summary ? ' has-summary' : ''}">`);
    out.push(`          <a class="debate-race" href="#race-panel-${esc(ev.race_id)}">${ev.title}</a>`);
    out.push(`          <div class="debate-time">${r(`{{fact:${ev.fact_ref}}}`, 'elections.json')}</div>`);
    if (f.qualifier) out.push(`          <div class="debate-who">${r(f.qualifier, 'facts.json')}</div>`);
    out.push(`          <a class="debate-ask" href="${esc(debateAskHref(ev, f))}" data-hide-after="${esc(f.value)}">Help me write a question →</a>`);
    if (summary) out.push(generateDebateSummary(race, summary, data, r));
    // No summary could be written (e.g. the recording would not transcribe):
    // say so under the card and link the recording instead.
    if (ev.summary_unavailable) {
      if (summary) fail('elections.json', `debates: the ${ev.title} debate has both a debate_summary and summary_unavailable`);
      const u = ev.summary_unavailable;
      out.push(`          <p class="debate-summary-unavailable">${r(u.note, 'elections.json')} Watch the full recording: <a href="${esc(u.recording_url)}" target="_blank" rel="noopener">${ev.title} debate recording →</a></p>`);
    }
    out.push('        </div>');
  }
  out.push('      </div>');
  out.push(`      <div class="debates-submit" id="debate-questions" data-hide-after="${esc(d.hide_after)}">`);
  out.push('        <h4 class="debates-submit-title">Submit a question for the debates</h4>');
  out.push('        <p>Have a question for the candidates? The League of Women Voters is accepting questions from residents.</p>');
  out.push('        <div class="debates-submit-actions">');
  out.push(`          <a class="debates-form-link" href="${esc(d.questions_url)}" target="_blank" rel="noopener">Submit a question to the League →</a>`);
  out.push('          <a class="debate-ask" href="/ask?q=' + encodeURIComponent('Help me write a debate question for the candidates. The race is: ') + '">Help me write a debate question →</a>');
  out.push('        </div>');
  out.push(`        <p class="debates-note">You can also scan the QR code printed in the <a href="${esc(d.source_url)}" target="_blank" rel="noopener">Examiner article</a>. Source: ${d.source_label}.</p>`);
  out.push('      </div>');
  out.push('    </section>');
  return out.join('\n');
}

// The results section (#results): the Board of Elections' official results,
// from the one results block in elections.json. Plain tables: no bold,
// colour, icon or mark on any candidate, no party labels, ordered by total
// votes. Each race gets a caption, its attribution and any attributed notes;
// no outcome line, so the page never declares a winner in its own voice.
function resultsCandidateName(data, id) {
  const c = data.elections.candidates.find((x) => x.id === id);
  if (!c) fail('elections.json', `results: unknown candidate_id ${id}`);
  return c ? c.name : id;
}

function generateElectionResults(data, r) {
  const res = data.elections.results;
  if (!res) return '';
  const at = 'elections.json';
  const out = [];
  out.push('    <section class="results-section" id="results" aria-labelledby="results-heading">');
  out.push('      <h3 class="results-heading" id="results-heading">Election results (official)</h3>');
  out.push(`      <p class="results-intro">Official results from the Westchester County Board of Elections, updated ${r('{{fact:election-results-snapshot-2026.short}}', at)}. Each candidate&rsquo;s total combines their ballot lines.</p>`);
  out.push('      <div class="results-grid">');
  for (const race of res.races) {
    const sorted = race.totals.slice().sort((a, b) => b.votes - a.votes);
    out.push(`        <div class="results-race" id="results-${esc(race.id)}">`);
    out.push('          <table class="results-table">');
    const attribution = r(`{{results:${race.id}}}`, at);
    out.push(`            <caption>${esc(race.caption)}<span class="results-asof">${attribution.charAt(0).toUpperCase()}${attribution.slice(1)}</span></caption>`);
    out.push('            <thead><tr><th scope="col">Candidate</th><th scope="col">Votes</th></tr></thead>');
    out.push('            <tbody>');
    for (const t of sorted) {
      out.push(`              <tr><th scope="row">${esc(resultsCandidateName(data, t.candidate_id))}</th><td>${t.votes.toLocaleString('en-US')}</td></tr>`);
    }
    out.push('            </tbody>');
    out.push('          </table>');
    if (race.update_note) out.push(`          <p class="results-update">${r(race.update_note, at)}</p>`);
    for (const n of race.notes) out.push(`          <p class="results-note">${r(n, at)}</p>`);
    out.push('        </div>');
  }
  out.push('      </div>');
  const raceSources = res.races.filter((x) => x.source).map((x) => ` · <a href="${esc(x.source.url)}" target="_blank">${esc(x.source.label)}</a>`).join('');
  // The source link is left out when it is the official count's own page.
  const mainSource = res.source.url === res.official_count.url ? ''
    : ` · <a href="${esc(res.source.url)}" target="_blank">${esc(res.source.label)}</a>`;
  out.push(`      <p class="results-links"><a href="${esc(res.official_count.url)}" target="_blank">${esc(res.official_count.label)}</a>${mainSource}${raceSources}</p>`);
  out.push('    </section>');
  return out.join(NL);
}

function generateElections(data, r) {
  const e = data.elections;
  const out = [];
  // Results first, above the editorial note, the debates and the races.
  if (e.results) out.push(generateElectionResults(data, r));
  out.push('    <div style="background: rgba(200,151,58,0.12); border: 1px solid rgba(200,151,58,0.3); border-left: 4px solid var(--gold); padding: 14px 18px; margin-bottom: 36px; font-size: 13px; color: #c8aa70; font-family: \'IBM Plex Sans\', sans-serif; line-height: 1.6;">');
  out.push(`      ${r(e.editorial_note, 'elections.json')}`);
  out.push('    </div>');
  if (e.debates) out.push(generateDebates(data, r));
  // How to read a thin profile. Above the races, once, because it applies to
  // every card below it.
  out.push(`    <p class="profile-methodology">${r(e.profile_methodology, 'elections.json')}</p>`);
  out.push('');

  for (const race of e.races) {
    const body = data.bodies.bodies.find((b) => b.id === race.body);
    // The block carries race-panel-<race id>: check_digest.py (companion
    // repo) links /elections#race-panel-<race id>, and the block, unlike the
    // panel inside it, starts at the race heading. Do not rename.
    out.push(`    <div class="race-block" id="race-panel-${esc(race.id)}">`);
    out.push('      <div class="race-header">');
    out.push('        <div class="race-meta">');
    out.push(`          <span class="race-body">${body.name}</span>`);
    // A race block covering two different offices shows no combined seat count.
    const seats = race.show_seats === false
      ? '' : ` · ${race.seats} seat${race.seats === 1 ? '' : 's'}`;
    out.push(`          <span class="race-type">${race.title}${seats} · ${race.term_length}</span>`);
    out.push('        </div>');
    if (race.badge) out.push(`        <span class="race-badge contested">${race.badge}</span>`);
    // Collapsing a race is a button, not a <details>, so the existing header
    // layout survives; app.js toggles it and it stays open without JS.
    out.push(`        <button class="race-toggle" aria-expanded="true" aria-controls="race-content-${esc(race.id)}" aria-label="Collapse ${esc(race.title)}"><span aria-hidden="true">▾</span></button>`);
    out.push('      </div>');
    out.push(`      <div class="race-panel" id="race-content-${esc(race.id)}">`);
    out.push('');
    // Context sits directly under the header rather than below the cards —
    // it frames the race, so a reader needs it before the candidates.
    if (race.context) {
      out.push('      <div class="race-context">');
      out.push(`        ${r(race.context, 'elections.json')}`);
      out.push('      </div>');
      out.push('');
    }
    if (race.note) {
      out.push('      <div style="background: rgba(255,255,255,0.05); border: 1px solid rgba(255,255,255,0.1); padding: 14px 18px; margin-bottom: 20px; font-size: 13px; color: var(--slate-light); line-height: 1.6;">');
      out.push(`        ${r(race.note, 'elections.json')}`);
      out.push('      </div>');
      out.push('');
    }
    out.push('      <div class="candidates-grid">');
    out.push('');

    // Group candidates into party columns, preserving first-appearance order.
    const mine = e.candidates.filter((c) => c.race_id === race.id);
    const cols = [];
    for (const c of mine) {
      let col = cols.find((x) => x.party === c.party);
      if (!col) { col = { party: c.party, style: c.party_style, list: [] }; cols.push(col); }
      col.list.push(c);
    }
    for (const col of cols) {
      out.push('        <div class="party-column">');
      out.push(`          <div class="party-label ${col.style}">${col.party}</div>`);
      out.push('');
      for (const c of col.list) {
        out.push('          <div class="candidate-card">');
        out.push(`            <div class="candidate-name">${c.name}</div>`);
        out.push(`            <div class="candidate-meta">${r(c.meta, 'elections.json')}</div>`);
        // .candidate-summary stays the wrapper class: it is what the page CSS
        // and the profile-parity test both address.
        out.push('            <div class="candidate-summary">');
        for (const [key, label] of PROFILE_SLOTS) {
          const v = c.profile[key];
          const empty = !v || (Array.isArray(v) && !v.length);
          out.push('              <div class="profile-slot">');
          out.push(`                <div class="profile-label">${label}</div>`);
          if (empty) {
            out.push(`                <div class="profile-value profile-empty">${emptySlotText(c, key)}</div>`);
          } else if (key === 'quotes') {
            for (const q of v) {
              out.push(`                <blockquote class="profile-quote">${r(q, 'elections.json')}</blockquote>`);
            }
          } else if (Array.isArray(v)) {
            out.push('                <ul class="profile-list">');
            for (const item of v) out.push(`                  <li>${r(item, 'elections.json')}</li>`);
            out.push('                </ul>');
          } else {
            out.push(`                <div class="profile-value">${r(v, 'elections.json')}</div>`);
          }
          out.push('              </div>');
        }
        // Sixth slot. Labelled like the rest so the card has one shape.
        out.push('              <div class="profile-slot">');
        out.push('                <div class="profile-label">Source</div>');
        out.push(`                <a href="${esc(c.source_url)}" target="_blank" class="examiner-link">${c.source_label} →</a>`);
        out.push('              </div>');
        out.push('            </div>');
        out.push('          </div>');
      }
      out.push('        </div>');
      out.push('');
    }
    out.push('      </div>');
    out.push('      </div>');
    out.push('    </div>');
    out.push('');
  }

  out.push('    <div style="margin-top: 40px; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 20px;">');
  for (const v of e.voter_info) {
    out.push('      <div class="voter-info-box">');
    out.push(`        <div class="voter-info-label">${v.label}</div>`);
    out.push(`        <div class="voter-info-value">${r(v.value, 'elections.json')}</div>`);
    if (v.note) out.push(`        <div class="voter-info-note">${r(v.note, 'elections.json')}</div>`);
    out.push('      </div>');
  }
  out.push('    </div>');
  return out.join('\n');
}

// The most recent meeting per governing body — the one the home digest shows
// a card for. Derived from the dates rather than flagged per meeting, so
// adding a newer meeting for a body retires the previous card automatically.
function latestPerBody(published) {
  const latest = new Map();
  for (const m of published) {
    const cur = latest.get(m.governing_body);
    if (!cur || m.date > cur.date) latest.set(m.governing_body, m);
  }
  const ids = new Set([...latest.values()].map((m) => m.id));
  return published.filter((m) => ids.has(m.id));
}

const longDate = (iso) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US',
  { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });

// ── Meeting partial parsing ────────────────────────────────────────────────
// The partials were written as the inner HTML of three tabs. The Meetings
// page now shows one summary per meeting with named sections, so the build
// cuts each partial at the block boundaries it already has rather than asking
// every partial to be rewritten. The cuts are on markup the partials all share
// (.mtg-meta, .exec-summary, .exec-votes, .detail-section, .transcript-body),
// and anything the parser cannot place is a build error naming the file —
// a section silently dropping out of a summary is the failure to prevent.

// Split `html` into the pieces that start at each occurrence of `marker`.
// Returns [before-first, piece, piece, …].
function splitAt(html, marker) {
  const parts = [];
  let from = 0;
  let at = html.indexOf(marker);
  while (at !== -1) {
    parts.push(html.slice(from, at));
    from = at;
    at = html.indexOf(marker, at + marker.length);
  }
  parts.push(html.slice(from));
  return parts;
}

function readPartial(file) {
  return stripMaintainerComments(read(p(file)), file, stripped).trim();
}

function parseExec(m) {
  const file = m.exec_summary_file;
  const html = readPartial(file);
  const [head, ...blocks] = splitAt(html, '<div class="exec-votes"');
  const at = head.indexOf('<div class="exec-summary">');
  if (at === -1) fail(file, 'no .exec-summary block');

  const out = { meta: head.slice(0, at).trim(), summary: head.slice(at).trim(), votes: null, actions: null };
  for (const block of blocks) {
    const label = /<div class="exec-votes-label">([\s\S]*?)<\/div>/.exec(block);
    if (!label) { fail(file, '.exec-votes block has no .exec-votes-label'); continue; }
    // The label becomes the <summary> line, so it is removed from the body.
    const body = block.replace(label[0], '').trim();
    const text = label[1].trim();
    if (/^Key Votes/i.test(text)) {
      // "Key Votes — All approved unanimously": the qualifier after the dash
      // is worth keeping on the folded line; it answers "was anything close?"
      out.votes = { note: text.replace(/^Key Votes\s*(—|-|–)?\s*/i, ''), body };
    } else if (/^Action Items/i.test(text)) {
      out.actions = { note: text.replace(/^Action Items\s*(—|-|–)?\s*/i, ''), body };
    } else {
      fail(file, `unrecognised .exec-votes-label "${text}" — expected Key Votes or Action Items`);
    }
  }
  if (!out.votes) fail(file, 'no Key Votes block');
  if (!out.actions) fail(file, 'no Action Items block');
  return out;
}

function parseDetailed(m) {
  const file = m.detailed_summary_file;
  const [, ...sections] = splitAt(readPartial(file), '<div class="detail-section">');
  if (!sections.length) fail(file, 'no .detail-section blocks');
  return sections.map((s) => {
    const title = /<span class="detail-section-title">([\s\S]*?)<\/span>/.exec(s);
    return { title: title ? title[1] : '', html: s.trim() };
  });
}

function parseTranscript(m) {
  const file = m.transcript_file;
  const html = readPartial(file);
  const at = html.indexOf('<div class="transcript-body">');
  if (at === -1) fail(file, 'no .transcript-body block');
  // The leading .mtg-meta repeats the summary's own header, so it is dropped.
  return html.slice(at);
}

// Residents who showed up = the public comment sections of the detailed
// summary. Derived rather than hand-listed, so a new meeting gets the section
// for free; a meeting with none says so rather than rendering an empty box.
const isPublicComment = (s) => /public comment/i.test(s.title);

function generateMeetingSet(m, r, shown) {
  const exec = parseExec(m);
  const detailed = parseDetailed(m);
  const residents = detailed.filter(isPublicComment);
  const transcript = parseTranscript(m);

  const out = [];
  out.push(`      <article class="mtg-set" data-meeting="${esc(m.id)}"${shown ? '' : ' hidden'}>`);
  out.push(`        <h3 class="mtg-set-title">${m.selector.detail}</h3>`);

  // Disclaimer. A leading "the " in minutes_label sits outside the anchor.
  const lbl = m.minutes_label || 'posted minutes';
  const linked = lbl.startsWith('the ')
    ? `the <a href="${esc(m.minutes_url)}" target="_blank">${lbl.slice(4)}</a>`
    : `<a href="${esc(m.minutes_url)}" target="_blank">${lbl}</a>`;
  const extra = m.disclaimer_extra ? ` ${r(m.disclaimer_extra, 'meetings.json')}` : '';
  out.push('        <div class="summary-disclaimer">');
  out.push('          <span class="summary-disclaimer-icon">⚠️</span>');
  out.push(`          <div><strong>AI-generated — not official records.</strong>${extra} Always verify against the <a href="${esc(m.recording_url)}" target="_blank">official recording</a> and ${linked}.</div>`);
  out.push('        </div>');
  out.push(`        ${exec.meta}`);

  // Always open: what happened, and who from the public was there.
  out.push('        <section class="mtg-sec" data-section="exec">');
  out.push('          <h4 class="mtg-sec-title">Executive summary</h4>');
  out.push(`          ${exec.summary}`);
  out.push('        </section>');
  out.push('        <section class="mtg-sec" data-section="residents">');
  out.push('          <h4 class="mtg-sec-title">Residents who showed up</h4>');
  if (residents.length) {
    for (const s of residents) out.push(`          ${s.html}`);
  } else {
    out.push(`          <p class="mtg-sec-empty">This summary records no public comment from residents. The <a href="${esc(m.recording_url)}" target="_blank">recording</a> is the complete record.</p>`);
  }
  out.push('        </section>');

  // Collapsed by default: the detail a reader opens on purpose.
  const fold = (key, title, note, body) => {
    out.push(`        <details class="mtg-fold" data-section="${key}">`);
    out.push(`          <summary><span class="mtg-fold-title">${title}</span>${note ? `<span class="mtg-fold-note">${note}</span>` : ''}</summary>`);
    out.push(`          <div class="mtg-fold-body">${body}</div>`);
    out.push('        </details>');
  };
  fold('votes', 'Key votes', exec.votes && exec.votes.note, exec.votes ? exec.votes.body : '');
  fold('actions', 'Action items', exec.actions && exec.actions.note, exec.actions ? exec.actions.body : '');
  fold('detailed', 'Detailed summary', `${detailed.length} sections, with timestamps`, detailed.map((s) => s.html).join('\n'));
  // The transcript partials are hand-picked excerpts (8–14 lines), not the
  // full Whisper output, so the section says so and points to the recording.
  // Full transcripts need a privacy and name-correction pass first — see
  // ROADMAP.md. "Load more" is still added by app.js if a transcript ever
  // runs past a page; the whole text is in the markup so it reads without JS.
  const excerptNote = `<p class="transcript-note">This is a short excerpt. For the full transcript, <a href="${esc(m.recording_url)}" target="_blank" rel="noopener">watch the official recording →</a></p>`;
  fold('transcript', 'Transcript excerpt', 'AI transcription', excerptNote + transcript);

  out.push('      </article>');
  return out.join('\n');
}

// Meetings page, two levels: a tab per governing body, then within a body its
// most recent meeting expanded and every earlier one as a plain date list.
// "Most recent" is derived from the dates, so adding a meeting to
// meetings.json moves the previous one into the list with no other edit.
function generateMeetings(data, r) {
  const published = data.meetings.meetings.filter((m) => m.status === 'published');
  // Bodies in bodies.json order, only those with something to show.
  const bodies = data.bodies.bodies.filter((b) => published.some((m) => m.governing_body === b.id));

  const out = [];
  out.push(`    <p class="section-intro">${r(data.meetings.section_intro, 'meetings.json')}</p>`);
  if (data.meetings.coverage_note) {
    out.push(`    <p class="mtg-coverage-note">${r(data.meetings.coverage_note, 'meetings.json')}</p>`);
  }
  out.push('    <div class="mtg-body-tabs" role="tablist" aria-label="Governing body">');
  bodies.forEach((b, i) => {
    const latest = published.filter((m) => m.governing_body === b.id).sort((a, c) => c.date.localeCompare(a.date))[0];
    out.push(`      <button class="mtg-body-tab${i === 0 ? ' is-active' : ''}" role="tab" id="mtg-tab-${esc(b.id)}" data-body="${esc(b.id)}" aria-controls="mtg-body-${esc(b.id)}" aria-selected="${i === 0}"${i === 0 ? '' : ' tabindex="-1"'}><span class="mtg-body-name">${b.name}</span><span class="mtg-body-latest">Latest: ${longDate(latest.date)}</span></button>`);
  });
  out.push('    </div>');

  bodies.forEach((b, i) => {
    const mine = published.filter((m) => m.governing_body === b.id).sort((a, c) => c.date.localeCompare(a.date));
    out.push(`    <div class="mtg-body-panel" role="tabpanel" id="mtg-body-${esc(b.id)}" data-body="${esc(b.id)}" aria-labelledby="mtg-tab-${esc(b.id)}"${i === 0 ? '' : ' hidden'}>`);
    mine.forEach((m, j) => out.push(generateMeetingSet(m, r, j === 0)));

    if (mine.length > 1) {
      // Lists every meeting; app.js hides the entry for the one on screen, so
      // on load this reads as the earlier meetings and, once one is opened,
      // the latest is there to go back to.
      out.push('      <nav class="mtg-older" aria-label="Earlier meetings">');
      out.push('        <div class="mtg-older-label">Earlier meetings</div>');
      out.push('        <ul class="mtg-date-list">');
      mine.forEach((m, j) => {
        out.push(`          <li${j === 0 ? ' hidden' : ''}><a class="mtg-date-link" href="#${esc(m.id)}" data-meeting="${esc(m.id)}">${longDate(m.date)}</a> <span class="mtg-date-detail">${m.selector.detail.split(' · ')[0]}${j === 0 ? ' · latest' : ''}</span></li>`);
      });
      out.push('        </ul>');
      out.push('      </nav>');
    }
    out.push('    </div>');
    out.push('');
  });
  return out.join('\n').trimEnd();
}

// ── Gov 101: how Pelham is layered ─────────────────────────────────────────
//
// The point of the diagram is the split: the Town is not "above" the villages
// in a chain, it is divided into them, and the school district cuts across
// both. A stacked list would lose exactly the thing a new resident is
// confused about, so tier 3 renders as two boxes side by side.
//
// Tier, scope and colour are all derived from bodies[].type — only the
// one-line `layer_controls` is authored.
// The school district sits above the village split: it covers every
// resident whichever village they live in, so it belongs with the layers
// everyone shares, not below the ones that divide them.
const LAYER_TIER = { county: 1, town: 2, school: 3, village: 4 };
const LAYER_SCOPE = {
  county: 'Every Pelham resident',
  town: 'Every Pelham resident',
  village: 'Village residents only',
  school: 'Every Pelham resident',
};

function generateLayerDiagram(data, r) {
  const tiers = new Map();
  for (const b of data.bodies.bodies) {
    const t = LAYER_TIER[b.type];
    if (!t) { fail('bodies.json', `${b.id} has type "${b.type}" with no diagram tier`); continue; }
    if (!tiers.has(t)) tiers.set(t, []);
    tiers.get(t).push(b);
  }

  // Colour is scope, not body: navy for a body every resident answers to,
  // amber for one that covers only its own village.
  const box = (b) => {
    const partial = b.type === 'village';
    const scopeClass = partial ? 'is-partial' : 'is-everyone';
    return [
      `        <div class="layer layer-${b.type} ${scopeClass}">`,
      '          <div class="layer-head">',
      `            <span class="layer-name">${b.name}</span>`,
      `            <span class="layer-scope ${scopeClass}">${LAYER_SCOPE[b.type]}</span>`,
      '          </div>',
      `          <p class="layer-controls">${r(b.layer_controls, 'bodies.json')}</p>`,
      '        </div>',
    ].join(NL);
  };

  const out = [];
  out.push('    <div class="layer-diagram" role="img" aria-label="Pelham\'s five governing layers, top to bottom: Westchester County, the Town of Pelham and the Pelham Union Free School District each cover every resident; below them the Town divides into the Village of Pelham and the Village of Pelham Manor, which each cover only their own residents.">');
  out.push('      <div class="layer-legend" aria-hidden="true"><span class="layer-key is-everyone">All Pelham residents</span><span class="layer-key is-partial">Village residents only</span></div>');

  const ordered = [...tiers.keys()].sort((a, b) => a - b);
  ordered.forEach((t, idx) => {
    const row = tiers.get(t);
    const prev = idx > 0 ? tiers.get(ordered[idx - 1]) : null;
    if (prev) {
      // One box into two forks; two into one joins; otherwise a plain line.
      // The fork is the point of the diagram: the Town divides into the
      // villages rather than handing down to them.
      const kind = row.length > 1 && prev.length === 1 ? ' is-fork'
        : prev.length > 1 && row.length === 1 ? ' is-join' : '';
      out.push(`      <div class="layer-link${kind}" aria-hidden="true"><span></span><span></span></div>`);
    }
    const split = row.length > 1 ? ' is-split' : '';
    // Single boxes are centred and narrower, except the one directly above
    // the split, which spans the full width the fork fans out from.
    const next = tiers.get(ordered[idx + 1]);
    const narrow = row.length === 1 && next && next.length === 1 ? ' is-narrow' : '';
    out.push(`      <div class="layer-row${split}${narrow}" data-tier="${t}">`);
    for (const b of row) out.push(box(b));
    out.push('      </div>');
  });
  out.push('    </div>');
  return out.join(NL);
}

// ── Gov 101: who holds each seat right now ─────────────────────────────────
//
// The roster used to exist only inside the AI system prompt — the page named
// no one. This is where officials.json finally reaches a reader.
function generateOfficialsCards(data, r) {
  const contested = new Set(data.elections.races.map((x) => x.body));
  const out = ['    <div class="officials-grid">'];

  for (const b of data.bodies.bodies) {
    const people = data.officials.officials.filter((o) => o.governing_body === b.id);
    if (!people.length) continue;   // the county has no local roster

    out.push(`      <div class="officials-card fade-in" id="officials-${esc(b.id)}">`);
    out.push(`        <h3 class="officials-card-title">${b.name}</h3>`);
    if (contested.has(b.id)) {
      out.push('        <a class="officials-contested" href="/elections">On the November 3 ballot →</a>');
    }
    out.push('        <ul class="officials-list">');
    for (const o of people) {
      const who = o.vacant
        ? '<span class="officials-vacant">Vacant</span>'
        : esc(o.name);
      const tag = o.seat_type !== 'elected'
        ? ` <span class="officials-seat">${o.seat_type}</span>` : '';
      // The colon is real text, hidden visually by the two-column layout: without
      // it, anything reading the page without CSS — reader mode, a screen
      // reader, copy and paste — gets "MayorChance Mullen".
      out.push(`          <li><span class="officials-role">${esc(o.title)}</span><span class="officials-sep">: </span><span class="officials-name">${who}${tag}</span></li>`);
    }
    out.push('        </ul>');
    out.push(`        <div class="officials-verified">Roster verified ${data.officials.verified}</div>`);
    out.push('      </div>');
  }

  out.push('    </div>');
  return out.join(NL);
}

// Village card rows, in a fixed order from structured fields. A missing
// field is a build error, except the ops/capital split, which a village may
// simply not have published: that renders without the split and is listed in
// the build summary as a gap.
const villageGaps = [];
function villageRows(b, budgetRow) {
  const need = { composition: b.composition, area_sq_miles: b.area_sq_miles, meeting_schedule: b.meeting_schedule, offices_address: b.offices_address, budget: b.budget, clerk: b.clerk };
  for (const [k, v] of Object.entries(need)) {
    if (v === null || v === undefined) fail('bodies.json', `${b.id} is a village with no ${k} — both village cards must carry the same rows`);
  }
  if (b.budget && !b.budget.breakdown) villageGaps.push(`${b.id}: no operating/capital budget split`);
  return [
    { key: 'Governing Body', value: b.composition || '' },
    ...(b.budget ? [budgetRow()] : []),
    { key: 'Area', value: `${b.area_sq_miles} square miles` },
    { key: 'Meetings', value: (b.meeting_schedule || {}).cadence_detail || '' },
    { key: 'Village Hall', value: b.offices_address || '' },
    { key: 'Clerk', value: clerkLine(b.clerk) },
  ];
}

// "Adriana Rugova, Village Clerk — 200 Fifth Avenue, 3rd Floor · 914-231-3320 · hours"
function clerkLine(c) {
  if (!c) return '';
  const who = c.name ? `${c.name}, ${c.title}` : c.title;
  return `${who} — ${[c.office, c.phone, c.hours].filter(Boolean).join(' · ')}`;
}

function generateGovernanceCards(data, r) {
  const out = ['    <div class="gov-grid">'];
  for (const b of data.bodies.bodies) {
    const accent = b.accent && b.accent !== 'none' ? `${b.accent}-top ` : '';
    out.push(`      <div class="gov-card ${accent}fade-in">`);
    out.push(`        <div class="gov-card-label">${b.label}</div>`);
    out.push(`        <h3>${b.name}</h3>`);
    out.push(`        <p>${r(b.description, 'bodies.json')}</p>`);
    out.push('        <div class="gov-card-detail">');

    const budgetRow = () => {
      const fact = r(`{{fact:${b.budget.fact_ref}}}`, 'bodies.json');
      const bd = b.budget.breakdown;
      if (bd && bd.single_fund) {
        // One general fund, no separate capital budget: say so in the row
        // rather than implying a split that does not exist.
        const inc = b.budget.note ? ` ${r(b.budget.note, 'bodies.json')}` : '';
        return { key: b.budget.label, value: `${fact} general fund${inc} — ${bd.note}` };
      }
      const split = bd
        ? ` (${r(`{{fact:${bd.operating_fact_ref}}}`, 'bodies.json')} operating + ${r(`{{fact:${bd.capital_fact_ref}}}`, 'bodies.json')} capital)`
        : '';
      const note = b.budget.note ? ` ${r(b.budget.note, 'bodies.json')}` : '';
      return { key: b.budget.label, value: `${fact}${split}${note}` };
    };
    // The two village cards are built from the same structured fields in the
    // same order, so one cannot quietly carry a row the other lacks.
    const rows = b.type === 'village'
      ? villageRows(b, budgetRow)
      : b.detail_rows.slice();
    if (b.type !== 'village' && b.budget) rows.splice(1, 0, budgetRow());
    for (const row of rows) {
      out.push(`          <div class="detail-row"><span class="detail-key">${row.key}</span><span class="detail-val">${r(row.value, 'bodies.json')}</span></div>`);
    }
    out.push('        </div>');
    const domain = b.website.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
    out.push(`        <a href="${esc(b.website)}" target="_blank" class="gov-link">${domain} →</a>`);
    out.push('        <div class="source-links">');
    for (const l of b.source_links) {
      out.push(`          <a href="${esc(l.url)}" target="_blank" class="source-link">${l.label}</a>`);
    }
    out.push('        </div>');
    out.push('      </div>');
    out.push('');
  }

  // Quick-reference tile — a routing list, not a governing body.
  const q = data['quick-reference'];
  out.push('      <div class="gov-card fade-in" style="background: var(--light); border-style: dashed;">');
  out.push(`        <div class="gov-card-label">${q.label}</div>`);
  out.push(`        <h3>${q.title}</h3>`);
  out.push('        <div class="qr-list" style="font-size:13px;line-height:1.6;">');
  const lines = q.entries.map((x) => {
    let line = `          <strong>${x.question}</strong> → ${x.route_to}`;
    // Entries with schedules get the contact, a link and a collapsed list,
    // so the tile stays a one-line-per-route list until a reader opens one.
    if (x.details && x.details.length) {
      const contact = [x.phone && r(x.phone, 'quick-reference.json'), x.note && r(x.note, 'quick-reference.json')]
        .filter(Boolean).join(' · ');
      line += `<br><span class="qr-contact">${contact}</span>`
        + `<details class="qr-details"><summary>Schedule &amp; details</summary><ul>`
        + x.details.map((d) => `<li>${esc(r(d, 'quick-reference.json'))}</li>`).join('')
        + `</ul>${x.url ? `<a href="${esc(x.url)}" target="_blank" class="qr-link">${esc(x.url_label || 'Official page')} →</a>` : ''}</details>`;
    }
    return line;
  });
  out.push(lines.join('<br><br>\n'));
  out.push('        </p>');
  out.push('      </div>');
  out.push('    </div>');
  return out.join('\n');
}

function generateMeetingSchedule(data, r) {
  const out = [];
  for (const b of data.bodies.bodies) {
    if (!b.meeting_schedule || !b.board_name) continue;
    const ms = b.meeting_schedule;
    const domain = b.website.replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/$/, '');
    out.push('          <tr>');
    out.push(`            <td><span class="body-name">${b.board_name}</span><br><a href="${esc(b.website)}" target="_blank" class="meeting-link">${domain}</a></td>`);
    out.push(`            <td>${ms.cadence_detail || ms.cadence}</td>`);
    out.push(`            <td>${ms.address_display || ms.address}</td>`);
    out.push(`            <td>${r(ms.participation, 'bodies.json')}</td>`);
    out.push('          </tr>');
  }
  for (const x of data.bodies.extra_schedule_rows || []) {
    out.push('          <tr>');
    out.push(`            <td><span class="body-name">${x.name}</span></td>`);
    out.push(`            <td>${r(x.schedule, 'bodies.json')}</td>`);
    out.push(`            <td>${r(x.location, 'bodies.json')}</td>`);
    out.push(`            <td>${r(x.participation, 'bodies.json')}</td>`);
    out.push('          </tr>');
  }
  return out.join('\n');
}

// A Taxes explainer built from bodies.json, so the two village blocks share
// one sentence structure and one kind of link:
//   "Village taxes fund <services>. FY2026–27 budget: <total>.
//    Tax change: <x> <measure> increase, <over|within> the state tax cap."
// followed by "<short name> budget documents", the body's own budget page.
function explainerFromBody(raw, data, r) {
  const b = data.bodies.bodies.find((x) => x.id === raw.body_ref);
  if (!b) { fail('taxes.json', `explainer ${raw.id}: unknown body_ref "${raw.body_ref}"`); return raw; }
  const tc = b.budget && b.budget.tax_change;
  const budgetLink = (b.source_links || []).find((l) => /budget/i.test(l.label));
  for (const [k, v] of Object.entries({ services: b.services, budget: b.budget, 'budget.tax_change': tc, 'a budget source link': budgetLink })) {
    if (!v) fail('bodies.json', `${b.id} has no ${k}, needed for its Taxes explainer`);
  }
  if (!b.budget || !tc || !budgetLink || !b.services) return raw;
  const total = r(`{{fact:${b.budget.fact_ref}}}`, 'bodies.json');
  const change = r(`{{fact:${tc.fact_ref}}}`, 'bodies.json');
  const cap = tc.cap === 'over' ? 'over' : 'within';
  return {
    ...raw,
    title: b.name,
    description: `Village taxes fund ${b.services}. ${b.budget.label}: ${total}. Tax change: ${change} ${tc.measure} increase, ${cap} the state tax cap.`,
    link: { label: `${b.short_name} budget documents`, url: budgetLink.url },
  };
}

function generateTaxSection(data, r) {
  const t = data.taxes;
  const out = [`    <p class="section-intro">${r(t.section_intro, 'taxes.json')}</p>`];

  out.push('    <div class="tax-layout">');
  out.push('      <div class="tax-visual">');
  for (const b of t.bars) {
    const name = `${b.icon ? b.icon + ' ' : ''}${b.label}`;
    const detail = b.detail ? `<div class="tax-bar-detail">${r(b.detail, 'taxes.json')}</div>` : '';
    // A null width is a body with no published share: an empty track, so the
    // row is there but nothing about it reads as a proportion.
    const track = b.bar_width === null
      ? '<div class="tax-bar-track is-unknown"></div>'
      : `<div class="tax-bar-track"><div class="tax-bar-fill bar-${b.fill_style}" style="width:${b.bar_width}%"></div></div>`;
    out.push(`        <div class="tax-bar-row fade-in"><div class="tax-bar-header"><span class="tax-bar-name">${name}</span><span class="tax-bar-pct">${b.percent_text}</span></div>${detail}${track}</div>`);
  }

  out.push(`        <div class="tax-note fade-in">${r(t.note, 'taxes.json')}</div>`);
  out.push('      </div>');
  out.push('      <div class="tax-explainer">');
  for (const raw of t.explainers) {
    const e = raw.body_ref ? explainerFromBody(raw, data, r) : raw;
    if (!e.title || !e.description) { fail('taxes.json', `explainer ${raw.id} needs body_ref, or title and description`); continue; }
    const accent = e.accent && e.accent !== 'none' ? `${e.accent} ` : '';
    const title = `${e.icon ? e.icon + ' ' : ''}${e.title}`;
    const link = e.link
      ? `<a href="${esc(e.link.url)}" target="_blank" class="issue-source-link">${e.link.label}</a>` : '';
    out.push(`        <div class="tax-explainer-block ${accent}fade-in" data-body="${esc(raw.body_ref || raw.governing_body || raw.id)}"><div class="teb-title">${title}</div><div class="teb-desc">${r(e.description, 'taxes.json')}</div>${link}</div>`);
  }
  out.push('      </div>');
  out.push('    </div>');

  // Like-for-like village comparison, below the overall breakdown. Bar
  // lengths come from the facts' numeric values, so it is to scale.
  if (t.comparison) {
    const c = t.comparison;
    const rows = c.entries.map((e) => {
      const f = r.byId.get(e.fact_ref);
      if (!f) { fail('taxes.json', `comparison.${e.id}.fact_ref → unknown fact "${e.fact_ref}"`); return null; }
      if (typeof f.value !== 'number') { fail('taxes.json', `comparison.${e.id}: fact "${e.fact_ref}" has no numeric value to size a bar`); return null; }
      return { e, value: f.value, amount: r(`{{fact:${e.fact_ref}}}`, 'taxes.json') };
    }).filter(Boolean);
    const max = Math.max(...rows.map((x) => x.value));
    out.push('    <div class="tax-compare fade-in">');
    out.push(`      <h3 class="tax-compare-title">${c.title}</h3>`);
    if (c.subtitle) out.push(`      <div class="tax-compare-sub">${r(c.subtitle, 'taxes.json')}</div>`);
    out.push('      <div class="tax-compare-grid">');
    for (const { e, value, amount } of rows) {
      const width = Math.round((value / max) * 1000) / 10;
      out.push(`        <div class="tax-compare-card" data-body="${esc(e.governing_body || e.id)}"><div class="tax-compare-label">${e.label}</div><div class="tax-compare-amount">${amount}</div><div class="tax-bar-track"><div class="tax-bar-fill bar-${e.fill_style}" style="width:${width}%"></div></div></div>`);
    }
    out.push('      </div>');
    if (c.note) out.push(`      <p class="tax-compare-note">${r(c.note, 'taxes.json')}</p>`);
    out.push('    </div>');
  }

  // Outbound reading, last on the page: a reader who wants the primary
  // source should not have to hunt for it beneath this site's summary.
  if (t.learn_more) {
    out.push('    <div class="learn-more fade-in">');
    out.push(`      <h3 class="learn-more-title">${t.learn_more.title || 'Learn more'}</h3>`);
    out.push('      <ul class="learn-more-list">');
    for (const l of t.learn_more.links) {
      const note = l.note ? `<span class="learn-more-note">${r(l.note, 'taxes.json')}</span>` : '';
      out.push(`        <li><a href="${esc(l.url)}" target="_blank" rel="noopener">${r(l.label, 'taxes.json')} →</a>${note}</li>`);
    }
    out.push('      </ul>');
    out.push('    </div>');
  }

  return out.join('\n');
}

function generateGetInvolved(data) {
  return data.bodies.bodies
    .filter((b) => b.meeting_schedule)
    .map((b) => {
      const ms = b.meeting_schedule;
      const icon = b.icon ? `${b.icon} ` : '';
      return `            <span class="meeting-chip">${icon}${b.short_name} — ${ms.cadence} · ${ms.address}</span>`;
    }).join('\n');
}

// Get Involved · "Vote in every election". The dates come from facts.json
// like everywhere else, so the page cannot disagree with the Elections page.
function generateInvolvedVote(data, r) {
  const at = 'get-involved';
  const box = (label, value, note) => [
    '        <div class="vote-fact">',
    `          <div class="vote-fact-label">${label}</div>`,
    `          <div class="vote-fact-value">${value}</div>`,
    note ? `          <div class="vote-fact-note">${note}</div>` : '',
    '        </div>',
  ].filter(Boolean).join(NL);
  return [
    '      <div class="vote-facts">',
    box('Last election', r('{{fact:election-date-2026}}', at),
      'Village of Pelham, Village of Pelham Manor and Town of Pelham races were all on this ballot.'),
    box('Results', 'Official results',
      `<a href="/elections#results">Official results</a> from the <a href="https://www.westchestercountyny.gov/boe" target="_blank">Westchester County Board of Elections</a>, updated ${r('{{fact:election-results-snapshot-2026.short}}', at)}.`),
    box('Register', 'Any time',
      'Each election has its own deadline: <a href="https://www.elections.ny.gov" target="_blank">elections.ny.gov</a> or the <a href="https://www.westchestercountyny.gov/boe" target="_blank">Westchester County Board of Elections</a>.'),
    '      </div>',
  ].join(NL);
}

// Get Involved · "Run for office": every elected seat in Pelham, from the
// roster. Staff and appointed posts are left out — nobody runs for those.
function generateElectedOffices(data) {
  const out = ['      <ul class="office-list">'];
  for (const b of data.bodies.bodies) {
    const seats = data.officials.officials.filter((o) => o.governing_body === b.id && o.seat_type === 'elected');
    if (!seats.length) continue;
    const titles = [];
    for (const o of seats) {
      const t = titles.find((x) => x.title === o.title);
      if (t) t.n++; else titles.push({ title: o.title, n: 1 });
    }
    const list = titles.map((t) => (t.n > 1 ? `${t.n} × ${t.title}` : t.title)).join(' · ');
    out.push(`        <li><span class="office-body">${b.name}</span><span class="office-count">${seats.length} elected seat${seats.length === 1 ? '' : 's'}</span><span class="office-titles">${list}</span></li>`);
  }
  out.push('      </ul>');
  return out.join(NL);
}

function generateFooter(data, r) {
  const links = data.sources.sources
    .map((s) => `<a href="${esc(s.url)}" target="_blank">${s.domain}</a>`).join(' · ');
  return [
    `  <p style="margin-top:8px;">Sources: ${links}</p>`,
    `  <p style="margin-top:8px;">This site is for informational purposes. For official information, always check government websites directly. Last updated ${r('{{fact:site-last-updated}}', 'footer')}.</p>`,
  ].join('\n');
}

// KNOWN_ISSUES for the RAG step in ask-pelham.js.
//
// The KEYS are canonical values stored in Supabase articles.matched_issue by
// check_examiner.py in the companion repo, so they are taken verbatim from
// issues[].rag_issue and must never be derived from the issue id — renaming
// one stops matching every article already tagged with the old spelling, and
// nothing in the test suite would notice.
//
// Only the keyword lists are generated. Cards whose rag_issue is null are
// skipped: no stored article is tagged with them, so a key would match
// nothing. rag_only_issues carries the canonical issues that have no card.
// The site pages and anchors Ask Pelham may cite in its USED_SOURCES line,
// and the contested issues whose citations come from their issue card. Spliced
// into ask-pelham.js, so a renamed card or a new meeting is picked up by the
// next build rather than by hand.
function generateSiteSources(data) {
  const { SITE_URL } = require('./page-shell');
  const pages = {};
  for (const pg of data.pages.pages) {
    const key = pg.url.replace(/^\//, '');
    if (!key || ['ask', 'subscribe', 'about'].includes(key)) continue;
    pages[key] = PAGE_TITLES[pg.id] || pg.label;
  }
  const anchors = {};
  for (const i of data.issues.issues) anchors[`issues#${i.id}`] = plain(i.title.replace(/\{\{[^}]+\}\}/g, '').trim());
  if (data.elections.results) anchors['elections#results'] = 'Election results (official, Westchester County Board of Elections)';
  for (const m of data.meetings.meetings.filter((x) => x.status === 'published')) {
    anchors[`meetings#${m.id}`] = `Meeting summary — ${m.title}`;
  }
  const contested = data.issues.issues.filter((i) => (i.contested_keywords || []).length).map((i) => ({
    anchor: `issues#${i.id}`,
    keywords: i.contested_keywords.map((k) => k.toLowerCase()),
    // External sources only; the card's own /meetings links are cited as anchors.
    sources: i.sources.filter((s) => /^https?:/.test(s.url) && isAllowedSource(s.url))
      .map((s) => ({ title: plain(s.label), url: s.url, published_at: s.date || null })),
  }));
  return [
    `const SITE_URL = ${JSON.stringify(SITE_URL)};`,
    `const SITE_PAGES = ${JSON.stringify(pages, null, 2)};`,
    `const SITE_ANCHORS = ${JSON.stringify(anchors, null, 2)};`,
    `const CONTESTED_ISSUES = ${JSON.stringify(contested, null, 2)};`,
  ].join(NL);
}

function generateKnownIssues(data) {
  const entries = [];
  for (const i of data.issues.issues) {
    if (!i.rag_issue) continue;
    entries.push([i.rag_issue, i.rag_keywords || []]);
  }
  for (const [key, kws] of Object.entries(data.issues.rag_only_issues || {})) {
    entries.push([key, kws]);
  }

  const seen = new Set();
  for (const [key] of entries) {
    if (seen.has(key)) fail('issues.json', `duplicate rag_issue key "${key}"`);
    seen.add(key);
  }

  // Emission order is load-bearing: matchIssue breaks longest-match ties by
  // iteration order, and many keywords across issues are the same length
  // ("colonial" and "flooding" are both 8). rag_order pins it so generating
  // the map cannot silently re-route a question.
  const order = data.issues.rag_order || [];
  const missing = [...seen].filter((k) => !order.includes(k));
  const extra = order.filter((k) => !seen.has(k));
  if (missing.length) fail('issues.json', `rag_order is missing: ${missing.join(', ')}`);
  if (extra.length) fail('issues.json', `rag_order names unknown issues: ${extra.join(', ')}`);
  entries.sort((a, b) => order.indexOf(a[0]) - order.indexOf(b[0]));
  // A keyword on two issues makes routing depend on object order.
  const owner = new Map();
  for (const [key, kws] of entries) {
    for (const k of kws) {
      if (owner.has(k)) {
        fail('issues.json', `keyword "${k}" is claimed by both "${owner.get(k)}" and "${key}" — longest-match routing would depend on key order`);
      }
      owner.set(k, key);
      if (k !== k.toLowerCase()) fail('issues.json', `rag keyword "${k}" must be lowercase`);
    }
  }

  // Bare identifier keys where JS allows it, quoted otherwise — matching how
  // the map was written by hand.
  const q = (v) => `'${v.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
  const lines = entries.map(([key, kws]) => {
    const k = /^[a-z][a-zA-Z0-9]*$/.test(key) ? key : q(key);
    return `  ${k}: [${kws.map(q).join(', ')}],`;
  });
  return ['const KNOWN_ISSUES = {', ...lines, '};'].join('\n');
}

// The mission text under the hero heading. In hero.json so the words a
// resident reads first sit with the rest of the site's content.
function generateHeroLead(data, r) {
  return data.hero.lead.map((t, i) => (i === 0
    ? `      <p class="hero-lead">${r(t, 'hero.json')}</p>`
    : `      <p class="hero-lead" style="margin-top:12px; font-size:15px;">${r(t, 'hero.json')}</p>`)).join(NL);
}

function generateHeroStats(data, r) {
  const parts = data.hero.stats.map((s) => {
    const num = r(`{{fact:${s.fact_ref}}}`, 'hero.json');
    const inner = `        <span class="stat-num">${num}</span>\n`
      + `        <span class="stat-label">${s.label}</span>`;
    // A stat with a destination is an ordinary link now. In the single-page
    // layout it switched an Explore tab via JS; each section has its own page.
    return s.link_url
      ? `      <a href="${esc(s.link_url)}" class="stat">\n${inner}\n      </a>`
      : `      <div class="stat">\n${inner}\n      </div>`;
  });
  return parts.join('\n      <hr class="stat-divider">\n');
}

function generateSourceChips(data) {
  const out = ['    <div style="display: flex; gap: 10px; flex-wrap: wrap; margin-bottom: 28px;">'];
  for (const s of data.sources.sources) out.push(`      <span class="source-chip">✓ ${s.domain}</span>`);
  out.push('    </div>');
  return out.join('\n');
}

function generateAboutSources(data) {
  return data.sources.sources
    .map((s) => `          <a href="${esc(s.url)}" target="_blank" class="source-link about-source-link">↗ ${s.domain} — ${s.short_name || s.name}</a>`)
    .join('\n');
}

// ── Home digest blocks ─────────────────────────────────────────────────────
// The homepage is a doorway, not a copy of the site. Each block shows a few
// items and links to the page that holds all of them.

// The first three cards in sortedIssues() order — the same cards, in the
// same order, that open the Issues page.
function generateIssuePreviews(data, r, limit = 3) {
  const picked = sortedIssues(data)
    .filter((i) => i.show_on_home !== false)
    .slice(0, limit);

  const cards = picked.map((i) => {
    // Some issues read better on a topic page than on their own card: a
    // budget issue belongs on /taxes, an election issue on /elections.
    const href = i.link_to || `/issues#${esc(i.id)}`;
    const link = `<a href="${esc(href)}" class="issue-source-link">Read more →</a>`;
    return `      <div class="issue-card fade-in"><span class="issue-tag tag-${i.tag_style}">${i.tag}</span>`
      + `<h3>${r(i.title, 'issues.json')}</h3>`
      + `<div class="issue-status"><div class="status-dot dot-${i.status}"></div>${r(i.status_label, 'issues.json')}</div>${link}</div>`;
  });
  return ['    <div class="issues-grid issues-grid-3">', ...cards, '    </div>'].join(NL);
}

// One card per board, the same meetings the Meetings page opens on.
function generateMeetingPreviews(data, r) {
  const published = data.meetings.meetings.filter((m) => m.status === 'published');
  const cards = latestPerBody(published).map((m) => {
    const body = data.bodies.bodies.find((b) => b.id === m.governing_body);
    const when = new Date(m.date + 'T12:00:00Z').toLocaleDateString('en-US',
      { month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
    const mins = m.duration_min ? `<span class="mtg-card-meta">⏱ ${m.duration_min} min</span>` : '';
    return `      <a class="mtg-card fade-in" href="/meetings#${esc(m.id)}">`
      + `<span class="mtg-card-body">${body.name}</span>`
      + `<span class="mtg-card-date">${when}</span>`
      + `<span class="mtg-card-detail">${m.selector.detail.split(' · ')[0]}</span>`
      + `${mins}</a>`;
  });
  return ['    <div class="mtg-card-grid">', ...cards, '    </div>'].join(NL);
}

// Election announcement, shown until election day. Like the nav badge it
// carries its own expiry rather than being omitted at build time, so app.js
// clears it after the day even if nobody rebuilds the site. The countdown is
// filled in by app.js for the same reason: a day count written at build time
// would go stale, and would make the build output change every day.
function generateElectionsBanner(data, r) {
  const date = data.elections.election_date;
  const post = data.elections.results_banner;
  if (post) {
    // After the election: that it was held, and a link to the Board of
    // Elections' official results, dated by the same snapshot fact as the
    // card and the AI rule. It retires itself after its review date, like
    // the pre-election banner.
    return [
      `<section class="home-banner" id="home-election" data-hide-after="${esc(post.review_by)}">`,
      '  <div class="content-wrap home-banner-inner">',
      '    <div class="home-banner-body">',
      '      <div class="home-banner-eyebrow">🗳 Election held</div>',
      `      <h2 class="home-banner-date">${r('{{fact:election-date-2026}}', 'elections.json')}</h2>`,
      `      <p class="home-banner-text">${data.elections.races.length} contested races · ${data.elections.candidates.length} candidates · <a href="/elections#results" style="color: inherit; text-decoration: underline;">Official results</a> from the <a href="https://www.westchestercountyny.gov/boe" target="_blank" style="color: inherit; text-decoration: underline;">Westchester County Board of Elections</a>, updated ${r('{{fact:election-results-snapshot-2026.short}}', 'elections.json')}.</p>`,
      '    </div>',
      '    <a class="home-banner-cta" href="/elections">See the candidates →</a>',
      '  </div>',
      '</section>',
    ].join(NL);
  }
  const races = data.elections.races.length;
  const cands = data.elections.candidates.length;
  // The debate count retires itself after the last debate, like the banner
  // itself after election day.
  const d = data.elections.debates;
  const debates = d && d.events.length
    ? `<span class="home-banner-debates" data-hide-after="${esc(d.hide_after)}"> · ${d.events.length} debates ${r('{{fact:debates-2026.short}}', 'elections.json')}</span>`
    : '';
  return [
    `<section class="home-banner" id="home-election" data-hide-after="${esc(date)}">`,
    '  <div class="content-wrap home-banner-inner">',
    '    <div class="home-banner-body">',
    '      <div class="home-banner-eyebrow">🗳 Election Day</div>',
    `      <h2 class="home-banner-date">${r('{{fact:election-date-2026}}', 'elections.json')}</h2>`,
    `      <div class="home-banner-countdown" data-countdown-to="${esc(date)}" hidden></div>`,
    `      <p class="home-banner-text">${races} contested races · ${cands} candidates · Polls open ${r('{{fact:polling-hours}}', 'elections.json')}${debates}</p>`,
    '    </div>',
    '    <a class="home-banner-cta" href="/elections">See who\'s running →</a>',
    '  </div>',
    '</section>',
  ].join(NL);
}

// Email signup, in two sizes sharing one form: the full section (Get
// Involved, /subscribe) and a slim band (home, under the hero). The page id
// is sent as `source` so the subscribers table records where each signup
// came from. app.js intercepts the submit and posts JSON to /api/subscribe;
// the method/action are the fallback if the script never runs, and the
// function answers a plain form post with its own confirmation page. The
// honeypot is hidden inline so it stays off screen even if the stylesheet
// fails to load. Both sizes use the same ids, so a page carries only one.
function signupFormMarkup(pageId, { visibleLabel }) {
  return [
    '    <form class="signup-form" id="signup-form" method="post" action="/api/subscribe">',
    `      <input type="hidden" name="source" value="${esc(pageId)}">`,
    `      <label class="${visibleLabel ? 'signup-label' : 'visually-hidden'}" for="signup-email">Email address</label>`,
    '      <div class="signup-row">',
    '        <input type="email" id="signup-email" name="email" class="signup-input" required autocomplete="email" placeholder="you@example.com">',
    '        <button type="submit" class="signup-btn">Sign me up →</button>',
    '      </div>',
    '      <div class="signup-hp" aria-hidden="true" style="position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;">',
    '        <label for="signup-website">Leave this field empty</label>',
    '        <input type="text" id="signup-website" name="website" tabindex="-1" autocomplete="off">',
    '      </div>',
    '    </form>',
    '    <p class="signup-msg" role="status" aria-live="polite" hidden></p>',
  ];
}

function generateSignupForm(pageId) {
  // On /subscribe the form is the whole page, so its heading is the h1.
  const h = pageId === 'subscribe' ? 'h1' : 'h2';
  return [
    `<section class="section signup-section${pageId === 'subscribe' ? ' signup-page' : ''}" id="signup">`,
    '  <div class="content-wrap signup-inner">',
    '    <div class="signup-copy">',
    `      <${h} class="section-title">Stay informed about Pelham</${h}>`,
    '      <p class="section-intro">Get monthly updates on local government, meetings, and civic issues — delivered to your inbox.</p>',
    '    </div>',
    ...signupFormMarkup(pageId, { visibleLabel: true }),
    '    <p class="signup-note">Your email address is used only to send you civic updates about Pelham. It is never shared or sold.</p>',
    '  </div>',
    '</section>',
  ].join(NL);
}

// Slim band for prime position on the home page: a short heading, the
// field and the button. The privacy line is kept, shortened, because this
// is still where the address is collected.
function generateSignupSlim(pageId) {
  return [
    '<section class="signup-slim" id="signup">',
    '  <div class="content-wrap signup-slim-inner">',
    '    <h2 class="signup-slim-title">Stay informed</h2>',
    ...signupFormMarkup(pageId, { visibleLabel: false }),
    '    <p class="signup-note">Monthly civic updates about Pelham. Never shared or sold.</p>',
    '  </div>',
    '</section>',
  ].join(NL);
}

// =========================================================================
// PAGE ASSEMBLY
// =========================================================================
//
// Each page is content/pages/<id>.html — hand-written markup with BUILD
// anchors marking where generated blocks go — wrapped in the shared shell.
//
// A page only receives the blocks whose anchors it actually contains, so
// adding a block to a page is a matter of pasting the anchor pair into its
// partial. An anchor with no matching generator is a build error, rather
// than silently rendering an empty region.

function pageBlocks(data, r) {
  return {
    'hero-lead': () => generateHeroLead(data, r),
    'hero-stats': () => generateHeroStats(data, r),
    'elections-banner': () => generateElectionsBanner(data, r),
    'issue-previews': () => generateIssuePreviews(data, r),
    'meeting-previews': () => generateMeetingPreviews(data, r),
    issues: () => generateIssueCards(data, r),
    elections: () => generateElections(data, r),
    meetings: () => generateMeetings(data, r),
    taxes: () => generateTaxSection(data, r),
    governance: () => generateGovernanceCards(data, r),
    'layer-diagram': () => generateLayerDiagram(data, r),
    'officials-cards': () => generateOfficialsCards(data, r),
    'source-chips': () => generateSourceChips(data),
    'get-involved': () => generateGetInvolved(data),
    'involved-vote': () => generateInvolvedVote(data, r),
    'elected-offices': () => generateElectedOffices(data),
    'meeting-schedule': () => generateMeetingSchedule(data, r),
    'about-sources': () => generateAboutSources(data),
    'signup-form': (pageId) => generateSignupForm(pageId),
    'signup-slim': (pageId) => generateSignupSlim(pageId),
  };
}

const PAGE_TITLES = {
  home: 'Home',
  issues: 'Current Issues',
  elections: '2026 Elections',
  meetings: 'Meeting Summaries',
  'get-involved': 'How to Get Involved',
  taxes: 'Where Your Taxes Go',
  'gov-101': 'Who Governs Pelham',
  'ask-ai': 'Ask Pelham AI',
  subscribe: 'Stay informed about Pelham',
  about: 'About & Corrections',
};

const PAGE_DESCRIPTIONS = {
  home: 'Public information about local government in Pelham, NY — meetings, elections, taxes and how to take part.',
  issues: 'The issues currently being debated in Pelham board meetings and local coverage, each with its source.',
  elections: 'Who is running in the November 2026 Pelham elections, what they stand for, and how to vote.',
  meetings: 'AI-generated summaries of every processed public meeting in Pelham — executive, detailed and full transcript.',
  'get-involved': 'How to email an official, speak at a public meeting, write to the editor, or organise with neighbours in Pelham.',
  taxes: 'Where Pelham property taxes go — the school district, village, county and town shares.',
  'gov-101': 'How Pelham is governed: two villages, a town, a school district and the county, and who to call for what.',
  'ask-ai': 'An assistant that answers questions about Pelham civic life using only the local sources this site relies on.',
  about: 'How this site is made, the sources it draws on, and how to report an error.',
  subscribe: 'Sign up for updates on Pelham local government, meetings and civic issues.',
};

function buildPages(data, r) {
  const { generatePageShell, SITE_URL } = require('./page-shell');
  const blocks = pageBlocks(data, r);
  const written = [];

  for (const pg of data.pages.pages) {
    const partialPath = p('content', 'pages', `${pg.id}.html`);
    if (!fs.existsSync(partialPath)) {
      fail('pages.json', `${pg.id} has no partial at content/pages/${pg.id}.html`);
      continue;
    }

    let html = generatePageShell({
      title: PAGE_TITLES[pg.id] || pg.label,
      activePage: pg.id,
      content: read(partialPath).replace(/\n$/, ''),
      description: PAGE_DESCRIPTIONS[pg.id],
      canonical: SITE_URL + pg.url,
      data,
      resolve: r,
    });

    // Splice only the anchors this page actually carries.
    const wanted = [...new Set([...html.matchAll(/<!--\s*BUILD:([a-z-]+)\s*-->/g)].map((m) => m[1]))];
    for (const name of wanted) {
      if (!blocks[name]) {
        fail(`content/pages/${pg.id}.html`, `anchor BUILD:${name} has no generator`);
        continue;
      }
      html = splice(html, name, blocks[name](pg.id), 'html');
    }

    written.push([p(pg.file), html, pg]);
  }
  return written;
}

// =========================================================================
// PHASE 4 — splice into index.html
// =========================================================================
function splice(html, name, body, kind) {
  const open = kind === 'js' ? `/* BUILD:${name} */` : `<!-- BUILD:${name} -->`;
  const close = kind === 'js' ? `/* /BUILD:${name} */` : `<!-- /BUILD:${name} -->`;

  if (html.split(open).length !== 2) { fail('index.html', `anchor ${open} must appear exactly once`); return html; }
  if (html.split(close).length !== 2) { fail('index.html', `anchor ${close} must appear exactly once`); return html; }
  if (body.includes('BUILD:')) { fail(name, 'generated output contains a BUILD anchor string'); return html; }

  const a = html.indexOf(open);
  const b = html.indexOf(close);
  if (b < a) { fail('index.html', `anchor ${close} precedes ${open}`); return html; }

  const lineStart = html.lastIndexOf('\n', b) + 1;
  const closeIndent = html.slice(lineStart, b);
  return html.slice(0, a + open.length) + '\n' + body + '\n' + closeIndent + html.slice(b);
}

// =========================================================================
// PHASE 5 — validate output
// =========================================================================
function phase5(html, data, pageId = 'home') {
  const leftover = [...html.matchAll(/\{\{(fact|generated):([a-z0-9-]+)\}\}/g)].map((m) => m[0]);
  if (leftover.length) {
    fail(`${pageId} page`,
      `unresolved tokens in output: ${[...new Set(leftover)].join(', ')}. `
      + 'Tokens only resolve inside a BUILD anchor or in content/*.json — a token '
      + 'written into the static shell would be rewritten to a literal on the first '
      + 'build and never update again.');
  }

  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  const dupes = ids.filter((v, i) => ids.indexOf(v) !== i);
  if (dupes.length) fail(`${pageId} page`, `duplicate ids: ${[...new Set(dupes)].join(', ')}`);

  if (pageId !== 'meetings') {
    return { ids: ids.length, selectors: 0, sets: 0, archived: 0,
             ragKeys: data.issues.issues.filter((i) => i.rag_issue).length
                      + Object.keys(data.issues.rag_only_issues || {}).length };
  }

  const selectors = (html.match(/class="mtg-body-tab[ "]/g) || []).length;
  const sets = (html.match(/class="mtg-set"/g) || []).length;
  const published = data.meetings.meetings.filter((m) => m.status === 'published');
  // One tab per governing body with a published meeting; one summary per
  // published meeting, the latest of each body open and the rest in its list.
  const expectedSelectors = new Set(published.map((m) => m.governing_body)).size;
  if (selectors !== expectedSelectors) {
    fail('meetings page', `${selectors} body tabs but ${expectedSelectors} bodies with a published meeting`);
  }
  if (sets !== published.length) {
    fail('meetings page', `${sets} meeting summaries but ${published.length} published meetings`);
  }
  for (const m of published) {
    if (!html.includes(`class="mtg-set" data-meeting="${m.id}"`)) {
      fail('meetings page', `${m.id} has no summary`);
    }
  }

  return { ids: ids.length, selectors, sets, archived: published.length - expectedSelectors,
           ragKeys: data.issues.issues.filter((i) => i.rag_issue).length
                    + Object.keys(data.issues.rag_only_issues || {}).length };
}

// ── Source verification (--verify-sources) ─────────────────────────────────
// Walks the content files for citation URLs (any `source_url`, or `url` inside
// a source object), sends each unique URL one HEAD request with a browser
// user-agent, and reports the result. Hosts' robots.txt is honoured: a
// disallowed path is reported and not requested.

const VERIFY_FILES = ['facts', 'bodies', 'officials', 'issues', 'elections'];
const VERIFY_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36';
const VERIFY_TIMEOUT_MS = 10000;
const VERIFY_CONCURRENCY = 4;

function collectCitations() {
  const out = [];
  const walk = (v, where, rec) => {
    if (Array.isArray(v)) return v.forEach((x, i) => walk(x, `${where}[${i}]`, rec));
    if (!v || typeof v !== 'object') return;
    const id = v.id || rec;
    for (const [k, x] of Object.entries(v)) {
      const field = `${where}.${k}`;
      if ((k === 'source_url' || k === 'url') && typeof x === 'string' && /^https?:\/\//i.test(x)) {
        out.push({ url: x.trim(), rec: id || '(top level)', field });
      } else walk(x, field, id);
    }
  };
  for (const f of VERIFY_FILES) walk(readJson(path.join(CONTENT, `${f}.json`)), f, null);
  return out;
}

// Minimal robots.txt reader: the `User-agent: *` group, longest match wins,
// Allow beats Disallow on a tie, `*` and `$` wildcards supported.
const robotsCache = new Map();
function robotsRules(origin) {
  if (!robotsCache.has(origin)) {
    robotsCache.set(origin, fetch(`${origin}/robots.txt`, {
      headers: { 'User-Agent': VERIFY_UA },
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
    }).then((res) => (res.ok ? res.text() : '')).catch(() => '').then((txt) => {
      const rules = [];
      let agents = [], inRules = false;
      for (const raw of txt.split(/\r?\n/)) {
        const line = raw.replace(/#.*/, '').trim();
        const m = line.match(/^([a-z-]+)\s*:\s*(.*)$/i);
        if (!m) continue;
        const key = m[1].toLowerCase(), val = m[2].trim();
        if (key === 'user-agent') {
          if (inRules) { agents = []; inRules = false; }
          agents.push(val);
        } else if (key === 'allow' || key === 'disallow') {
          inRules = true;
          if (agents.includes('*') && val) rules.push({ allow: key === 'allow', path: val });
        }
      }
      return rules;
    }));
  }
  return robotsCache.get(origin);
}

function robotsAllows(rules, pathname) {
  let best = null;
  for (const r of rules) {
    const anchored = r.path.endsWith('$');
    const body = (anchored ? r.path.slice(0, -1) : r.path)
      .replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    const re = new RegExp('^' + body + (anchored ? '$' : ''));
    if (!re.test(pathname)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

async function checkUrl(url) {
  let u;
  try { u = new URL(url); } catch { return { kind: 'error', detail: 'invalid URL' }; }
  const rules = await robotsRules(u.origin);
  if (!robotsAllows(rules, u.pathname + u.search)) return { kind: 'robots' };

  const attempt = (method) => fetch(url, {
    method,
    redirect: 'follow',
    headers: { 'User-Agent': VERIFY_UA, Accept: 'text/html,application/xhtml+xml,*/*;q=0.8' },
    signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS),
  });
  try {
    let res = await attempt('HEAD');
    // Some servers refuse HEAD outright; one GET (body discarded) settles it.
    if (res.status === 405 || res.status === 501) {
      res = await attempt('GET');
      res.body?.cancel();
    }
    const s = res.status;
    const kind = s >= 200 && s < 300 ? 'ok' : s === 403 ? 'forbidden' : s === 404 || s === 410 ? 'notfound' : 'other';
    return { kind, status: s, redirected: res.redirected ? res.url : null };
  } catch (e) {
    if (e.name === 'TimeoutError' || e.name === 'AbortError') return { kind: 'timeout' };
    return { kind: 'error', detail: e.cause?.code || e.message };
  }
}

const isHomepage = (url) => {
  try { const u = new URL(url); return (u.pathname === '/' || u.pathname === '') && !u.search; }
  catch { return false; }
};

async function verifySources() {
  const cites = collectCitations();
  const byUrl = new Map();
  for (const c of cites) {
    if (!byUrl.has(c.url)) byUrl.set(c.url, []);
    byUrl.get(c.url).push(c);
  }
  const urls = [...byUrl.keys()];
  console.log(`\n  Verifying ${urls.length} unique URLs (${cites.length} citations in ${VERIFY_FILES.join(', ')})…\n`);

  const results = new Map();
  let next = 0;
  await Promise.all(Array.from({ length: VERIFY_CONCURRENCY }, async () => {
    while (next < urls.length) {
      const url = urls[next++];
      results.set(url, await checkUrl(url));
    }
  }));

  const LABEL = {
    ok: '200 OK', forbidden: '403 Forbidden (bot-blocked, may exist)', notfound: '404 Not Found',
    robots: 'robots.txt blocked (not requested)', timeout: `timeout (>${VERIFY_TIMEOUT_MS / 1000}s)`,
    other: 'other status', error: 'network error',
  };
  const order = ['notfound', 'timeout', 'error', 'other', 'forbidden', 'robots', 'ok'];
  const refs = (url) => byUrl.get(url).map((c) => `${c.field} (${c.rec})`);

  for (const kind of order) {
    const group = urls.filter((u) => results.get(u).kind === kind);
    if (!group.length) continue;
    console.log(`  ${LABEL[kind]} — ${group.length}`);
    for (const url of group) {
      const r = results.get(url);
      const extra = [r.status && kind !== 'ok' && kind !== 'forbidden' && kind !== 'notfound' ? `HTTP ${r.status}` : '',
        r.detail || '', r.redirected && r.redirected !== url ? `→ ${r.redirected}` : ''].filter(Boolean).join(' ');
      console.log(`    ${url}${extra ? '  ' + extra : ''}`);
      if (kind !== 'ok') refs(url).forEach((x) => console.log(`        ${x}`));
    }
    console.log('');
  }

  const broken = urls.filter((u) => ['notfound', 'timeout'].includes(results.get(u).kind));
  const homepages = urls.filter(isHomepage);
  if (broken.length) {
    console.log(`  ⚠ build warning: ${broken.length} cited URL(s) returned 404 or timed out`);
    for (const url of broken) {
      console.log(`    ${url}`);
      refs(url).forEach((x) => console.log(`        ${x}`));
    }
    console.log('');
  }
  if (homepages.length) {
    console.log(`  ⚠ citation quality: ${homepages.length} URL(s) point to a homepage, not the page with the claim`);
    for (const url of homepages) {
      console.log(`    ${url}`);
      refs(url).forEach((x) => console.log(`        ${x}`));
    }
    console.log('');
  }
  const counts = order.map((k) => [k, urls.filter((u) => results.get(u).kind === k).length])
    .filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', ');
  console.log(`  Summary: ${counts}. ${broken.length} broken, ${homepages.length} homepage citations. (Report only — exit 0.)\n`);
}

// =========================================================================
function main() {
  const data = phase1();
  if (errors.length) return report();

  const r = makeResolver(data.facts, data.elections.results);

  const promptText = buildPrompt(data, r);
  const promptModule = writePromptModule(promptText);

  // Nine pages, each a partial wrapped in the shared shell. index.html is
  // just the 'home' page now — it stopped being both input and output when
  // the content moved to content/pages/.
  const pages = buildPages(data, r);

  // Validate every page, not just the homepage.
  let stats = { ids: 0, selectors: 0, sets: 0, archived: 0, ragKeys: 0 };
  for (const [file, pageHtml, pg] of pages) {
    const st = phase5(pageHtml, data, pg.id);
    if (pg.id === 'meetings') stats = st;
    else stats.ids += st.ids;
  }

  // ask-pelham.js is part-generated too: its KNOWN_ISSUES map comes from
  // issues.json, everything else in the file is hand-written.
  let fn = read(p('netlify', 'functions', 'ask-pelham.js'));
  fn = splice(fn, 'known-issues', generateKnownIssues(data), 'js');
  fn = splice(fn, 'site-sources', generateSiteSources(data), 'js');
  // The results snapshot, from the same fact the card and the
  // prompt read, so the three cannot drift apart.
  fn = splice(fn, 'results-snapshot',
    [`const RESULTS_SNAPSHOT = ${JSON.stringify(plain(r('{{fact:election-results-snapshot-2026.short}}', 'facts.json')))};`,
      `const RESULTS_ATTRIBUTION = ${JSON.stringify(plain(r('{{results:town-supervisor}}', 'elections.json')))};`].join(NL), 'js');

  if (errors.length) return report();

  const targets = [
    ...pages.map(([file, pageHtml]) => [file, pageHtml]),
    [p('netlify', 'functions', 'ask-pelham.js'), fn],
    [p('netlify', 'functions', 'system-prompt.js'), promptModule],
    [p('blocked-at-build.txt'), writeBlockedAtBuild()],
  ];

  let changed = [];
  for (const [file, next] of targets) {
    const prev = fs.existsSync(file) ? read(file) : null;
    if (prev !== next) changed.push(path.relative(ROOT, file).replace(/\\/g, '/'));
    if (!CHECK) fs.writeFileSync(file, next);
  }

  if (CHECK && changed.length) {
    console.error('\n✗ --check: generated output differs from what is committed:');
    changed.forEach((f) => console.error(`    ${f}`));
    console.error('  Run `npm run build` and commit the result.\n');
    process.exit(1);
  }

  const used = r.used.size;
  console.log('');
  console.log('  Pelham build' + (CHECK ? ' (--check)' : ''));
  console.log('  ─────────────────────────────────────────────');
  console.log(`  content files      ${DATA_FILES.length} validated, 0 schema errors`);
  console.log(`  facts              ${data.facts.facts.length} defined, ${used} referenced by tokens`);
  console.log(`  officials          ${data.officials.officials.length}`);
  console.log(`  issues             ${data.issues.issues.length} (${data.issues.issues.filter((i) => i.show_on_home !== false).length} rendered)`);
  console.log(`  races / candidates ${data.elections.races.length} / ${data.elections.candidates.length}`);
  console.log(`  meetings           ${stats.selectors} body tabs, ${stats.sets} summaries (${stats.archived} in earlier-meeting lists), ${stats.sets * 3} partials`);
  console.log(`  pages generated    ${pages.length} (${pages.map(([, , pg]) => pg.id).join(', ')})`);
  console.log(`  html ids           ${stats.ids}, no duplicates`);
  if (stripped.length) {
    const kinds = [...new Set(stripped.map((s) => s.kind))].join(', ');
    console.log(`  partial comments   ${stripped.length} stripped (${kinds}) — kept in the partials`);
  }
  for (const s of stripped.filter((x) => x.kind === 'BUILD')) {
    console.log(`  ⚠ ${s.file} contained a BUILD comment; stripped, but that would have broken the splice`);
  }
  for (const g of villageGaps) console.log(`  ⚠ village gap       ${g}`);
  const res = data.elections && data.elections.results;
  if (res) {
    console.log(`  election results   ${plain(r('{{results:town-supervisor}}', 'elections.json'))}`);
  }
  console.log(`  system prompt      ${promptText.length.toLocaleString()} chars → netlify/functions/system-prompt.js`);
  console.log(`  KNOWN_ISSUES       ${stats.ragKeys} canonical keys → netlify/functions/ask-pelham.js`);
  console.log(`  output             ${changed.length ? changed.join(', ') : 'unchanged (idempotent)'}`);
  console.log('');
}

function report() {
  console.error('\n✗ build failed:\n');
  for (const e of errors) console.error(`    ${e}`);
  console.error('');
  process.exit(1);
}

// Exports must be assigned BEFORE main() runs: page-shell.js requires this
// module from inside main(), and would otherwise see an empty exports object.
module.exports = { generateNav, generateFooter, phase1, makeResolver, generateDebateSummary, DEBATE_SUMMARY_DISCLAIMER, DEBATE_SUMMARY_DISCLAIMER_NO_RECORDING, errors, verifyMarkerErrors, countVerifyMarkers, VERIFY_MARKER_EXCEPTIONS };

if (require.main === module) {
  if (process.argv.includes('--verify-sources')) verifySources();
  else main();
}
