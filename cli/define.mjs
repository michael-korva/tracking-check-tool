// Drafting what each event means. The model reads what existed when the pull request was opened
// (its own words, the code, the tests, any event registry, and for an event that already existed what
// the code sent before) and writes the entry. Every statement says what it rests on; what nothing
// states is listed as not stated, so a guess is visibly a guess. A draft settles nothing until a
// person accepts or edits it.
import { runAgent, extractJson } from './agent.mjs';
import { problemsWith, renderEntry } from './definitions.mjs';

export const definePrompt = (c, events, existing, message) => `A pull request touches the product-analytics events listed below. For each one, write down what it means, so that the team has one place that says what every number counts. Side "after" is the pull request's code; side "before" is the code it started from.

What the pull request says it does:
${message || '(nothing stated)'}

Events:
${events.map(e => `- ${e.name}${e.where ? ` (sent from ${[].concat(e.where).join(', ')})` : ''}${e.counts ? `. First reading: ${e.counts}` : ''}`).join('\n')}

Entries the team already has for any of these (their words win: keep them, and only add what is missing):
${existing.length ? existing.map(renderEntry).join('\n\n') : '(none)'}

For each event, open the code that sends it and answer, in plain words a person who cannot read code can check:
- Counts: whose action, which occurrence, and the exact moment it is recorded. One sentence.
- Once per: what makes two records the same thing counted twice (a visit, an order, a showing of a screen, a person). If the code and the words disagree about this, write what the words say.
- Fields: each value sent with it and what the value means.
- Sent from: every file that sends it.
- Rests on: what each statement above is taken from. Quote it. In order of weight: the pull request's own words about this event; an event registry, schema or tracking plan in the repository; an existing test that names the case; for an event that existed before, what the code sent on side "before"; other events of the same family.
- Not stated anywhere: every part of the meaning that none of those sources settles, as a question a person can answer in a few words ("does a click that opens a new tab count?"). Do not settle these yourself, and do not take them from what the code on side "after" happens to do: that code is what is being checked.

Write what the event is MEANT to count, taken from the sources above. Where the code on side "after" does something else, the entry still says what is meant. Never copy the code's behaviour into the entry to make them agree.

Reply with only this JSON:
{"entries": [{"name": "the event's name as it arrives at the analytics tool", "counts": "", "once_per": "", "sent_from": "path, path", "fields": {"field": "what its value means"}, "rests_on": "source and quote", "unstated": "question; question"}]}`;

export async function draftDefinitions({ c, events, existing = [], message, tools, key, model, price, maxUsd = 0.5 }) {
  if (!events.length) return { usd: 0, entries: [], raw: '' };
  const r = await runAgent({ key, model, price, maxUsd, tools, prompt: definePrompt(c, events, existing, message), system: 'You are a careful analyst with read-only tools. When you are done, reply with only the JSON and no tool call.' });
  const j = extractJson(r.text || '');
  const entries = (Array.isArray(j?.entries) ? j.entries : [])
    .map(e => ({ name: String(e?.name || '').trim(), status: 'draft', counts: String(e?.counts || ''), once_per: String(e?.once_per || ''), sent_from: String(e?.sent_from || ''), rests_on: String(e?.rests_on || ''), unstated: String(e?.unstated || ''), fields: e?.fields && typeof e.fields === 'object' ? e.fields : {}, other: [] }))
    .filter(e => !problemsWith(e).length);
  return { usd: r.usd, entries, raw: r.text || '', stopped: r.stopped };
}

// The events a change touches, from what the check already wrote down: the tracking it adds, and
// the event each finding is about.
export function eventsOf(c) {
  const out = new Map();
  for (const a of c.new_tracking || []) for (const n of String(a?.name || '').split(/\s*,\s*/).filter(x => x.length > 2)) out.set(n, { name: n, where: a.where, counts: a.counts });
  for (const f of c.findings || []) {
    if (f.final !== 'accidental' && f.final !== 'ask') continue;
    for (const n of String(f.number || '').split(/\s*(?:,| and |:)\s*/).map(x => x.replace(/`/g, '').trim()).filter(x => /^[\w.$ -]{3,80}$/.test(x) && !/\s.*\s.*\s/.test(x))) if (!out.has(n)) out.set(n, { name: n });
  }
  return [...out.values()].slice(0, 12);
}

// A check with no finding behind it: is the code doing what the entry says? The proof step writes
// one test per statement of the entry, and each passes when the code agrees with it.
export const guardFinding = entry => ({ kind: 'meaning_check', plain: `Check whether the code does what \`${entry.name}\` is written to mean.`, number: entry.name, before: '', after: 'not known: the tests are to find out', proof: [] });
