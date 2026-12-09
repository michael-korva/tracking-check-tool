// What each analytics number means, written down once, in the team's own repository. This is the
// source of truth the check works from: a test checks the code against an entry, and when the two
// disagree a person settles it by changing one or the other. Nothing here calls a model.
//
// The file is plain Markdown so anyone can read and edit it:
//
//   ## signup_completed
//   - Status: confirmed
//   - Counts: a person finishing sign-up, when their account is created
//   - Once per: account
//   - Sent from: src/onboarding.js
//   - Fields:
//     - method: how they signed up (email, google or apple)
//   - Examples:
//     - counts: a visitor fills in the form and their account is created
//     - does not count: the form is submitted and the server refuses it
//   - Rests on: the pull request that added it, "count finished sign-ups by method"
//   - Decided by: merged with the pull request that added it
//   - Checked by: src/__tests__/SignupTracking.test.js
//   - Feeds: the weekly sign-ups chart
//   - Left open: whether an invited teammate counts (built as: yes)
//   - Not stated anywhere: ...
//
// "draft" means the check wrote the entry and nobody has accepted it. "confirmed" means a team did.
// Accepting takes no extra step: an entry proposed in a pull request is written as confirmed, and
// merging that pull request is the acceptance. Disagree, and you edit the line before merging.
// Nothing ever waits for an entry to be confirmed: every job works from drafts too. The only
// difference is that a draft never stops a merge.
export const DEFINITIONS_PATH = 'tracking/definitions.md';
export const HEADER = `# What our analytics numbers mean

Each entry says what one event counts. Edit any of it: your words win. Merging a pull request that adds or changes an entry is how the team accepts it; there is no other sign-off. An entry marked "confirmed" is checked on every pull request, and a pull request whose code disagrees with it cannot pass until the code or the entry is changed. A "draft" is the tool's own reading and never stops a merge.
`;
const KEYS = [
  ['status', 'Status'],
  ['counts', 'Counts'],
  ['once_per', 'Once per'],
  ['sent_from', 'Sent from'],
  ['rests_on', 'Rests on'],
  ['decided', 'Decided by'],
  ['checked_by', 'Checked by'],
  ['feeds', 'Feeds'],
  ['question', 'Left open'],
  ['unstated', 'Not stated anywhere'],
];
// one line of plain text: whitespace runs collapsed, ends trimmed
export const one = t => String(t ?? '').replace(/\s+/g, ' ').trim();
// a place in the code as `file:line`, or just `file` when the line is not known
export const fileLine = (file, line) => `${file}${line ? `:${line}` : ''}`;

// Text -> Map(name -> entry). Anything it does not understand is kept in entry.other, never dropped.
export function parseDefinitions(text) {
  const entries = new Map();
  let cur = null;
  let inFields = false;
  let inExamples = false;
  for (const raw of String(text || '').split('\n')) {
    const head = /^##\s+`?([^`]+?)`?\s*$/.exec(raw);
    if (head) {
      cur = { name: one(head[1]), status: 'draft', counts: '', once_per: '', sent_from: '', rests_on: '', decided: '', checked_by: '', feeds: '', question: '', unstated: '', fields: {}, examples: [], other: [] };
      entries.set(cur.name, cur);
      inFields = false;
      inExamples = false;
      continue;
    }
    if (!cur) continue;
    const field = /^\s{2,}-\s+`?([^`:]+?)`?\s*:\s*(.*)$/.exec(raw);
    if (inExamples && field) {
      cur.examples.push({ kind: /not/i.test(field[1]) ? 'does not count' : 'counts', text: one(field[2]) });
      continue;
    }
    if (inFields && field) {
      cur.fields[one(field[1])] = one(field[2]);
      continue;
    }
    const line = /^-\s+([^:]+?)\s*:\s*(.*)$/.exec(raw);
    if (!line) {
      if (one(raw)) cur.other.push(raw);
      continue;
    }
    inFields = /^fields$/i.test(one(line[1]));
    inExamples = /^examples$/i.test(one(line[1]));
    if (inFields || inExamples) continue;
    const key = KEYS.find(([, label]) => label.toLowerCase() === one(line[1]).toLowerCase());
    if (key) cur[key[0]] = key[0] === 'status' ? (/^confirmed$/i.test(one(line[2])) ? 'confirmed' : 'draft') : one(line[2]);
    else cur.other.push(raw);
  }
  return entries;
}

export function renderEntry(e) {
  const lines = [`## ${e.name}`];
  for (const [k, label] of KEYS) {
    if (k === 'rests_on') {
      const fields = Object.entries(e.fields || {});
      if (fields.length) lines.push('- Fields:', ...fields.map(([n, m]) => `  - ${n}: ${one(m)}`));
      if ((e.examples || []).length) lines.push('- Examples:', ...e.examples.map(x => `  - ${x.kind === 'does not count' ? 'does not count' : 'counts'}: ${one(x.text)}`));
    }
    if (one(e[k])) lines.push(`- ${label}: ${one(e[k])}`);
  }
  return [...lines, ...(e.other || [])].join('\n');
}
export const renderDefinitions = entries => `${HEADER}\n${[...entries.values()].map(renderEntry).join('\n\n')}\n`;

