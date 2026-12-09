#!/usr/bin/env node
// Pull-request check: what does this pull request do to the numbers, who reads those numbers,
// and what is the smallest fix. Writes a review (a summary plus line comments that carry one-click
// suggested changes) as review.json and review.md. Posting it is post-review.mjs's job.
//
//   node pr-check.mjs --repo=<dir> --base=<ref> --head=<ref> --model=<id> --price=<in,cached,out> --max-usd=3 \
//        [--readers=<file from readers-posthog.mjs>] [--title=...] [--body-file=<pull request description>] \
//        [--out=<dir>] [--env=<file with AI_GATEWAY_API_KEY>] [--no-fix] [--max-fixes=<n>]
//   --no-fix: stop after the find step (no fixes, no safety check); the review says how to ask for a fix
//   --max-fixes=<n>: write fixes for at most n alerts (0 to 4; default 4)
//   node pr-check.mjs --repo=<dir> --base=<ref> --head=<ref> --findings=<dir with backtest.json> [--fixes=<file>]
//        (no model: rebuild the review from a finished check, and optionally from saved fixes)
//
// Two steps. Find: one model session reads the change and hands back alerts (tracking the change
// breaks, checked against the code) and questions (cli/one-pass.mjs). Fix: only when there are alerts,
// the smallest fix for each, then the diff-only safety gate (cli/patch.mjs). A clean pull request stops
// after the find step. Questions are shown, never fixed. This file also adds who reads each affected
// event and builds the review a person sees.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { atComparison } from './prove.mjs';
import { SENDS, TRACKING_CALL, ANALYTICS_FILE } from './scope.mjs';
import { buildPatch, judgeFixes, judgePatchSafety, GATE_USD } from './patch.mjs';
import { parseDiff, discoverHelpers, lostSends, foldedSends, documentedCleanups, testPath, sendRe, showMany, definitionLine, keyOf, pathLosses, widenedSends, addedSendNames, usedSet, pairRenames } from './discover.mjs';
import { pathToFileURL } from 'node:url';
import { execFileSync, spawnSync } from 'node:child_process';
import { gitTools, runAgent, extractJson, gatewayKey } from './agent.mjs';
import { onePass, asChange } from './one-pass.mjs';
import { readGuide } from './guide.mjs';
import { proveFinding, proofRecord, readJestJson } from './prove.mjs';
import { DEFINITIONS_PATH, parseDefinitions, renderEntry, entryFor, definitionChanges, outcomeOf, fileLine } from './definitions.mjs';
import { draftDefinitions, eventsOf } from './define.mjs';
import { loadReaders, readerIndex, eventsIn, describeReaders, readerTool } from './readers.mjs';

export const MARKER = '<!-- tracking-check -->';
const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });

// ---------- which lines a review comment may sit on ----------
// GitHub only accepts a comment (and so a suggested change) on lines that are shown in the pull
// request's diff. Returns file -> list of [first, last] line ranges on the new side, one per hunk.
export function commentableLines(repo, base, head) {
  const out = new Map();
  let file = null;
  for (const line of git(repo, ['diff', '-U3', '--no-color', '--no-renames', base, head]).split('\n')) {
    if (line.startsWith('+++ ')) {
      file = line === '+++ /dev/null' ? null : line.slice(6);
      continue;
    }
    const m = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (m && file) {
      const start = +m[1];
      const count = m[2] === undefined ? 1 : +m[2];
      if (count > 0) {
        if (!out.has(file)) out.set(file, []);
        out.get(file).push([start, start + count - 1]);
      }
    }
  }
  return out;
}
const inOneHunk = (ranges, a, b) => (ranges || []).some(([s, e]) => a >= s && b <= e);

// ---------- verifying a proposed edit against the real file ----------
// Comments are skipped (outside strings): an apostrophe in "// don't send twice" once opened a quote
// that swallowed every bracket after it, and a correct change was held (Setup 2026c C-N3).
// "# " comments (Python, Ruby, shell, YAML) are skipped too, at the start of a line or after a space, but
// only when the # is followed by a space or ends the line: this.#count(), #[derive(Debug)], #if (x) and a
// private #method() { stay code. A JS/TS regex literal (/\(/, /don't/) is skipped whole, read only where
// a value can start (after ( , = : and the like, after =>, return or typeof, or at the very start) and
// only when it closes on the same line; anywhere else / is division, so (a + b) / c counts as before.
const REGEX_AFTER = new Set('(,=:[!&|?{;+-*%~^');
const REGEX_WORDS = /(?:^|[^\w$])(?:return|typeof|instanceof|in|of|new|delete|void|throw|case|do|else|yield|await)$/;
const regexEnd = (text, i) => {
  let j = i - 1;
  while (j >= 0 && /\s/.test(text[j])) j--;
  const before = text.slice(Math.max(0, j - 11), j + 1);
  if (!(j < 0 || REGEX_AFTER.has(text[j]) || (text[j] === '>' && text[j - 1] === '=') || REGEX_WORDS.test(before))) return -1;
  let inClass = false;
  for (let k = i + 1; k < text.length; k++) {
    const c = text[k];
    if (c === '\n') return -1;
    if (c === '\\') k++;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) return k;
  }
  return -1;
};
const hashComment = (text, i) => {
  const next = text[i + 1];
  if (next !== undefined && !/[ \t\r\n#]/.test(next)) return false;
  return i === 0 || /\s/.test(text[i - 1]);
};
export const balance = text => {
  const b = { '(': 0, '[': 0, '{': 0 };
  const close = { ')': '(', ']': '[', '}': '{' };
  let quote = null;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === '\\') i++;
      else if (c === quote) quote = null;
      continue;
    }
    if ((c === '/' && text[i + 1] === '/') || (c === '#' && hashComment(text, i))) {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      continue;
    }
    if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 1;
      continue;
    }
    if (c === '/') {
      const end = regexEnd(text, i);
      if (end > 0) i = end;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') quote = c;
    else if (c in b) b[c]++;
    else if (c in close) b[close[c]]--;
  }
  return `${b['(']},${b['[']},${b['{']}`;
};
const trimEnds = s => String(s ?? '').replace(/\r/g, '').split('\n').map(l => l.replace(/\s+$/, '')).join('\n').replace(/^\n+|\n+$/g, '');

// An edit is only offered if the lines it says it replaces are really there. If the line numbers
// are off but the text is in the file exactly once, the numbers are corrected. Otherwise it is refused.
export function verifyEdit(fileText, edit) {
  const lines = fileText.replace(/\r/g, '').split('\n');
  const want = trimEnds(edit.original);
  if (!want) return { ok: false, why: 'the edit does not say which lines it replaces' };
  const span = want.split('\n').length;
  const at = start => trimEnds(lines.slice(start - 1, start - 1 + span).join('\n'));
  let start = +edit.start_line;
  if (!(start >= 1) || at(start) !== want) {
    const hits = [];
    for (let s = 1; s + span - 1 <= lines.length; s++) if (at(s) === want) hits.push(s);
    if (hits.length !== 1) return { ok: false, why: hits.length ? 'the lines to replace appear more than once in the file' : 'the lines to replace are not in the file as quoted' };
    start = hits[0];
  }
  // Blank lines quoted before or after the lines it replaces are context (a working copy's diff quotes
  // two lines around each change, and a blank one is often first): they are not part of the span above,
  // so the replacement's matching blank lines go with them. Without this the blank line came back a second
  // time. A blank line the fix adds beyond them is kept.
  const quoted = String(edit.original ?? '').replace(/\r/g, '').split('\n');
  const blank = l => !l.trim();
  let lead = 0;
  while (lead < quoted.length && blank(quoted[lead])) lead++;
  let trail = 0;
  while (trail < quoted.length - lead && blank(quoted[quoted.length - 1 - trail])) trail++;
  let rep = String(edit.replacement ?? '').replace(/\r/g, '').split('\n');
  let from = 0;
  while (from < lead && from < rep.length && blank(rep[from])) from++;
  rep = rep.slice(from);
  let cut = 0;
  while (cut < trail && cut < rep.length && blank(rep[rep.length - 1 - cut])) cut++;
  const replacement = rep.slice(0, rep.length - cut).join('\n').replace(/\n+$/, '');
  if (trimEnds(replacement) === want) return { ok: false, why: 'the edit changes nothing' };
  const unbalanced = balance(want) !== balance(replacement);
  return { ok: true, start_line: start, end_line: start + span - 1, replacement, unbalanced };
}