// An entry has to say what is counted and when, or it settles nothing.
export function problemsWith(e) {
  const out = [];
  if (!one(e.name)) out.push('no name');
  if (!one(e.counts)) out.push('does not say what it counts');
  if (!['draft', 'confirmed'].includes(e.status)) out.push('status must be draft or confirmed');
  return out;
}

// The entry for an event, by the name that arrives at the analytics tool. Names are compared as
// written first, then ignoring case and the difference between spaces, dashes and underscores.
const loose = n => one(n).toLowerCase().replace(/[\s_-]+/g, '_');
export function entryFor(entries, name) {
  if (!entries || !one(name)) return null;
  if (entries.has(one(name))) return entries.get(one(name));
  for (const e of entries.values()) if (loose(e.name) === loose(name)) return e;
  return null;
}

// What a pull request did to the file itself. Changing what a confirmed number means is a decision,
// and is shown as one; so is removing it.
const NOTES = ['rests_on', 'unstated', 'decided', 'checked_by', 'feeds', 'question'];
const same = (a, b) => KEYS.every(([k]) => NOTES.includes(k) || one(a[k]) === one(b[k])) && JSON.stringify(a.fields || {}) === JSON.stringify(b.fields || {}) && JSON.stringify(a.examples || []) === JSON.stringify(b.examples || []);
export function definitionChanges(before, after) {
  const out = [];
  for (const [name, b] of before || []) {
    if (b.status !== 'confirmed') continue;
    const a = after?.get(name);
    if (!a) out.push({ name, change: 'removed' });
    else if (!same(a, b)) out.push({ name, change: 'meaning changed', was: b.counts, now: a.counts });
  }
  for (const [name, a] of after || []) if (!before?.has(name)) out.push({ name, change: a.status === 'confirmed' ? 'added and confirmed' : 'added as a draft' });
  return out;
}

// What a proven finding does to the pull request, given the entry for its event. No rule and no
// model decides whether a behaviour is wrong: the team's written meaning does, or, where nothing is
// written, what the code did before.
//   blocks: the code and a confirmed entry disagree, or an event with no confirmed entry behaves differently from before
//   asks:   the code and a draft entry (or no entry) disagree: fix the code, or correct the entry
//   reading only: nothing was shown by running
export function outcomeOf(proof, entry) {
  if (!proof || !['proven', 'regression', 'unchanged'].includes(proof.state)) return { outcome: 'reading only', why: 'no test showed this' };
  // already so before this pull request: worth knowing, never this pull request's to answer for
  if (proof.state === 'unchanged') return { outcome: 'asks', why: 'the code does this, and did before this pull request too' };
  if (entry?.status === 'confirmed') return { outcome: 'blocks', why: `the code disagrees with what \`${entry.name}\` is confirmed to mean` };
  if (proof.state === 'regression') return { outcome: 'blocks', why: 'this number behaved differently before this pull request, and nothing confirmed says the change is meant' };
  return { outcome: 'asks', why: entry ? `the code disagrees with the draft meaning of \`${entry.name}\`, which nobody has confirmed` : 'nothing written says what this should do' };
}

// ---------- one definition, used by every job ----------
// Setting up tracking writes its approved card into the file: one entry per event, with the card's
// examples in plain words and the test that checks them. The entry is written as confirmed, decided
// by merging the pull request, so accepting it is the review the team already does.
export function entriesFromCard(card, { test = '', ask = '', sentFrom = [] } = {}) {
  return (card?.events || []).map(e => ({
    name: one(e.event), status: 'confirmed', counts: one(e.counts), once_per: one(e.once_per), sent_from: [...new Set(sentFrom)].join(', '),
    fields: Object.fromEntries(Object.entries(e.fields || {}).map(([k, v]) => [k, one(v)])),
    examples: (e.examples || []).map(x => ({ kind: (x.expect?.count ?? 0) > 0 ? 'counts' : 'does not count', text: one(x.does) })),
    rests_on: ask ? `what was asked for: "${one(ask)}"` : '',
    decided: 'merging the pull request that adds this entry',
    checked_by: one(test), feeds: '',
    question: one(card.question) ? `${one(card.question)} (built as recommended; edit this entry before merging if you want the other)` : '',
    unstated: '', other: [],
  }));
}

// Put entries into the file's text. A draft with the same name is replaced; a confirmed entry is
// never overwritten: it is reported, because changing what an accepted number means is a decision.
// Put entries into the file's text. An entry for an event that is already there is merged, not
// replaced: its senders, examples and tests are added to the old ones, so a new path for an event
// never wipes out what was written about the others. What it counts is kept as written; if the
// new path says something different, that is added beside it, and for an accepted entry it is
// reported, because changing what an accepted number means is the team's decision.
const join = (a, b) => [...new Set([...String(a || '').split(/,\s*/), ...String(b || '').split(/,\s*/)].map(one).filter(Boolean))].join(', ');
export function addEntries(text, entries) {
  const all = parseDefinitions(text);
  const added = [];
  const merged = [];
  const conflicts = [];
  for (const e of entries) {
    const old = entryFor(all, e.name);
    if (!old) {
      all.set(e.name, e);
      added.push(e.name);
      continue;
    }
    const sameMeaning = !one(old.counts) || one(old.counts) === one(e.counts);
    if (old.status === 'confirmed' && !sameMeaning) conflicts.push({ name: old.name, says: old.counts, asked: e.counts });
    const next = {
      ...old,
      status: old.status === 'confirmed' || e.status === 'confirmed' ? 'confirmed' : 'draft',
      counts: sameMeaning ? one(e.counts || old.counts) : old.status === 'confirmed' ? one(old.counts) : `${one(old.counts)} Also counted: ${one(e.counts)}`,
      once_per: one(old.once_per) || one(e.once_per),
      sent_from: join(old.sent_from, e.sent_from),
      fields: { ...(e.fields || {}), ...(old.fields || {}) },
      examples: [...(old.examples || []), ...(e.examples || []).filter(x => !(old.examples || []).some(o => one(o.text) === one(x.text)))],
      checked_by: join(old.checked_by, e.checked_by),
      decided: one(e.decided) || one(old.decided),
      question: [one(old.question), one(e.question)].filter(Boolean).join(' '),
      // an accepted entry no longer rests on a draft that nobody confirmed
      rests_on: [one(old.rests_on), one(e.rests_on)].filter(Boolean).filter(x => !(e.status === 'confirmed' && /confirmed by nobody/i.test(x))).filter((x, i, a) => a.indexOf(x) === i).join('; '),
    };
    all.set(old.name, next);
    merged.push(old.name);
  }
  return { text: renderDefinitions(all), added: [...added, ...merged], merged, conflicts };
}

// The entries a new request should be read against: the whole file when it is short, otherwise the
// entries whose name or meaning shares a word with the request.
export function entriesNear(text, ask, max = 6000) {
  const all = [...parseDefinitions(text).values()];
  if (!all.length) return '';
  const whole = all.map(renderEntry).join('\n\n');
  if (whole.length <= max) return whole;
  const words = new Set(one(ask).toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length > 3));
  const near = all.filter(e => `${e.name} ${e.counts}`.toLowerCase().split(/[^a-z0-9]+/).some(w => words.has(w)));
  return near.map(renderEntry).join('\n\n').slice(0, max);
}

// A guard or a test now checks this entry: say so in the entry, so the file shows what protects it.
export function withCheckedBy(text, name, file) {
  const all = parseDefinitions(text);
  const e = entryFor(all, name);
  if (!e) return text;
  const files = new Set(one(e.checked_by).split(/,\s*/).filter(Boolean));
  files.add(one(file));
  e.checked_by = [...files].join(', ');
  return renderDefinitions(all);
}