// ---------- the review ----------
const rank = f => (f.readers?.running_tests ? 0 : f.readers?.pinned ? 1 : f.readers?.count ? 2 : 3);
const fence = (lang, body) => {
  const ticks = '`'.repeat(Math.max(3, ...(body.match(/`+/g) || ['']).map(s => s.length + 1)));
  return `${ticks}${lang}\n${body}\n${ticks}`;
};

// One block per A/B test the pull request adds, edits or removes: the test as the code defines it,
// then each check with its result. A check is shown as failed only when it points at a finding that
// survived the second look; a "problem" with no surviving finding is shown as not confirmed, never as a failure.
const TEST_CHECKS = [
  ['own_group', 'The group recorded is the person\'s own'],
  ['shown_matches_recorded', 'What a person is shown matches the group recorded'],
  ['exposure', 'Seeing it is recorded once, when seen, in every group'],
  ['stays_in_group', 'A person stays in their group'],
  ['goal_same_in_every_group', 'The goal is measured the same way in every group'],
  ['removed_cleanly', 'Nothing that still matters was removed with it'],
];
// Where one check of a written-down A/B test or new event stands, once the second look has ruled on
// the finding behind it. A "problem" is only ever shown as a failure while its finding stands.
function checkState(ch, f) {
  if (ch.result === 'ok') return 'ok';
  if (ch.result === 'gap') return 'gap';
  if (ch.result !== 'problem') return 'unknown';
  if (f && isLesser(f)) return 'smaller';
  if (f?.final === 'accidental') return f.how_often === 'rare' ? 'rare' : 'bug';
  if (f && f.final !== 'ask') return 'judged';
  return 'unconfirmed';
}
const NEW_CHECKS = [
  ['sent', 'it is sent'],
  ['delivered', 'the send finishes'],
  ['once', 'counted once'],
  ['every_way', 'every way of doing it is counted'],
  ['right_moment', 'fires at the moment its name says'],
  ['true_values', 'its values are what their names say'],
  ['registered', 'declared everywhere this codebase needs'],
  ['clear_name', 'the name cannot be mistaken for another'],
];
// Each piece of tracking a pull request adds, written down in one line: what a person reading the
// name will take it to count, and whether the code makes that true.
export function newTrackingLines(added, findings, bugNumber = new Map()) {
  const byKey = new Map(findings.map(f => [f.key, f]));
  const lines = [];
  for (const a of Array.isArray(added) ? added : []) {
    if (!a || !one(a.name)) continue;
    const got = NEW_CHECKS.filter(([k]) => one(a.checks?.[k]?.result));
    if (!got.length) continue;
    const bad = [];
    const open = [];
    const small = [];
    const judged = [];
    let gap = false;
    for (const [k, label] of got) {
      const f = byKey.get(one(a.checks[k].finding));
      const state = checkState(a.checks[k], f);
      if (state === 'bug' || state === 'rare') bad.push(`${label}: no${state === 'rare' ? ', in an unusual sequence' : ''}${bugNumber.has(f.key) ? ` (item ${bugNumber.get(f.key)})` : ''}`);
      else if (state === 'gap') gap = true;
      else if (state === 'smaller') small.push(label);
      else if (state === 'judged') judged.push(label);
      else if (state !== 'ok') open.push(label);
    }
    // "No problem found" is all a reading can say. It is never shown as a pass: the reader looked
    // and found nothing, which is not the same as the event being proven right.
    const clean = got.length - bad.length - open.length - small.length - judged.length - (gap ? 1 : 0);
    const names = one(a.name).split(/\s*,\s*/).filter(Boolean).map(n => `\`${n}\``).join(', ');
    lines.push(`- ${names}${one(a.counts) ? `: ${one(a.counts)}` : ''} ${bad.length ? `❌ ${bad.join('; ')}.` : `Read for ${got.length} things, no problem found in ${clean}.`}${judged.length ? ` Raised by a reader, then judged intended or not broken on a second look: ${judged.join('; ')}.` : ''}${small.length ? ` A smaller problem, listed below: ${small.join('; ')}.` : ''}${gap ? ' Some other ways of doing it are not counted; they are listed as suggestions.' : ''}${open.length ? ` ❔ Not confirmed: ${open.join('; ')}.` : ''}`);
  }
  return lines;
}
const TEST_CHANGE = { added: 'added by this pull request', edited: 'changed by this pull request', removed: 'removed by this pull request' };
const one = t => String(t || '').replace(/\s+/g, ' ').trim();
// A bug call that is not a headline: the second look called it a limitation, or it is about new
// tracking and only one of the two independent readers found it. Shown under its own heading, never
// hidden, no one-click fix. How often a bug is hit is not part of this: a wrong record on a path
// that is rarely taken is still a wrong record, and it is shown with how often it happens.
// Which surviving bug calls are headlines.
export const SENT_VALUE_CHANGED = ['relabeled', 'property_changed'];
const fromFirstRead = id => /^(F|R)\d/.test(id || '');
const fromCloserLook = id => /^(N|T|G)\d/.test(id || '');
export function tierFindings(c) {
  const names = (c.new_tracking || []).filter(Boolean).flatMap(a => String(a.name).split(/\s*,\s*/)).filter(n => n.length > 2);
  const failsTest = new Set((c.experiments || []).flatMap(t => Object.values(t?.checks || {}).filter(ch => ch?.result === 'problem' && ch.finding).map(ch => ch.finding)));
  for (const f of c.findings || []) {
    delete f.minor;
    delete f.one_reader;
    if (f.final !== 'accidental') continue;
    // who found it: the original reader ids kept through merges (reader_ids), else the merge's own inputs
    const ids = f.reader_ids?.length ? f.reader_ids : f.from_ids?.length ? f.from_ids : [f.id];
    const aboutNew = f.new_tracking || names.some(n => String(f.number || '').includes(n));
    // two independent readers: two first-read models (R1..., R2...), or a first read and a closer look
    const firstReadModels = new Set(ids.map(id => (/^R(\d+)/.exec(id) || [])[1]).filter(Boolean));
    const both = firstReadModels.size > 1 || (ids.some(fromFirstRead) && ids.some(fromCloserLook));
    const neverSent = f.check === 'sent' && f.refute === 'stands';
    // a reader's question that the second look settled as a bug from the code
    const promoted = f.promoted === true && f.refute === 'stands';
    // a value the app already sent, now sent differently: every chart filtering on the old value
    // breaks, so it is never a smaller finding, whoever found it and however small the wording change
    if (SENT_VALUE_CHANGED.includes(f.kind) && !f.new_tracking) continue;
    if (aboutNew && !both && !failsTest.has(f.id) && !neverSent && !promoted) f.one_reader = true;
    if (f.refute === 'limitation' || f.one_reader) f.minor = true;
  }
}

export const isLesser = f => f.final === 'accidental' && f.minor === true;
// A bug call the second look never reached (it ran out of budget, or never ran) is not a headline: it
// is asked, marked as not checked. Kept as a bug: a call a test proved by running, a new way into an
// action already counted (decided by plain code), and a change to a written meaning.
export function unverifiedToQuestion(findings, proofs = null) {
  for (const f of findings || []) {
    if (f.final !== 'accidental' || f.refute || f.new_way || f.contract) continue;
    if (proofs && ['regression', 'proven'].includes(proofs[f.key || f.id]?.state)) continue;
    Object.assign(f, { final: 'ask', unverified: true, question: `${f.plain || f.number} Not checked: the second look did not reach this before the spend cap, so it is asked here rather than called a bug.` });
  }
}
// The ids of the readers a finding came from (R1F1, F2, N1, T1 ...), kept through every merge, so a
// finding merged twice still shows who found it (tierFindings counts readers from these).
const readerIds = f => (Array.isArray(f?.reader_ids) && f.reader_ids.length ? f.reader_ids : [f?.id].filter(Boolean));
// What a merge model's answer becomes: each merged finding gets a new id
// (M1, M2 ...), the ids it was made from, and every reader id under them. A finding made from nothing
// given is not kept; anything the merge left out is put back as it was: merging never drops a finding.
export function mergeResult(all, merged) {
  const byId = new Map(all.map(f => [f.id, f]));
  const used = new Set();
  const out = [];
  let n = Math.max(0, ...all.map(f => +(/^M(\d+)$/.exec(f.id || '') || [])[1] || 0));
  for (const f of merged) {
    const from = (Array.isArray(f.from_ids) ? f.from_ids : []).filter(id => byId.has(id) && !used.has(id));
    if (!from.length) continue;
    from.forEach(id => used.add(id));
    out.push({ ...f, id: `M${++n}`, from_ids: from, reader_ids: [...new Set(from.flatMap(id => readerIds(byId.get(id))))] });
  }
  for (const f of all) if (!used.has(f.id)) out.push({ ...f, from_ids: [f.id], reader_ids: readerIds(f) });
  return out;
}
export function testCards(experiments, findings, bugNumber = new Map()) {
  const byKey = new Map(findings.map(f => [f.key, f]));
  const cards = [];
  for (const t of Array.isArray(experiments) ? experiments : []) {
    if (!t || !one(t.name) || !TEST_CHANGE[t.change]) continue;
    const lines = [`**A/B test \`${one(t.name)}\`** (${TEST_CHANGE[t.change]})`];
    const groups = (Array.isArray(t.groups) ? t.groups : []).map(one).filter(Boolean);
    if (groups.length) lines.push(`- Groups: ${groups.join(', ')}`);
    if (one(t.assignment)) lines.push(`- How a person gets a group: ${one(t.assignment)}`);
    if (t.change !== 'removed') {
      const x = t.exposure || {};
      lines.push(one(x.event) ? `- Counted as having seen it: \`${one(x.event)}\`${one(x.when) ? `, ${one(x.when)}` : ''}${one(x.file) ? ` (\`${one(x.file)}:${x.line || 1}\`)` : ''}` : '- Counted as having seen it: nothing in the code records this.');
      const goals = (Array.isArray(t.goal_events) ? t.goal_events : []).map(one).filter(Boolean);
      lines.push(goals.length ? `- Goal events in the code: ${goals.map(g => `\`${g}\``).join(', ')}` : '- Goal events: none named in the code. If the goal is set in the flag tool, check it there.');
    }
    const unknown = [];
    for (const [k, label] of TEST_CHECKS) {
      const ch = t.checks?.[k];
      if (!ch || !one(ch.result)) continue;
      const f = byKey.get(one(ch.finding));
      const why = one(ch.why);
      const state = checkState(ch, f);
      if (state === 'ok') lines.push(why ? `- ✅ ${label}. ${why}` : `- ${label}: no problem found.`);
      else if (state === 'rare') lines.push(`- ❔ ${label}: holds in ordinary use, but an unusual sequence breaks it.${why ? ` ${why}` : ''}${bugNumber.has(f.key) ? ` See item ${bugNumber.get(f.key)} above.` : ''}`);
      else if (state === 'smaller') lines.push(`- ❔ ${label}: a smaller problem, listed below.${why ? ` ${why}` : ''}`);
      else if (state === 'bug') lines.push(`- ❌ ${label}: no.${why ? ` ${why}` : ''}${bugNumber.has(f.key) ? ` See item ${bugNumber.get(f.key)} above.` : ''}`);
      else if (state === 'judged') lines.push(`- ❔ ${label}: raised, then judged intended or out of scope on a second look.${why ? ` ${why}` : ''}`);
      else if (state === 'unconfirmed') lines.push(`- ❔ ${label}: not confirmed.${why ? ` ${why}` : ''}`);
      else unknown.push(label.charAt(0).toLowerCase() + label.slice(1));
    }
    if (unknown.length) lines.push(`- Not checkable from the code alone: ${unknown.join('; ')}.`);
    cards.push(lines.join('\n'));
  }
  return cards;
}

// Check each proposed edit against the real file. "offered" can be a one-click suggestion (its quoted
// lines are in the file and inside the lines the pull request changes); "shown" cannot, and says why.
// An entry in "shown" without "v" did not match the file at all and must never be shown as code.
function placeEdits(fix, { repo, head, ranges }) {
  const offered = [];
  const shown = [];
  for (const e of fix?.edits || []) {
    let text;
    try {
      text = git(repo, ['show', `${head}:${e.file}`]);
    } catch {
      shown.push({ e, why: 'the file is not in this pull request\'s code' });
      continue;
    }
    const v = verifyEdit(text, e);
    if (!v.ok) {
      shown.push({ e, why: v.why });
      continue;
    }
    if (!v.unbalanced && inOneHunk(ranges.get(e.file), v.start_line, v.end_line)) {
      offered.push({ e, v });
    } else {
      shown.push({ e, v, why: v.unbalanced ? 'its brackets do not balance, so check it by hand' : 'it is outside the lines this pull request changes' });
    }
  }
  return { offered, shown };
}
// Who reads the events a finding names, from the analytics tool (when one is connected).
function withReadersOf(f, index) {
  if (!index || f.readers) return f;
  const names = eventsIn(JSON.stringify([f.number, f.plain, f.before, f.after]), index);
  const rows = names.map(n => ({ event: n, ...describeReaders(index.get(n)) }));
  f.readers = { events: rows, count: rows.reduce((a, r) => a + r.readers, 0), running_tests: rows.reduce((a, r) => a + r.running_tests, 0), pinned: rows.some(r => r.pinned) };
  return f;
}
// The order findings are shown in, most important first: what a running A/B test or a pinned chart
// reads, then what fails one of an A/B test's own checks, then what happens every time. Only the
// first MAX_SHOWN are shown in full and get a fix written; the rest are listed under them, never dropped.
export const MAX_SHOWN = 4;
// what the fix writer gets: headline bug calls, most important first, at most MAX_SHOWN; never a question
export const fixTargets = (c, index = null) => orderBugs((c.findings || []).map((f, i) => withReadersOf({ ...f, key: f.id || `F${i + 1}` }, index)).filter(f => (f.final === 'accidental' || (f.kind === 'new_uncounted' && f.judgement === 'accidental')) && !isLesser(f)), c).slice(0, MAX_SHOWN);
export function orderBugs(bugs, c) {
  const failed = new Set((c?.experiments || []).flatMap(t => Object.values(t?.checks || {}).filter(ch => ch?.result === 'problem' && ch.finding).map(ch => ch.finding)));
  const weight = f => rank(f) * 100 + (failed.has(f.key) ? 0 : 10) + (f.how_often === 'always' ? 0 : 1);
  // Within those, the order a reader who saw all the findings side by side put them in, when there is one.
  const said = new Map((c?.order || []).map((id, i) => [id, i]));
  bugs.sort((a, b) => (said.get(a.key) ?? 1e6) - (said.get(b.key) ?? 1e6));
  bugs.forEach((f, i) => (f.at = i));
  return bugs.sort((a, b) => weight(a) - weight(b) || a.at - b.at);
}
// A new action the pull request adds that nothing counts: a suggestion, never a bug.
// A removal the code itself announces is a contract change, not an accident: the event's name is
// taken out of the codebase's own list of events (a type, an enum, a registry, the docs) and is sent
// nowhere afterwards, or the change's own message says, in the same sentence, that it removes,
// renames or retires it. It is asked, never blocked, unless a
// confirmed entry in the team's definitions still says it is counted and the change left that entry
// as it was. Returns the reason, or ''.
export function contractChange({ name, diff = '', headHas = true, message = '', confirmedUnchanged = false, notes = [] }) {
  if (!name || confirmedUnchanged) return '';
  const noted = documentedNarrowing(notes);
  if (noted) return `the new code says so in a comment next to it: "${noted}"`;
  const removed = String(diff).split('\n').filter(l => l.startsWith('-') && !l.startsWith('---') && l.includes(name));
  const listLine = removed.find(l => !SENDS.test(l));
  if (listLine && !headHas) return `the change removes \`${name}\` from the code's own list of events (${one(listLine.slice(1)).slice(0, 120)}) and sends it nowhere`;
  // the message has to say it is removing, renaming or retiring this event, in the same sentence;
  // naming it alone ("keep X intact") is not enough
  const said = String(message).split(/(?<=[.!?])\s+|\n+/).find(t => t.includes(name) && /\b(remov\w*|drop\w*|delet\w*|renam\w*|deprecat\w*|retir\w*|replac\w*|stop(s|ped)? (sending|tracking|recording|counting)|no longer (sent|send|tracked|recorded|counted))\b/i.test(t));
  if (said) return `the change's own message says so: "${one(said).slice(0, 160)}"`;
  return '';
}
// The new code says in a comment, next to the code a finding cites, that it leaves something out on
// purpose ("returns undefined, so the card logs nothing"). notes: comment lines this change adds
// near the cited lines. Returns the comment, or ''.
const NARROWS = /\b(logs? nothing|log nothing|nothing is (logged|sent|recorded|counted)|(is|are) not (logged|counted|tracked|recorded|sent)|no (events?|impressions?|metrics?) (is|are )?(logged|sent|recorded)|skips? (the )?(event|logging|tracking|metric)|on purpose|intentional(ly)?|deliberate(ly)?|exclud\w* from (the )?(count|metric|event)|do(es)?n.?t (log|count|track|record)|never (logs?|counts?|tracks?|records?))\b/i;
export const documentedNarrowing = notes => {
  // consecutive comment lines read as one comment: a sentence often runs over a line break
  const blocks = [];
  let cur = [];
  for (const l of notes || []) {
    if (/^\s*(\/\/|\/?\*|#|<!--)/.test(l)) cur.push(l.replace(/^\s*(\/\/+|\/?\*+\/?|#+|<!--)\s*/, '').replace(/\s*(\*\/|-->)\s*$/, ''));
    else if (cur.length) {
      blocks.push(cur.join(' '));
      cur = [];
    }
  }
  if (cur.length) blocks.push(cur.join(' '));
  for (const b of blocks) {
    const m = NARROWS.exec(b);
    if (!m) continue;
    const sentences = b.split(/(?<=[.!?])\s+/);
    return one(sentences.find(x => NARROWS.test(x)) || b).slice(0, 200);
  }
  return '';
};

// Renamed or consolidated on purpose: the change takes event names out and puts a new one in, in the
// same file (a screen, a handler, the list of events). Existing charts and funnels on the old names
// stop at merge unless they are updated. Not a mistake, and never a block.
//   hunks: [{ file, removed: [lines], added: [lines] }] from the diff; sentAtBase / sentAtHead(name).
const TOKENS = /(['"`][^'"`\n]*['"`]|[A-Za-z_][\w]*|\S)/g;
// named for analytics (a UI "event" class in an app's own architecture is not)
const bare = t => t.replace(/^['"`]|['"`]$/g, '');
export function renamedEvents({ hunks = [], sentAtBase, sentAtHead, isTracking = () => false }) {
  const out = [];
  const seen = new Set();
  const trackingLine = (file, l) => ANALYTICS_FILE.test(file) || TRACKING_CALL.test(l) || isTracking(file, l);
  for (const h of hunks) {
    // one line changed in one name or string: a rename
    for (const r of h.removed) {
      if (!trackingLine(h.file, r)) continue;
      const rt = r.match(TOKENS) || [];
      for (const a of h.added) {
        const at = a.match(TOKENS) || [];
        if (at.length !== rt.length) continue;
        const diff = rt.map((t, i) => [t, at[i]]).filter(([x, y]) => x !== y);
        if (diff.length !== 1) continue;
        const [from, to] = diff[0].map(bare);
        if (from.length < 4 || to.length < 4 || seen.has(from)) continue;
        // an event's name, not a helper's: a string, a CONSTANT, an Event type, or anything in an analytics file
        const nameLike = t => /^['"`]/.test(t) || /^[A-Z][A-Z0-9_]+$/.test(t) || /Event$/.test(t);
        // in an analytics-named file a plain identifier counts only on a registry line (an enum case, a
        // key given a name string): a renamed selector or helper there is not an event (MetaMask K1)
        const registryLine = /^\s*(case\s+\w+|[\w$]+\s*[:=]\s*['"`])/.test(r);
        if (!(nameLike(diff[0][0]) && nameLike(diff[0][1])) && !(ANALYTICS_FILE.test(h.file) && registryLine)) continue;
        if (sentAtHead(from) || sentAtBase(to)) continue;
        seen.add(from);
        out.push({ kind: 'renamed', from: [from], to, file: h.file });
      }
    }
  }
  // several names gone from a file and one new name in it: consolidated
  const byFile = new Map();
  for (const h of hunks) {
    const f = byFile.get(h.file) || { gone: new Set(), new: new Set() };
    // names as strings, or as typed event classes (eventHorizon.track(PodcastSubscribedEvent(...)))
    const namesIn = l => [...l.matchAll(/['"`]([A-Za-z][\w:.\-]{3,60})['"`]|\b([A-Z]\w{3,60}Event)\b/g)].map(m => m[1] || m[2]);
    for (const r of h.removed) if (trackingLine(h.file, r)) for (const n of namesIn(r)) if (!seen.has(n) && !sentAtHead(n)) f.gone.add(n);
    for (const a of h.added) if (trackingLine(h.file, a)) for (const n of namesIn(a)) if (!sentAtBase(n)) f.new.add(n);
    byFile.set(h.file, f);
  }
  for (const [file, f] of byFile) if (f.gone.size >= 2 && f.new.size === 1) out.push({ kind: 'consolidated', from: [...f.gone], to: [...f.new][0], file });
  return out;
}

// A claim that presses made while the screen is busy are no longer counted (a button that ignores taps
// while it loads or saves) is asked, not headlined: it is usually a deliberate guard, which also stops
// duplicate submissions. Narrow on purpose: a stale field or an event firing during a load stays a
// headline (on the graded blind sets the wider rule hid a real bug, Rainbow 202's stale wallet counts).
const EDGE = /\b(press|tap|click)\w*[^.]{0,60}\b(while|during)\b[^.]{0,40}\b(load\w*|in progress|busy|being (created|saved|sent|submitted)|submitt?\w*|sav\w*)\b|\b(while|during)\b[^.]{0,40}\b(load\w*|in progress|busy|being (created|saved|sent|submitted))\b[^.]{0,60}\b(press|tap|click)/i;
export const narrowSequence = f => f.kind === 'fires_less' && !f.new_way && EDGE.test([f.plain, f.after, f.reach].filter(Boolean).join(' '));

// A new way to do an action that is already counted, which skips its event: the existing number now
// undercounts. That is a headline, not a suggestion, even if a second look thought the new way is
// separate. sentAtBase(name): the event is sent on the code before the change.
export const newWayIn = (f, sentAtBase) => f.kind === 'new_uncounted' && f.judgement === 'accidental' && !!f.number && sentAtBase(String(f.number).split(': ')[0]);

// set aside as not about tracking by the scope filter: never written, never offered with one click
export const isSuggestion = f => f.kind === 'new_uncounted' && f.final !== 'accidental' && f.final !== 'out_of_scope';

// A question always says what was found before what is asked: a question alone ("Does the updated SDK
// expose a reliable card-presented signal?") never said what was lost (Set C, Woo A4).
export const askText = f => {
  const plain = one(f.plain);
  const q = one(f.question);
  if (!q) return plain || one(f.number);
  if (!plain || q.includes(plain)) return q;
  return `${plain}${/[.!?]$/.test(plain) ? '' : '.'} ${q}`;
};

// Everything the check was meant to read and did not: new tracking past the number it reads in one
// pull request, new tracking whose reader failed, and any closer look or step that failed outright.
const namesOf = list => list.slice(0, 20).map(n => `\`${one(n)}\``).join(', ') + (list.length > 20 ? `, and ${list.length - 20} more` : '');
export function notReadLines(c) {
  const lines = [];
  const over = (c.new_tracking_unread || []).filter(Boolean);
  const failed = (c.new_tracking_failed || []).filter(Boolean);
  if (over.length) lines.push(`- ${over.length} new piece${over.length === 1 ? '' : 's'} of tracking beyond the ${(c.new_tracking || []).length} this check reads closely in one pull request: ${namesOf(over)}.`);
  if (failed.length) lines.push(`- ${failed.length} new piece${failed.length === 1 ? '' : 's'} of tracking whose reader failed: ${namesOf(failed)}.`);
  for (const w of c.incomplete || []) lines.push(`- ${one(w)}.`);
  if (c.error) lines.push(`- A step failed before it finished: ${one(c.error)}.`);
  return lines;
}

// What running a finding's test showed, as the lines under its title. Only a regression blocks: its
// test passes on the code before the pull request and fails on it, so the team's own earlier code set
// the expectation. "Proven" is a fact about what the code does, shown with what the expectation rests
// on, and asked. Anything else is said to be from reading only.
const restsOn = d => (!d ? '' : typeof d === 'string' ? one(d) : `${one(d.source) || 'the code'}${one(d.file) ? ` (\`${one(d.file)}${d.line ? `:${d.line}` : ''}\`)` : ''}${one(d.quote) ? `: "${one(d.quote).slice(0, 300)}"` : ''}`);
// A test runner's failure text, said plainly: what the test expected and what the code gave.
export function plainCheck(message) {
  const m = one(message).replace(/expect\([^)]*\)\.[\w.]+\([^)]*\)/g, '').replace(/\/\/ Object\.is equality/g, '').replace(/\s+/g, ' ').trim();
  const chaiLen = /expected .* to have a length of (\d+) but got \+?(\d+)/i.exec(m);
  if (chaiLen) return `The test expected ${chaiLen[1]} record${chaiLen[1] === '1' ? '' : 's'} to be sent and ${chaiLen[2] === '0' ? 'none was' : `${chaiLen[2]} were`}.`;
  const chaiEq = /expected (.+?) to (?:deeply )?(?:equal|be) (.+?)(?:\s*\/\/|$)/i.exec(m);
  if (chaiEq && /AssertionError/.test(m)) return `The test expected ${chaiEq[2].trim().slice(0, 200)} and got ${chaiEq[1].trim().slice(0, 200)}.`;
  const len = /Expected length: (\d+) Received length: (\d+)/.exec(m);
  if (len) return `The test expected ${len[1]} record${len[1] === '1' ? '' : 's'} to be sent and ${len[2] === '0' ? 'none was' : `${len[2]} were`}.`;
  const val = /Expected: (.+?) Received: (.+)$/.exec(m);
  if (val) return `The test expected ${val[1].trim()} and got ${/^undefined$/.test(val[2].trim()) ? 'nothing' : val[2].trim().slice(0, 200)}.`;
  return `The failing check: ${m.replace(/^\w*Error:\s*/, '').slice(0, 300)}.`;
}
export function proofLines(p) {
  if (!p) return ['- From reading only. No test was run for this one.'];
  const got = one(p.message) ? ` ${plainCheck(p.message)}` : '';
  if (p.state === 'unchanged') return [`- **Run: the code does this.** The test below fails on this pull request, with its control passing.${got} It fails the same way on the code before this pull request, so running does not show whether this pull request caused it: either it was already so, or the test checks something this pull request adds.`];
  if (p.state === 'regression') return [`- **Proven by running. This worked before this pull request and does not now.** The test below passes on the code before it and fails on it.${got}`];
  if (p.state === 'proven') return [`- **Run: the code does this.** The test below fails on this pull request, with its control passing.${got}`, `- Why it was expected${restsOn(p.definition) ? `: ${restsOn(p.definition).replace(/[.\s]+$/, '')}` : ' is not stated'}. Nothing that ran before this pull request settles it, so it is a question: is this what you intend?`];
  if (p.state === 'not proven') return ['- From reading only. A test written for this passed on this pull request, so running did not confirm it.'];
  if (p.state === 'no test written') return [`- From reading only. No test could be written${one(p.why) ? `: ${one(p.why).slice(0, 200)}` : ''}.`];
  return [`- From reading only. A test was written but gave no verdict (${one(p.state)}).`];
}
const testShown = p => (p && ['regression', 'proven', 'unchanged'].includes(p.state) && p.content ? `<details><summary>The test (\`${one(p.file)}\`)</summary>\n\n${fence('', p.content)}\n</details>` : '');
// The team's written meaning of the event a finding is about: from their file as this pull request
// leaves it, else from the drafts just written for it.
export function entryForFinding(f, defs) {
  if (!defs) return null;
  const names = [...String(f.number || '').split(/\s*(?:,| and |:)\s*/).map(x => x.replace(/`/g, '').trim()), ...(f.readers?.events || []).map(r => r.event)].filter(Boolean);
  const drafts = new Map((defs.drafts || []).map(e => [e.name, e]));
  for (const n of names) {
    const e = entryFor(defs.after, n) || entryFor(drafts, n);
    if (e) return e;
  }
  return null;
}
// What running showed, set against the written meaning. Blocks first, then what is asked, then the rest.
const outcomeFor = (proofs, f, defs) => outcomeOf(proofs?.[f.key], entryForFinding(f, defs));
const proofRank = (proofs, f, defs) => ({ blocks: 0, asks: 1 })[outcomeFor(proofs, f, defs).outcome] ?? 2;
const lowerFirst = t => (/^[A-Z][a-z]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t);
const meaningOf = e => `${one(e.counts).replace(/\.$/, '')}.${one(e.once_per) ? ` Counted once per: ${lowerFirst(one(e.once_per)).replace(/\.$/, '')}.` : ''}`;
export function meaningLines(p, entry, path) {
  if (!entry || !p || (p.state !== 'proven' && p.state !== 'regression')) return [];
  if (entry.status === 'confirmed') return [`- **This blocks: the code disagrees with what \`${entry.name}\` is confirmed to mean.** Confirmed meaning: ${meaningOf(entry)} To pass, fix the code, or change the entry in \`${path}\` if the meaning itself is what is changing.`];
  return [`- The draft meaning of \`${entry.name}\`, which nobody has confirmed: ${meaningOf(entry)} Fix the code, or correct the draft below. Either way the entry then becomes the confirmed meaning and this is not asked again.`];
}

// The part of the comment about the team's file of what each number means: what this pull request
// does to confirmed entries, and the drafts written for the events it touches.
export function definitionsBlock(defs) {
  if (!defs) return '';
  const lines = [];
  for (const d of definitionChanges(defs.before, defs.after)) {
    if (d.change === 'meaning changed') lines.push(`- **This pull request changes what \`${d.name}\` means.** It was: ${one(d.was) || 'not stated'}. It is now: ${one(d.now) || 'not stated'}. Every chart built on it changes meaning on the day this merges.`);
    else if (d.change === 'removed') lines.push(`- **This pull request removes the confirmed meaning of \`${d.name}\`.** After it merges, nothing checks that event.`);
  }
  const drafts = (defs.drafts || []).filter(e => !entryFor(defs.after, e.name));
  if (drafts.length) {
    const open = drafts.filter(e => one(e.unstated)).length;
    lines.push(`- ${drafts.length} event${drafts.length === 1 ? '' : 's'} this pull request touches ${drafts.length === 1 ? 'has' : 'have'} no written meaning yet. A draft for each is below, taken from this pull request's own words and the code's history${open ? `; ${open} of them ${open === 1 ? 'has a point' : 'have points'} nothing states, listed as questions` : ''}. Add them to \`${defs.path || DEFINITIONS_PATH}\`, correct anything that reads wrong, and set Status to confirmed: from then on a pull request that breaks one cannot pass.\n\n<details><summary>Draft meanings (${drafts.length})</summary>\n\n${fence('markdown', drafts.map(renderEntry).join('\n\n'))}\n</details>`);
  }
  return lines.length ? `**What these numbers mean (\`${defs.path || DEFINITIONS_PATH}\`).**\n${lines.join('\n')}` : '';
}

// Guards: numbers the team named, each with its own test that runs on every pull request whether
// or not any reader noticed anything. guards: [{ number, file, state, checks: [{ clause, result, message }] }]
export function guardBlock(guards) {
  const list = Array.isArray(guards) ? guards : [];
  if (!list.length) return { text: '', broken: 0, unrun: 0 };
  const broken = list.filter(g => g.state === 'broken');
  const unrun = list.filter(g => g.state === 'could not run');
  const lines = [];
  for (const g of broken) {
    lines.push(`**A number you guard is broken by this pull request: ${one(g.number)}**${g.refitted ? ` (the screen changed; the guard was refitted to it first: ${one(g.refitted.changed)})` : ''}`);
    if (one(g.meaning)) lines.push(`- What it counts, from \`tracking/definitions.md\`: ${one(g.meaning)}`);
    for (const c of (g.checks || []).filter(c => c.result === 'broken')) lines.push(`- No longer true: ${one(c.clause)} ${plainCheck(c.message)}`);
    const held = (g.checks || []).filter(c => c.result === 'holds').length;
    lines.push(`- ${held} other check${held === 1 ? '' : 's'} on this number still hold${held === 1 ? 's' : ''}. The guard is \`${one(g.file)}\`. If this change is meant, change the guard in the same pull request so the new meaning is reviewed.`);
  }
  for (const g of unrun) lines.push(`**A guard could not run, so this number is not protected on this pull request: ${one(g.number)}** (\`${one(g.file)}\`). ${one((g.checks || []).find(c => c.message)?.message || g.error || '').slice(0, 300)}${g.refit_refused ? ` A refit to the new screen was tried and not used: ${one(g.refit_refused)}.` : ''}`);
  for (const g of list.filter(g => g.refitted && g.state === 'holds')) lines.push(`**The screen changed and the guard was refitted to it: ${one(g.number)}.** ${one(g.refitted.changed)} Every check still holds, with the same expectations. Add the updated \`${one(g.file)}\` to this pull request:\n\n<details><summary>The updated test</summary>\n\n${fence('', g.refit_content || '')}\n</details>`);
  for (const g of list.filter(g => g.state === 'holds' && (g.way_in_changed || []).length)) lines.push(`**A guard still holds, but only by a different way in: ${one(g.number)}.** ${g.way_in_changed.map(w => `It used "${one(w.was)}"; that is gone, and it now uses "${one(w.now)}".`).join(' ')} If people can no longer reach this the old way, the number may drop even though the guard passes.`);
  const holds = list.length - broken.length - unrun.length;
  if (holds) lines.push(`${holds} guarded number${holds === 1 ? '' : 's'} checked and still right: ${list.filter(g => g.state === 'holds').map(g => one(g.number)).join('; ')}.`);
  return { text: lines.join('\n'), broken: broken.length, unrun: unrun.length };
}

// safety: each fix's verdict from judgeFixes (patch.mjs), worked out before the review is written.
// fixSkipped: the run stopped after the find step (--no-fix), so a bug without a fix says how to ask for one
export function buildReview({ changes, repo, base, head, index, fixes = {}, proofs = null, definitions = null, guards = null, discover = true, safety = {}, fixSkipped = false }) {
  const c = changes[0] || {};
  // The tiering always runs here, whether or not the reading got as far as ordering (Set C: it never
  // did, so no bug call was ever demoted). It also applies today's rule to runs saved before it.
  tierFindings(c);
  const all = (c.findings || []).map((f, i) => ({ ...f, key: f.id || `F${i + 1}` }));
  const sentAt = rev => name => {
    try {
      git(repo, ['grep', '-q', '-w', '-F', name, rev, '--', '.', ':!*test*', ':!*spec*', ':!*__tests__*']);
      return true;
    } catch {
      return false;
    }
  };
  for (const f of all) if (newWayIn(f, sentAt(base))) Object.assign(f, { new_way: true, second_look: f.final !== 'accidental' ? f.refute_why : '', final: 'accidental' });
  unverifiedToQuestion(all, proofs);
  // a narrow-sequence claim is asked, unless running it proved the number broken
  for (const f of all) if (f.final === 'accidental' && narrowSequence(f) && !(proofs && ['regression', 'proven'].includes(proofs[f.key || f.id]?.state))) Object.assign(f, { final: 'ask', question: `${f.plain || f.number} The screen now ignores presses while it is busy, which usually is a deliberate guard: is that acceptable?` });
  let diffText = '';
  let message = '';
  try {
    diffText = git(repo, ['diff', '-U0', base, head, '--', '.', ':!*test*', ':!*spec*', ':!*__tests__*']);
    message = git(repo, ['log', '--format=%s%n%b', `${base}..${head}`]);
  } catch {}
  // the lines this change adds, by file and line number on the new side
  const addedAt = new Map();
  let created = new Set();
  {
    let file = null;
    let at = 0;
    for (const l of diffText.split('\n')) {
      if (l.startsWith('+++ ')) file = l.slice(6);
      else if (l.startsWith('--- /dev/null')) created.add('pending');
      else if (l.startsWith('@@ ')) at = +(/\+(\d+)/.exec(l)?.[1] || 0);
      else if (file && l.startsWith('+') && !l.startsWith('+++')) {
        if (!addedAt.has(file)) addedAt.set(file, new Map());
        addedAt.get(file).set(at++, l.slice(1));
      }
      if (l.startsWith('+++ ') && created.has('pending')) {
        created.delete('pending');
        created.add(file);
      }
    }
  }
  const notesNear = f => (f.proof || []).filter(p => p.side === 'after' && addedAt.has(p.file)).flatMap(p => [...addedAt.get(p.file)].filter(([n]) => n <= p.line && n >= p.line - 30).map(([, t]) => t));
  // the diff as hunks of removed and added lines, for the rename check
  const hunks = [];
  {
    let file = null;
    let cur = null;
    for (const l of diffText.split('\n')) {
      if (l.startsWith('+++ ')) file = l.slice(6);
      else if (l.startsWith('@@ ')) hunks.push((cur = { file, removed: [], added: [] }));
      else if (cur && l.startsWith('-') && !l.startsWith('---')) cur.removed.push(l.slice(1));
      else if (cur && l.startsWith('+') && !l.startsWith('+++')) cur.added.push(l.slice(1));
    }
  }
  // Read with no model: the repository's own sending helpers, every event this change stops sending
  // anywhere, renames and folds through helpers and lookup tables, and removals the code's comments ask for.
  const readAt = rev => f => showMany(repo, [{ rev, file: f }])[0];
  const dhunks = discover ? parseDiff(diffText) : [];
  const helpers = discoverHelpers({ repo, revs: [base, head], files: [...new Set(dhunks.flatMap(h => [h.oldFile, h.newFile]).filter(Boolean))].filter(f => !testPath(f)) });
  const lost = lostSends({ repo, base, head, hunks: dhunks, helpers, readBase: readAt(base) });
  const cleanups = documentedCleanups({ hunks: dhunks, readBase: readAt(base) });
  const helperLine = sendRe(helpers);
  const renamed = renamedEvents({ hunks: hunks.filter(h => !testPath(h.file || '')), sentAtBase: sentAt(base), sentAtHead: sentAt(head), isTracking: (file, l) => helperLine.test(l) });
  for (const f of foldedSends({ hunks: dhunks, lost, helpers, readHead: readAt(head), readBase: readAt(base) })) {
    const from = f.from.filter(n => !renamed.some(r => r.from.includes(n)));
    if (from.length) renamed.push({ ...f, from });
  }
  const sameName = (a, b) => String(a).split('.').pop() === String(b).split('.').pop();
  // renames across files: a name sent nowhere after the change, and a brand-new name, in different files
  // (pairRenames says when that is safe to call a rename; anything less stays a lost event)
  if (discover) {
    const lostLeft = lost.map(l => l.name).filter(n => !renamed.some(r => r.from.some(x => sameName(x, n))));
    const sentNew = new Map();
    for (const h of dhunks) if (h.newFile && !testPath(h.newFile)) for (const n of addedSendNames({ hunk: h, helpers, readHead: readAt(head) })) if (!sentNew.has(n)) sentNew.set(n, h.newFile);
    const usedBefore = usedSet(repo, base, [...sentNew.keys()]);
    const fresh = [...sentNew.keys()].filter(n => !usedBefore.has(n) && !renamed.some(r => sameName(r.to, n)));
    if (lostLeft.length && fresh.length) for (const p of pairRenames(lostLeft, fresh, message)) renamed.push({ kind: 'renamed', from: [p.from], to: p.to, file: sentNew.get(p.to), why: p.why });
  }
  // several names that all land on one name (four renames into SOCIAL_LOGIN_STATUS_UPDATED) are one
  // consolidation, said once
  {
    const bare = n => String(n).split('.').pop();
    const byTarget = new Map();
    for (const r of renamed) byTarget.set(bare(r.to), [...(byTarget.get(bare(r.to)) || []), r]);
    for (const [, list] of byTarget) {
      const from = [...new Set(list.flatMap(r => r.from.map(bare)))];
      if (from.length < 2) continue;
      for (const r of list) renamed.splice(renamed.indexOf(r), 1);
      renamed.push({ kind: 'consolidated', from, to: bare(list[0].to), file: list[0].file });
    }
  }
  // one rename seen three ways (the helper's method, the name passed to it, the full name sent) is one rename:
  // keep the fullest name
  {
    const core = n => String(n).toLowerCase().replace(/[^a-z0-9]/g, '');
    const same = (a, b) => a.kind === b.kind && a.from.length === 1 && b.from.length === 1 && (core(a.from[0]).includes(core(b.from[0])) || core(b.from[0]).includes(core(a.from[0])));
    const fullness = r => (/[_.:\- ]/.test(r.from[0]) ? 100 : 0) + r.from[0].length;
    for (let i = renamed.length - 1; i >= 0; i--) if (renamed.some((r, j) => j !== i && same(r, renamed[i]) && (fullness(r) > fullness(renamed[i]) || (fullness(r) === fullness(renamed[i]) && j < i)))) renamed.splice(i, 1);
  }
  const mentions = (f, name) => {
    const text = [f.number, f.plain, f.before, f.after, f.question].filter(Boolean).join(' ');
    return text.includes(name) || (name.includes('.') && /^[A-Z]/.test(name) && text.includes(name.split('.').pop()));
  };
  const cleanupFor = f => cleanups.find(cl => cl.names.some(n => [f.number, f.plain, f.before, f.after, f.refute_why].filter(Boolean).join(' ').includes(n)));
  const contractOf = f => {
    if (f.lost_contract) return f.lost_contract;
    if (f.final !== 'accidental') return '';
    // the code's own comment asks for this removal ("Remove each entry as its experiment is cleaned up")
    const cl = cleanupFor(f);
    if (cl && f.refute !== 'proven') return `the code's own comment asks for this removal: "${cl.comment}"`;
    if (!['dropped', 'relabeled', 'gone_with_action', 'fires_less', 'property_changed'].includes(f.kind)) return '';
    // in tracking the change itself adds, only the change's own comment can say a gap is on purpose
    if (f.new_tracking) {
      const noted = documentedNarrowing(notesNear(f));
      return noted ? `the new code says so in a comment next to it: "${noted}"` : '';
    }
    const name = String(f.number || '').split(': ')[0];
    const e = definitions?.after ? entryFor(definitions.after, name) : null;
    const was = definitions?.before ? entryFor(definitions.before, name) : null;
    const re = renamed.find(r => r.from.some(n => String(f.number || '').includes(n)));
    if (re) return re.kind === 'renamed' ? `it is renamed to \`${re.to}\` in the same change` : `it is folded into \`${re.to}\` in the same change`;
    return contractChange({ name, diff: diffText, headHas: sentAt(head)(name), message, confirmedUnchanged: e?.status === 'confirmed' && JSON.stringify(e) === JSON.stringify(was), notes: notesNear(f) });
  };
  // an event that goes only because the screen or control that sent it is removed is asked, not
  // headlined; one whose action is still there without its event stays a headline
  for (const f of all) if (f.final === 'accidental' && f.kind === 'gone_with_action' && !f.new_way) Object.assign(f, { final: 'ask', question: `${f.plain || f.number} It goes with the screen or control this change removes. Was dropping it intended?` });
  // every event this change stops sending that no finding above mentions: asked, or shown as on purpose
  const unmentioned = lost.filter(l => !renamed.some(r => r.from.some(n => sameName(n, l.name))) && !all.some(f => mentions(f, l.name)));
  const lostItems = [];
  for (const l of unmentioned) {
    const cl = cleanups.find(x => x.file === l.file && x.names.some(n => l.name.includes(n)));
    // on purpose when the code's comment asks for it, the message says so, or the name's own definition goes too
    const listLine = dhunks.flatMap(h => h.removed.map(r => r.text)).find(x => definitionLine(x, keyOf(l.name)) && x.includes(keyOf(l.name)) && !/^\s*(\/\/|\*|#)/.test(x));
    const why = cl ? `the code's own comment asks for this removal: "${cl.comment}"` : listLine ? `the change also removes its definition (${one(listLine).slice(0, 120)})` : contractChange({ name: l.name, message });
    if (why) all.push({ key: `L${lostItems.length + 1}`, id: `L${lostItems.length + 1}`, final: 'accidental', kind: 'dropped', number: l.name, plain: `\`${l.name}\` is no longer sent anywhere.`, lost_contract: why, proof: [{ side: 'before', file: l.file, line: l.line }] });
    else lostItems.push(l);
  }
  // a send lost from one device, platform or variant path while its name is still sent from another
  const pathLost = discover ? pathLosses({ repo, base, head, hunks: dhunks, helpers, readBase: readAt(base), readHead: readAt(head), lost }).filter(p => !all.some(f => mentions(f, p.name))) : [];
  if (pathLost.length) all.push({ key: 'P0', id: 'P0', final: 'ask', kind: 'fires_less', number: pathLost.map(p => p.name).join(', '), question: `Still sent elsewhere, but no longer from the path this change deletes: ${pathLost.slice(0, 12).map(p => `\`${p.name}\` (was sent from \`${p.fn}\`, \`${p.file}:${p.line}\`)`).join(', ')}${pathLost.length > 12 ? `, and ${pathLost.length - 12} more` : ''}. Does the person on that path still reach a remaining sender? If not, that path stops being counted.` });
  if (lostItems.length) all.push({ key: 'L0', id: 'L0', final: 'ask', kind: 'dropped', number: lostItems.map(l => l.name).join(', '), question: `Sent nowhere after this change, and not covered above: ${lostItems.slice(0, 8).map(l => `\`${l.name}\` (was sent at \`${l.file}:${l.line}\`)`).join(', ')}${lostItems.length > 8 ? `, and ${lostItems.length - 8} more` : ''}. Was stopping ${lostItems.length === 1 ? 'it' : 'them'} intended?` });
  for (const f of all) f.contract = contractOf(f);
  // read like every other send (calls over several lines, enum constants, helpers), not one quoted name per line
  const widened = widenedSends({ repo, base, hunks: dhunks, helpers, readBase: readAt(base), readHead: readAt(head) });
  const contracts = all.filter(f => f.contract);
  const bugs = all.filter(f => f.final === 'accidental' && !isLesser(f) && !f.contract);
  const rare = all.filter(isLesser);
  const asks = all.filter(f => f.final === 'ask' && !isSuggestion(f));
  const ideas = all.filter(isSuggestion);
  const ranges = commentableLines(repo, base, head);

  for (const f of [...bugs, ...asks]) withReadersOf(f, index);
  orderBugs(bugs, c);
  // With tests run: what is proven broken first, then what a test shows the code does, then the rest.
  if (proofs) bugs.sort((a, b) => proofRank(proofs, a, definitions) - proofRank(proofs, b, definitions));
  const regressions = proofs ? bugs.filter(f => proofRank(proofs, f, definitions) === 0).length : 0;
  const againstConfirmed = proofs ? bugs.filter(f => proofRank(proofs, f, definitions) === 0 && entryForFinding(f, definitions)?.status === 'confirmed').length : 0;
  const provenOnly = proofs ? bugs.filter(f => proofRank(proofs, f, definitions) === 1).length : 0;

  // every fix in one patch that applies onto this pull request, with what was checked. Built before the
  // comments: a fix the safety check holds back is never offered as a one-click suggestion either.
  const readHead = f => {
    try {
      return git(repo, ['show', `${head}:${f}`]);
    } catch {
      return null;
    }
  };
  const patched = buildPatch({ fixes: bugs.filter(f => (fixes[f.key]?.edits || []).length).map(f => ({ key: f.key, plain: f.plain || f.number, edits: fixes[f.key].edits })), readFile: readHead, repo, head, verdicts: safety });
  const inPatch = new Set(patched.included.map(x => x.key));
  const comments = [];
  const blocks = [];
  // A bug whose fix was tried but cannot go in the patch, because fixing it means changing the app's own
  // code (logic, wiring, control flow) or its edit did not fit: what broke, where, and how to fix it by hand.
  const noStop = t => one(t).replace(/[.\s]+$/, '');
  const manualOf = f => {
    const fix = fixes[f.key];
    if (fixSkipped || !fix || inPatch.has(f.key)) return null;
    const held = patched.withheld.find(w => w.key === f.key);
    const edits = (fix.edits || []).filter(e => e?.file);
    const proof = (f.proof || []).filter(p => p?.file);
    const after = proof.filter(p => p.side !== 'before');
    const how = noStop(fix.why) || noStop(f.fix?.what) || (f.before ? `Make it record what it recorded before: ${noStop(f.before)}` : 'Change the lines below so the tracking records what its name says');
    return {
      key: f.key,
      plain: one(f.plain || f.number),
      why: held ? noStop(held.why) : edits.length ? "its edit does not match this pull request's code" : 'no edit that changes only tracking lines could fix it',
      how: `${how}.`,
      locations: [...new Set([...edits.map(e => fileLine(e.file, e.start_line)), ...(after.length ? after : proof).map(p => fileLine(p.file, p.line))])],
    };
  };
  const manual = bugs.map(manualOf).filter(Boolean);
  const manualLine = m => `- **Needs manual fix.** Not applied automatically, because ${m.why}.\n  - How to fix it by hand: ${m.how}\n  - Where: ${m.locations.length ? m.locations.map(x => `\`${x}\``).join(', ') : 'see the finding above'}`;
  const more = [];
  bugs.forEach((f, i) => {
    if (i >= MAX_SHOWN) {
      more.push(`${i + 1}. ${f.plain || f.number}${(f.proof || []).length ? ` In the code: ${f.proof.slice(0, 3).map(p => `\`${p.file}:${p.line}\``).join(', ')}.` : ''}`);
      return;
    }
    const fix = fixes[f.key];
    const lines = [`**${i + 1}. ${f.plain || f.number}**`];
    if (proofs) {
      const entry = entryForFinding(f, definitions);
      const p = proofs[f.key];
      // against a confirmed meaning, a proven difference is not a question
      const shown = entry?.status === 'confirmed' && p?.state === 'proven' ? [proofLines(p)[0]] : proofLines(p);
      lines.push(...shown, ...meaningLines(p, entry, definitions?.path || DEFINITIONS_PATH));
    }
    const shownTest = proofs ? testShown(proofs[f.key]) : '';
    if (f.readers?.events.length) for (const r of f.readers.events) lines.push(`- Who reads \`${r.event}\`: ${r.sentence}`);
    else if (index) lines.push('- Who reads it: no event named in this finding is known to the analytics tool under that exact name.');
    if (f.new_tracking) lines.push(...(f.after ? [`- What is recorded: ${f.after}`] : []));
    else if (f.before || f.after) lines.push(`- Before: ${f.before || 'not stated'}`, `- After: ${f.after || 'not stated'}`);
    if (f.new_way) lines.push(`- An action that is already counted by \`${one(f.number)}\` gained a new way in that does not send it, so that number now undercounts.`);
    if (f.new_way && f.second_look) lines.push(`- A second reading thought the new way may be separate on purpose: ${f.second_look} If so, say what the number counts in its definition.`);
    else if (f.refute_why) lines.push(`- ${f.new_tracking ? 'Why this is a problem' : 'Why this is not intended'}: ${f.refute_why}`);
    if (f.how_often === 'rare') lines.push('- How often: only in an unusual sequence. The record is wrong each time that sequence happens.');
    const { offered, shown } = placeEdits(fix, { repo, head, ranges });
    // A one-click suggestion has to be safe to accept on its own. A fix made of several edits is not:
    // accepting some and not others leaves the code half-changed. And a fix that removes a count is a
    // decision for a person, not a default. Both are shown as one unit instead.
    const parts = offered.length + shown.filter(x => x.v).length;
    const files = new Set([...offered, ...shown.filter(x => x.v)].map(x => x.e.file));
    const together = parts > 2 || files.size > 1;
    const removes = fix?.effect === 'removes a count';
    if (offered.length && !inPatch.has(f.key)) {
      const held = patched.withheld.find(w => w.key === f.key);
      shown.unshift(...offered.splice(0).map(o => ({ ...o, why: `it did not pass the safety check (${one(held?.why || 'not checked')})` })));
    }
    if (offered.length && (together || removes)) {
      const why = removes ? 'it removes a count, which is a decision to make, not a default to accept' : `it is ${parts} edits in ${files.size} file${files.size === 1 ? '' : 's'} that only work together`;
      shown.unshift(...offered.splice(0).map(o => ({ ...o, why })));
    }
    for (const { e, v } of offered) {
      comments.push({
        path: e.file,
        ...(v.end_line > v.start_line ? { start_line: v.start_line, start_side: 'RIGHT' } : {}),
        line: v.end_line,
        side: 'RIGHT',
        body: `**Tracking:** ${f.plain || f.number}${f.readers?.events[0] ? ` ${f.readers.events[0].sentence}` : ''}\n\n${fence('suggestion', v.replacement)}${fix.test ? `\n\nA test that would keep this fixed: ${fix.test}` : ''}\n\n${MARKER}`,
      });
    }
    if (offered.length) lines.push(`- Fix: suggested on ${offered.map(o => `\`${o.e.file}:${o.v.start_line}\``).join(', ')}. Accept it there with one click.`);
    const whole = shown.filter(x => x.v);
    const byHand = manual.find(m => m.key === f.key);
    if (byHand) lines.push(manualLine(byHand));
    const editList = `${whole.map(s => `\`${s.e.file}\` lines ${s.v.start_line}-${s.v.end_line} become:\n\n${fence('', s.v.replacement)}`).join('\n\n')}\n</details>\n`;
    if (whole.length && byHand) lines.push(`- A suggested edit, not applied because it was not shown to be safe. Check it by hand before using it:\n\n<details><summary>${whole.length} edit${whole.length === 1 ? '' : 's'}, unchecked</summary>\n\n${editList}`);
    else if (whole.length) lines.push(`- Fix (not one-click, because ${whole[0].why}):\n\n<details><summary>${whole.length} edit${whole.length === 1 ? '' : 's'} to apply together</summary>\n\n${editList}`);
    f.offered = offered.map(o => ({ path: o.e.file, replacement: o.v.replacement }));
    const refused = shown.filter(x => !x.v);
    if (!byHand && !offered.length && !shown.some(x => x.v)) lines.push(`- Fix: ${f.fix?.what || fix?.why || (fixSkipped ? 'Reply `/fix` on this pull request to generate a safe fix.' : 'no fix is proposed')}${refused.length ? ` (a suggested edit was withheld: ${refused[0].why})` : ''}`);
    const proof = (f.proof || []).slice(0, 6).map(p => `\`${p.file}:${p.line}\` (${p.side})`).join(', ');
    if (proof) lines.push(`- In the code: ${proof}`);
    if (shownTest) lines.push(shownTest);
    blocks.push(lines.join('\n'));
  });

  // Tracking written for new, uncounted actions. Shown only when every edit matches the real file.
  const written = [];
  for (const f of ideas) {
    const w = fixes[f.key];
    if (!w?.written || !(w.edits || []).length) continue;
    const { offered, shown } = placeEdits(w, { repo, head, ranges });
    if (shown.some(x => !x.v) || shown.some(x => x.v?.unbalanced)) continue;
    // written tracking goes through the same safety check as a fix before it is offered with one click
    const safe = buildPatch({ fixes: [{ key: f.key, plain: f.plain || f.number, edits: w.edits }], readFile: readHead, verdicts: safety }).included.length === 1;
    const oneClick = safe && shown.length === 0 && offered.length <= 2;
    const from = w.modeled_on?.file ? ` Modeled on \`${w.modeled_on.file}:${w.modeled_on.line || 1}\`.` : '';
    const head0 = `- ${f.plain || f.number}${w.event ? ` Event: \`${w.event}\`.` : ''}${from}`;
    if (oneClick) {
      for (const { e, v } of offered) {
        comments.push({
          path: e.file,
          ...(v.end_line > v.start_line ? { start_line: v.start_line, start_side: 'RIGHT' } : {}),
          line: v.end_line,
          side: 'RIGHT',
          body: `**Tracking suggestion:** ${f.plain || f.number}${w.event ? ` This adds \`${w.event}\`, written the way this codebase already does it.` : ''}${from}${offered.length > 1 ? ' It has two parts: use "Add suggestion to batch" on both and commit them together.' : ''}\n\n${fence('suggestion', v.replacement)}\n\n${MARKER}`,
        });
      }
      written.push(`${head0} Suggested on ${offered.map(o => `\`${o.e.file}:${o.v.start_line}\``).join(' and ')}: accept it there.`);
      f.offered = offered.map(o => ({ path: o.e.file, replacement: o.v.replacement }));
    } else {
      const all = [...offered, ...shown];
      written.push(`${head0}\n\n  <details><summary>The code (${all.length} edit${all.length === 1 ? '' : 's'}; not one-click because part of it is outside the lines this pull request changes)</summary>\n\n${all.map(s => `\`${s.e.file}\` lines ${s.v.start_line}-${s.v.end_line} become:\n\n${fence('', s.v.replacement)}`).join('\n\n')}\n  </details>`);
    }
    f.written = true;
  }
  const unwritten = ideas.filter(f => !f.written);
  const bugNumber = new Map(bugs.map((f, i) => [f.key, i + 1]));
  const cards = testCards(c.experiments, all, bugNumber);
  const added = newTrackingLines(c.new_tracking, all, bugNumber);
  const allNew = bugs.length > 0 && bugs.every(f => f.new_tracking);
  const notRead = notReadLines(c);
  const others = bugs.length - regressions - provenOnly;
  const proofHead = !proofs || !bugs.length ? '' : regressions
    ? `### Tracking check: ${regressions} number${regressions === 1 ? '' : 's'} that worked before this pull request ${regressions === 1 ? 'is' : 'are'} proven broken${bugs.length > regressions ? `, and ${bugs.length - regressions} more to look at` : ''}`
    : provenOnly
      ? `### Tracking check: ${provenOnly} thing${provenOnly === 1 ? '' : 's'} the tracking does, shown by a test, need${provenOnly === 1 ? 's' : ''} your answer${others ? `, and ${others} more from reading only` : ''}`
      : `### Tracking check: nothing proven by running. ${others} call${others === 1 ? '' : 's'} from reading only`;
  const defHead = againstConfirmed ? `### Tracking check: ${regressions} number${regressions === 1 ? '' : 's'} proven broken by this pull request${bugs.length > regressions ? `, and ${bugs.length - regressions} more to look at` : ''}` : '';
  const defBlock = definitionsBlock(definitions);
  // tracking changes the reading judged deliberate (a documented retirement): said plainly, with no alert
  const onPurpose = !renamed.length && !widened.length && !contracts.length ? all.filter(f => f.final === 'intended') : [];
  const quietHead = onPurpose.length ? `### Tracking check: nothing broken. ${onPurpose.length} tracking change${onPurpose.length === 1 ? '' : 's'} in this pull request ${onPurpose.length === 1 ? 'looks' : 'look'} intended` : '### Tracking check: no tracking changes found';
  const head1 = !bugs.length && notRead.length ? (asks.length || rare.length ? '### Tracking check: not finished. Nothing confirmed broken; what could not be checked is asked below' : '### Tracking check: not finished. Nothing was found in the part that was read') : defHead ? defHead : proofHead ? proofHead : allNew ? `### Tracking check: ${bugs.length} problem${bugs.length === 1 ? '' : 's'} in the tracking this pull request adds` : bugs.length ? `### Tracking check: ${bugs.length} ${bugs.length === 1 ? 'number changes' : 'numbers change'} in this pull request, and it does not look intended` : asks.length ? '### Tracking check: nothing found broken, with questions' : cards.length ? `### Tracking check: ${cards.length} A/B test${cards.length === 1 ? '' : 's'} in this pull request, nothing found broken` : added.length ? `### Tracking check: this pull request adds ${added.length} piece${added.length === 1 ? '' : 's'} of tracking, nothing found wrong` : written.length ? `### Tracking check: nothing broken. ${written.length} new thing${written.length === 1 ? '' : 's'} in this pull request ${written.length === 1 ? 'is' : 'are'} not counted, and the tracking is written` : quietHead;
  const guarded = guardBlock(guards);
  const guardHead = guarded.broken ? `### Tracking check: ${guarded.broken} number${guarded.broken === 1 ? '' : 's'} you guard ${guarded.broken === 1 ? 'is' : 'are'} broken by this pull request` : guarded.unrun ? '### Tracking check: not finished. A guard could not run' : '';
  const parts = [MARKER, guardHead || head1];
  if (guarded.text) parts.push(guarded.text);
  if (blocks.length) parts.push(blocks.join('\n\n'));
  if (more.length) parts.push(`<details><summary>${more.length} more finding${more.length === 1 ? '' : 's'}, in less detail</summary>\n\n${more.join('\n')}\n</details>`);
  if (cards.length) parts.push(cards.join('\n\n'));
  if (added.length) {
    const list = `What each new name will be read as, and whether the code makes that true.\n${added.join('\n')}`;
    parts.push(added.length > 6 ? `<details><summary><b>Tracking this pull request adds (${added.length})</b></summary>\n\n${list}\n</details>` : `**Tracking this pull request adds (${added.length}).** ${list}`);
  }
  if (patched.included.length) parts.push(`**One patch with ${patched.included.length === 1 ? 'the fix' : `all ${patched.included.length} fixes`} (${[...new Set(patched.included.flatMap(i => i.files))].length} file${[...new Set(patched.included.flatMap(i => i.files))].length === 1 ? '' : 's'})**: \`tracking-fix.patch\`, apply with \`git apply tracking-fix.patch\`. Checked: it matches this pull request's code exactly, its brackets balance, it changes only tracking lines (no other line of the app), it adds no migration, schema, route or model${patched.applies === true ? ', and it applies cleanly' : patched.applies ? `; it does NOT apply cleanly: ${one(patched.applies)}` : ''}. Not checked: building or running the app.\n${patched.included.map(i => `- ${i.plain} (${i.files.map(x => `\`${x}\``).join(', ')})`).join('\n')}`);
  // every fix that could not be applied for the developer, in one list, after the patch (or with none)
  if (manual.length) parts.push(`**Needs manual fix (${manual.length}).** ${patched.included.length ? 'Not in the patch' : 'No safe patch could be made'}: ${manual.length === 1 ? 'this fix touches' : 'these fixes touch'} more than tracking lines, or could not be fitted to the code, so ${manual.length === 1 ? 'it is' : 'they are'} left to you.\n${manual.map(m => `- ${m.plain}${m.locations.length ? ` (${m.locations.slice(0, 3).map(x => `\`${x}\``).join(', ')})` : ''}. Not applied, because ${m.why}. How to fix it by hand: ${m.how}`).join('\n')}`);
  if (renamed.length) parts.push(`**Renamed or consolidated on purpose (${renamed.length}).** Not a mistake. Charts, funnels and alerts on the old names stop getting data when this merges, unless they are moved to the new name. Update \`${definitions?.path || DEFINITIONS_PATH}\` too.\n${renamed.map(r => `- ${r.kind === 'handed_off' ? `${r.from.map(x => `\`${one(x)}\``).join(', ')} ${r.from.length === 1 ? 'is' : 'are'} now sent through \`${one(r.to)}()\`, which names the event outside this repository's code: check the name it sends` : r.kind === 'renamed' ? `\`${one(r.from[0])}\` is now \`${one(r.to)}\`` : r.from.length === 1 ? `\`${one(r.from[0])}\` is folded into \`${one(r.to)}\`` : `${r.from.map(x => `\`${one(x)}\``).join(', ')} are now one event, \`${one(r.to)}\``} (\`${r.file}\`).`).join('\n')}`);
  if (widened.length) parts.push(`**The same name, now also counted from a new place (${widened.length}).** Every chart of these names will include the new place, and nothing in what is sent tells the places apart. Is that intended, or should the new place send its own name or a field saying where it was?\n${widened.map(w => `- \`${one(w.name)}\`, now also sent from \`${w.file}\`${w.created ? ' (a new file)' : ''}.`).join('\n')}`);
  if (contracts.length) parts.push(`**Changed on purpose in the code (${contracts.length}).** Not counted as a mistake. Check the charts that use these, and update \`${definitions?.path || DEFINITIONS_PATH}\` to confirm.\n${contracts.map(f => `- ${f.plain || f.number} Why it reads as on purpose: ${f.contract}.`).join('\n')}`);
  if (defBlock) parts.push(defBlock);
  if (head1 === quietHead && onPurpose.length) parts.push(`**Changed on purpose (${onPurpose.length}).** These tracking changes were read and look deliberate, so none is raised as a problem. Charts and alerts that use them will change when this merges.\n${onPurpose.map(f => `- ${f.plain || f.number}`).join('\n')}`);
  if (asks.length) parts.push(`**Questions the code cannot settle**\n${asks.map(f => `- ${askText(f)}${f.readers?.events[0] ? ` (\`${f.readers.events[0].event}\`: ${f.readers.events[0].sentence})` : ''}`).join('\n')}`);
  if (rare.length) parts.push(`**Smaller, or seen by only one of two readers (${rare.length}).** None is counted above and none gets a one-click fix.\n${rare.map(f => `- ${f.plain || f.number}${f.after ? ` ${f.after}` : ''}${(f.proof || []).length ? ` In the code: ${f.proof.slice(0, 3).map(p => `\`${p.file}:${p.line}\``).join(', ')}.` : ''}`).join('\n')}`);
  if (written.length) parts.push(`**New in this pull request and not counted yet. The tracking is written for you (${written.length})**\n${written.join('\n')}`);
  if (unwritten.length) parts.push(`<details><summary>${written.length ? 'Other new' : 'New'} things in this pull request that are not counted (${unwritten.length}). Suggestions only.</summary>\n\n${unwritten.map(f => `- ${f.plain || f.number}`).join('\n')}\n</details>`);
  if (notRead.length) parts.push(`**Not read.** This check is incomplete.\n${notRead.join('\n')}`);
  const state = c.stage === 'skipped' ? `Not read by a model: ${c.reason}.` : c.stage === 'cleared' ? `A first read found nothing that could alter tracking: ${c.reason}.` : c.stopped ? `The check stopped early (${c.stopped}), so this may be incomplete.` : '';
  if (state) parts.push(state);
  parts.push(`<sub>Read from the code${index ? ' and a read-only pull of your analytics tool' : '; no analytics tool was connected, so readers are not shown'}. It has not watched the app send anything. Each item cites file and line.</sub>`);
  const record = [...bugs, ...ideas.filter(f => f.written && f.offered)].map(f => ({ key: f.key, plain: f.plain || f.number, events: [...new Set([...(f.readers?.events || []).map(r => r.event), one(f.number)].filter(Boolean))], places: [...new Set((f.proof || []).filter(p => p?.file && p.line).map(p => fileLine(p.file, p.line)))], fixes: f.offered || [], ...(f.written ? { suggestion: true } : {}) }));
  // the fixes left to the developer, for a reader of review.json: what broke, why it was not applied,
  // how to fix it by hand and where (the comment says the same in words)
  return { body: parts.join('\n\n'), comments, findings: record, patch: patched.patch, withheld: manual, counts: { bugs: bugs.length, contract_changes: contracts.length, renamed: renamed.length, widened: widened.length, patched: patched.included.length, patch_withheld: patched.withheld.length, new_ways_in: bugs.filter(f => f.new_way).length, questions: asks.length, suggestions: ideas.length, one_click_fixes: comments.length, tests: cards.length, rare: rare.length, written: written.length, new_tracking: added.length, not_read: notRead.length, proven_regressions: regressions, proven: provenOnly, blocks: regressions + guarded.broken, asks: provenOnly, guards_broken: guarded.broken, guards_unrun: guarded.unrun, definitions_drafted: (definitions?.drafts || []).length, definitions_changed: definitions ? definitionChanges(definitions.before, definitions.after).filter(d => d.change === 'meaning changed' || d.change === 'removed').length : 0, ...(discover ? { lost_unmentioned: lostItems.length, path_losses: pathLost.length, helpers: helpers.size } : {}) } };
}

export const previewMarkdown = review => [review.body, ...review.comments.map(c => `---\n**Line comment on \`${c.path}\` ${c.start_line ? `lines ${c.start_line}-${c.line}` : `line ${c.line}`}**\n\n${c.body}`)].join('\n\n') + '\n';

// ---------- every accepted definition is checked on every pull request ----------
// An entry that names the test checking it ("Checked by") is run on the pull request's code. No
// reader has to notice anything: if the code stops doing what the entry's examples say, the test
// fails at its comparison and the pull request is told which accepted number moved.
//   runFile(file) -> { ran, tests, messages, log } for a test file already in the checkout.
// A test counts as "broken" only if it failed at a comparison of what was sent (the same reading as
// readTrackRun); a failure before any comparison is "could not run". Nothing has to be printed.
export function readEntryRun(entry, file, run) {
  const number = one(entry.name);
  const meaning = one(entry.counts);
  if (!run?.ran) return { number, meaning, file, state: 'could not run', error: run?.error || 'the test did not run', checks: [] };
  // each test is listed under its own name and under the describe block's name in front of it; keep the short one
  const names = [...new Set(Object.keys(run.tests))].filter((n, i, all) => !all.some(o => o !== n && n.endsWith(` ${o}`)));
  const checks = names.map(n => {
    const status = run.tests[n];
    const raw = String(run.messages?.[n] || '');
    const result = status === 'passed' ? 'holds' : status === 'failed' && raw && atComparison(raw) ? 'broken' : status === 'failed' ? 'could not run' : 'holds';
    return { test: n, clause: `${n.replace(/\.$/, '')}.`, result, message: result === 'holds' ? '' : raw.split('\n    at ')[0].replace(/\u001b\[[0-9;]*m/g, '').slice(0, 600) };
  });
  const state = checks.some(c => c.result === 'broken') ? 'broken' : checks.every(c => c.result === 'holds') ? 'holds' : 'could not run';
  return { number, meaning, file, state, checks };
}
export function entryChecks(entries, runFile, exists = () => true) {
  const out = [];
  for (const e of entries?.values?.() || []) {
    if (e.status !== 'confirmed') continue; // a draft never stops a merge
    for (const file of one(e.checked_by).split(/,\s*/).filter(Boolean)) {
      if (out.some(g => g.file === file)) continue; // one test file can check several entries
      out.push(exists(file) ? readEntryRun(e, file, runFile(file)) : { number: one(e.name), meaning: one(e.counts), file, state: 'could not run', error: 'the test this entry names is not in the pull request\'s code', checks: [] });
    }
  }
  return out;
}
// Run a test file that is already in the checkout with the project's own command.
export function fileRunner({ dir, cmd }) {
  return file => {
    // the report goes to a folder of its own, removed once it is read, whatever happens
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracking-entry-'));
    const out = path.join(tmp, 'report.json');
    try {
      const r = spawnSync('sh', ['-c', cmd.replaceAll('{file}', '"$1"').replaceAll('{out}', '"$2"'), 'sh', file, out], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
      const log = `${r.stdout || ''}${r.stderr || ''}`;
      let report = null;
      try {
        report = JSON.parse(fs.readFileSync(out, 'utf8'));
      } catch {}
      return { ...(report ? readJestJson(report, file) : { ran: false, error: log.slice(-1500) || 'the test command wrote no report' }), log };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

// ---------- running a proof test where the code is checked out ----------
// For the team's own CI: write the test into the checkout, run the project's test command on that one
// file, read the report, and take the test out again. cmd is the project's own command with {file}
// and {out} in it, for example: yarn jest {file} --json --outputFile={out}
export function localRunner({ dirs, cmd }) {
  return (side, proof) => {
    const dir = dirs[side];
    if (!dir) return { ran: false, error: `no checkout for side "${side}"` };
    const file = path.join(dir, proof.file);
    if (!path.resolve(file).startsWith(path.resolve(dir) + path.sep) || fs.existsSync(file)) return { ran: false, error: 'the test would be written outside the checkout or over an existing file' };
    // the report goes to a folder of its own, removed once it is read, whatever happens
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tracking-proof-'));
    const out = path.join(tmp, 'report.json');
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, proof.content);
      let log = '';
      try {
        const r = spawnSync('sh', ['-c', cmd.replaceAll('{file}', '"$1"').replaceAll('{out}', '"$2"'), 'sh', proof.file, out], { cwd: dir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, timeout: 15 * 60 * 1000 });
        log = `${r.stdout || ''}${r.stderr || ''}`;
      } finally {
        fs.rmSync(file, { force: true });
      }
      let report = null;
      try {
        report = JSON.parse(fs.readFileSync(out, 'utf8'));
      } catch {}
      const run = report ? readJestJson(report, proof.file) : { ran: false, error: log.slice(-1500) || 'the test command wrote no report' };
      return { ...run, log };
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };
}

// ---------- the fix step ----------
export const fixPrompt = (c, f, range, { live = false } = {}) => `A tracking check on a pull request found the defect below and checked it against the code. Write the smallest change that puts the number right. Side "after" is the pull request's code; side "before" is the code it started from.

Defect:
${JSON.stringify({ plain: f.plain, number: f.number, before: f.before, after: f.after, kind: f.kind, proof: f.proof, fix: f.fix }, null, 1)}

Lines this pull request changes, by file (a one-click suggestion can only sit on these):
${range}

Before you write anything, three checks:
1. Open the code before the change where this event was sent${live ? ' (read_before)' : ' (side "before")'} and carry over every property it sent (a site id, a source, a position). If one no longer exists in scope on the pull request's code, leave it out and name it in "why".
2. Put the call in one place: the screen's own handler for the person's action, or its own lifecycle (viewDidLoad, onCreate, the toggle's change handler, the submit's success callback). Do not copy it into every caller that opens the screen.
3. Check that the place you choose runs once per real action: not on retries, error-notice re-sends, background syncs or re-renders. If the place the call used to be also runs on those, put it on the person's action handler instead.

Rules:
${live ? "- Make the change in the working copy (the current folder, which is the pull request's code): open each file and change it with edit_file, or write_file for a new file. Change as many files as the fix needs, and nothing else." : '- Open every file you edit, on side "after", and quote the lines you replace exactly as they are there, with their line numbers.'}
- Reuse what the code already has: the same tracking helper, the same event name, the same properties the event carried before. Never invent an event name or a property.
- Smallest change only. Do not tidy, rename or reformat anything else. If the smallest honest fix needs more than three edits, give it, but say so in "why".
- Prefer an edit inside the lines the pull request changes. If the right fix is elsewhere, give it anyway.
- To insert new lines, replace the neighbouring line with itself plus the new lines.
- When the fix puts back a call that was removed, write it exactly as the code before had it: no try/catch, null check or other wrapper that the code before did not have. Keep a guard only when the surrounding code already uses one for its tracking.
- If you cannot write a fix you would stake your name on, return no edits and say why.

Reply with only this JSON${live ? ' (your edits are read from the working copy)' : ''}:
{${live ? '' : '"edits": [{"file": "path", "start_line": 0, "end_line": 0, "original": "the exact current lines", "replacement": "the new lines"}], '}"effect": "restores a count" | "corrects a count" | "removes a count", "test": "one sentence: the test that would fail before this fix and pass after", "why": "one sentence a non-engineer can read"}`;

async function main() {
  const arg = (k, d) => {
    const a = process.argv.find(x => x.startsWith(`--${k}=`));
    return a ? a.slice(k.length + 3) : d;
  };
  const repo = path.resolve(arg('repo', '.'));
  const baseRef = arg('base');
  const headRef = arg('head', 'HEAD');
  if (!baseRef) {
    console.error('give --base=<ref> (and --head=<ref>, default HEAD)');
    process.exit(2);
  }
  // A commit missing from the checkout (a branch deleted, or force-pushed after this run began) is said
  // plainly with its own exit, never a stack trace; the workflows treat it as nothing to check.
  let head, base;
  try {
    head = git(repo, ['rev-parse', '--verify', '--quiet', `${headRef}^{commit}`]).trim();
    base = git(repo, ['merge-base', baseRef, head]).trim();
  } catch {
    console.error(`cannot check: ${headRef} or ${baseRef} is not in this checkout (a branch deleted, or force-pushed since the run began)`);
    process.exit(2);
  }
  // An empty range must never come back as "clean": it means the wrong commits were given.
  if (base === head || !git(repo, ['diff', '--name-only', base, head]).trim()) {
    console.error(`nothing to check: no files differ between ${base.slice(0, 9)} and ${head.slice(0, 9)}`);
    process.exit(2);
  }
  const outDir = path.resolve(arg('out', './tracking-pr-check'));
  const findingsDir = arg('findings') ? path.resolve(arg('findings')) : outDir;
  fs.mkdirSync(outDir, { recursive: true });
  const readersFile = arg('readers') && path.resolve(arg('readers'));
  const index = readersFile ? readerIndex(loadReaders(readersFile)) : null;

  // test runs point every model call at a stand-in
  const ep = arg('endpoint') ? { endpoint: arg('endpoint') } : {};
  // the pull request's description, if given
  const bodyFile = () => (arg('body-file') && fs.existsSync(arg('body-file')) ? fs.readFileSync(arg('body-file'), 'utf8') : '');
  if (!arg('findings')) {
    // Find: one session, with the whole --max-usd; it spends little, and the fixes use what is left
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const key = gatewayKey(arg('env'));
    if (!key || !arg('model') || !Number.isFinite(pi)) {
      console.error('give --model, --price=<in,cached,out> and a key (AI_GATEWAY_API_KEY or --env=<file>)');
      process.exit(2);
    }
    // the team's tracking/guide.md at the base, '' when there is none: never the pull request's own copy,
    // so a pull request cannot edit the guide to quiet its own check
    const guide = readGuide(f => git(repo, ['show', `${base}:${f}`]));
    const res = await onePass({ repo, base, head, title: arg('title', ''), body: bodyFile(), guide, model: arg('model'), price: { in: pi, cached: pc, out: po }, maxUsd: +arg('max-usd', '3'), key, ...ep });
    fs.writeFileSync(path.join(outDir, 'backtest.json'), JSON.stringify({ repo_name: path.basename(repo), head, model: arg('model'), usd: res.usd, stage_usd: { one_pass: res.usd }, finished_at: new Date().toISOString(), changes: [asChange(res, { base, head, title: arg('title', '') })] }, null, 1));
    console.error(`find: ${res.alerts.length} alerts, ${res.questions.length} questions (${res.via}, ${res.steps} steps${res.big ? ', large change: file list and preview' : ''}) ($${res.usd.toFixed(2)})`);
  }
  const data = JSON.parse(fs.readFileSync(path.join(findingsDir, 'backtest.json'), 'utf8'));
  // from saved findings (--findings) with a model: only this run's spending counts against --max-usd
  let usd = arg('findings') && arg('model') ? 0 : Number(data.usd) || 0;
  const c = data.changes[0];
  // older saved runs (--findings) are tiered as they were; on a one-pass run this changes nothing
  tierFindings(c);
  unverifiedToQuestion(c.findings);
  // Fix: the bug calls only (on a one-pass run, its alerts), never the questions. --no-fix stops here
  // (the fast check on every push); --max-fixes caps how many alerts get a fix.
  const noFix = process.argv.includes('--no-fix');
  const maxFixes = arg('max-fixes') === undefined ? MAX_SHOWN : Math.max(0, Math.min(MAX_SHOWN, Math.floor(Number(arg('max-fixes')) || 0)));
  const bugs = noFix ? [] : fixTargets(c, index).slice(0, maxFixes);


  let fixes = {};
  const fixesFile = arg('fixes') ? path.resolve(arg('fixes')) : path.join(outDir, 'fixes.json');
  if (arg('fixes') && !noFix) {
    fixes = JSON.parse(fs.readFileSync(fixesFile, 'utf8'));
  } else if (bugs.length && arg('model')) {
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const envFile = arg('env');
    const key = gatewayKey(envFile);
    // the safety gate's share ($0.03 a fix) is kept back first, so writing fixes never leaves it nothing
    const cap = +arg('max-usd', '3') - GATE_USD * bugs.length;
    const ranges = commentableLines(repo, base, head);
    const rangeText = [...ranges].map(([f, rs]) => `${f}: ${rs.map(([s, e]) => `${s}-${e}`).join(', ')}`).join('\n').slice(0, 6000) || '(none)';
    const git2 = gitTools({ repo, sides: { before: base, after: head } });
    const tools = index ? { impl: { ...git2.impl, ...readerTool(index).impl }, defs: [...git2.defs, ...readerTool(index).defs] } : git2;
    for (const f of bugs) {
      if (usd >= cap) {
        console.error(`spend cap of $${arg('max-usd', '3')} (less $${(GATE_USD * bugs.length).toFixed(2)} kept for the safety check) reached before a fix was written for ${f.key}`);
        break;
      }
      // by default each fix is written in a throwaway worktree of the pull request's code, any number
      // of files, no shell; --blind-fixes writes the edits as text from read-only tools instead
      let j;
      let r;
      if (process.argv.includes('--blind-fixes')) {
        r = await runAgent({ key, model: arg('model'), price: { in: pi, cached: pc, out: po }, ...ep, maxUsd: Math.min(0.75, cap - usd), tools, prompt: fixPrompt(c, f, rangeText), system: 'You are a careful engineer with read-only tools. When you are done, reply with only the JSON and no tool call.' });
        j = extractJson(r.text || '');
      } else {
        const { rewriteLive } = await import('./rewrite.mjs');
        r = await rewriteLive({ repo, base, head, prompt: fixPrompt(c, f, rangeText, { live: true }), key, model: arg('model'), price: { in: pi, cached: pc, out: po }, maxUsd: Math.min(0.75, cap - usd), agent: o => runAgent({ ...o, ...ep }) });
        j = { ...r.j, edits: r.edits };
      }
      usd += r.usd;
      if (j) fixes[f.key] = { edits: Array.isArray(j.edits) ? j.edits : [], effect: j.effect || '', test: j.test || '', why: j.why || '' };
      console.error(`fix for ${f.key}: ${j ? `${(j.edits || []).length} edits` : `none (${r.stopped || 'unparsed'})`} ($${usd.toFixed(2)} so far)`);
    }
    fs.writeFileSync(fixesFile, JSON.stringify(fixes, null, 1));
  }

  // The safety check on every fix, before the review is written (patch.mjs: hard floor, then the fast path
  // for fixes that only change tracking calls, then one model call that must call the fix safe).
  // --safety=<file> reuses saved verdicts; with no model, a fix that needs the model is held back.
  let safety = {};
  if (noFix) safety = {};
  else if (arg('safety')) safety = JSON.parse(fs.readFileSync(path.resolve(arg('safety')), 'utf8'));
  else if (arg('model') && Object.values(fixes).some(x => (x?.edits || []).length)) {
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const envFile = arg('env');
    const key = gatewayKey(envFile);
    const cap = +arg('max-usd', '3');
    const readHead = f => {
      try {
        return git(repo, ['show', `${head}:${f}`]);
      } catch {
        return null;
      }
    };
    const judge = async diff => {
      if (cap - usd < 0.005) return { safe: false, reason: `the spend cap of $${cap} was reached before the safety check`, usd: 0 };
      const r = await judgePatchSafety({ diff, key, model: arg('model'), price: { in: pi, cached: pc, out: po }, ...ep, maxUsd: Math.min(GATE_USD, cap - usd) });
      usd += r.usd || 0;
      return r;
    };
    safety = await judgeFixes({ fixes: Object.entries(fixes).map(([k, x]) => ({ key: k, edits: x?.edits || [] })), readFile: readHead, judge });
    fs.writeFileSync(path.join(outDir, 'safety.json'), JSON.stringify(safety, null, 1));
    console.error(`safety check: ${Object.values(safety).filter(v => v.safe).length} of ${Object.keys(safety).length} fixes pass ($${usd.toFixed(2)} so far)`);
  }

  // Proof by running. --proofs=<file> shows results already worked out. --prove-command=<the project's
  // test command with {file} and {out}> works them out here, on the checkout in --repo (which must be
  // at the pull request's head, dependencies installed) and, for the block-or-ask rule, on a second
  // checkout of the base given with --prove-base-dir.
  // The team's file of what each number means, as it was and as this pull request leaves it, and
  // (with --define) a draft entry for each event the pull request touches that has none.
  const defPath = arg('definitions', DEFINITIONS_PATH);
  const readDefs = rev => {
    try {
      return parseDefinitions(git(repo, ['show', `${rev}:${defPath}`]));
    } catch {
      return new Map();
    }
  };
  const definitions = { path: defPath, before: readDefs(base), after: readDefs(head), drafts: [] };
  if (arg('definition-drafts')) {
    definitions.drafts = JSON.parse(fs.readFileSync(path.resolve(arg('definition-drafts')), 'utf8'));
  } else if (process.argv.includes('--define') && arg('model')) {
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const envFile = arg('env');
    const key = gatewayKey(envFile);
    const events = eventsOf(c);
    const message = `${arg('title', '')}\n\n${bodyFile()}\n\n${git(repo, ['log', '--format=- %s%n%n%b', `${base}..${head}`])}`.trim().slice(0, 6000);
    const r = await draftDefinitions({ c, events: events.filter(e => entryFor(definitions.after, e.name)?.status !== 'confirmed'), existing: events.map(e => entryFor(definitions.after, e.name)).filter(Boolean), message, tools: gitTools({ repo, sides: { before: base, after: head } }), key, model: arg('model'), price: { in: pi, cached: pc, out: po }, maxUsd: Math.max(0, Math.min(+arg('define-usd', '0.5'), +arg('max-usd', '3') - usd)) });
    usd += r.usd;
    definitions.drafts = r.entries;
    fs.writeFileSync(path.join(outDir, 'definition-drafts.json'), JSON.stringify(r.entries, null, 1));
    console.error(`definitions: ${r.entries.length} drafted for ${events.length} events ($${usd.toFixed(2)} so far)`);
  }

  let proofs = null;
  if (arg('proofs')) {
    proofs = JSON.parse(fs.readFileSync(path.resolve(arg('proofs')), 'utf8'));
  } else if (arg('prove-command') && bugs.length && arg('model')) {
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const envFile = arg('env');
    const key = gatewayKey(envFile);
    const runTest = localRunner({ dirs: { after: repo, before: arg('prove-base-dir') ? path.resolve(arg('prove-base-dir')) : null }, cmd: arg('prove-command') });
    const message = `${arg('title', '')}\n\n${bodyFile()}\n\n${git(repo, ['log', '--format=- %s%n%n%b', `${base}..${head}`])}`.trim().slice(0, 6000);
    proofs = {};
    for (const f of bugs) {
      const { openWorkbench } = await import('./workbench.mjs');
      // --live-proofs: each proof is written in a live working copy of the pull request's checkout
      const r = await proveFinding({ c, f, entry: entryForFinding(f, definitions), message, howRun: arg('prove-command'), tools: gitTools({ repo, sides: { before: base, after: head } }), key, model: arg('model'), price: { in: pi, cached: pc, out: po }, maxUsd: Math.max(0, Math.min(+arg('prove-usd', '0.35'), +arg('max-usd', '3') - usd)), tries: 3, runTest, bench: process.argv.includes('--live-proofs') ? () => openWorkbench({ local: repo }) : null });
      usd += r.usd;
      proofs[f.key] = proofRecord(r);
      console.error(`proof for ${f.key}: ${r.state} ($${usd.toFixed(2)} so far)`);
    }
    fs.writeFileSync(path.join(outDir, 'proofs.json'), JSON.stringify(proofs, null, 1));
  }

  let guards = arg('guards') ? JSON.parse(fs.readFileSync(path.resolve(arg('guards')), 'utf8')) : null;
  // every accepted entry that names its test is run on this pull request's code, reader or no reader
  if (definitions?.after && arg('prove-command')) {
    let ran = entryChecks(definitions.after, fileRunner({ dir: repo, cmd: arg('prove-command') }), f => fs.existsSync(path.join(repo, f)));
    // --refit: a test that could not run on a redesigned screen is refitted to it, expectations locked
    if (process.argv.includes('--refit') && arg('model')) {
      const { refitEntryTest } = await import('./refit.mjs');
      const { openWorkbench, localPatchRunner } = await import('./workbench.mjs');
      const { renderEntry } = await import('./definitions.mjs');
      const envFile = arg('env');
      const key = gatewayKey(envFile);
      const [pi, pc, po] = String(arg('price', '1,0.05,5')).split(',').map(Number);
      const runOne = localPatchRunner({ dir: repo, testCmd: arg('prove-command') });
      const next = [];
      for (const g of ran) {
        // refit when any check could not reach the action, even if another check is already broken
        if ((g.state !== 'could not run' && !(g.checks || []).some(c => c.result === 'could not run')) || !fs.existsSync(path.join(repo, g.file))) {
          next.push(g);
          continue;
        }
        const entry = [...definitions.after.values()].find(e => String(e.checked_by || '').split(/,\s*/).includes(g.file));
        const r = await refitEntryTest({ entry: entry ? renderEntry(entry) : g.number, file: g.file, content: fs.readFileSync(path.join(repo, g.file), 'utf8'), why: g.checks.map(c => c.message).join('\n') || g.error, bench: () => openWorkbench({ local: repo }), runFile: t => runOne({ file: t.file, content: t.content }, []), read: run => readEntryRun(entry || { name: g.number, counts: '' }, g.file, run), key, model: arg('model'), price: { in: pi, cached: pc, out: po }, maxUsd: Math.max(0, Math.min(0.8, +arg('max-usd', '3') - usd)), howRun: arg('prove-command') });
        usd += r.usd || 0;
        next.push(r.refused ? { ...g, refit_refused: r.refused } : { ...r, number: g.number, file: g.file, refitted: r.refitted, refit_content: r.content });
      }
      ran = next;
    }
    if (ran.length) guards = [...(guards || []), ...ran];
  }
  const review = buildReview({ changes: data.changes, repo, base, head, index, fixes, proofs, definitions, guards, safety, discover: !c.one_pass, fixSkipped: noFix });
  // Only a proven regression can fail the check: a test that passed before the pull request and fails on it.
  if ((process.argv.includes('--fail-on-regression') || process.argv.includes('--fail-on-block')) && review.counts.blocks) process.exitCode = 1;
  fs.writeFileSync(path.join(outDir, 'review.json'), JSON.stringify({ base, head, ...review }, null, 1));
  fs.writeFileSync(path.join(outDir, 'review.md'), previewMarkdown(review));
  if (review.patch) fs.writeFileSync(path.join(outDir, 'tracking-fix.patch'), review.patch);
  console.log(JSON.stringify({ ...review.counts, usd: +usd.toFixed(2), review: path.join(outDir, 'review.md') }));
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
