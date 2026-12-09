// The Day-1 audit, from a map of the whole codebase (cli/map.mjs): plain code, no model.
// Three things a team gets, and nothing more:
//   tracking/inventory.json  every event, where it is sent and what it carries; written by code,
//                            never edited by hand, rebuilt on every run
//   tracking/definitions.md  only the numbers the team relies on (the main flows and any A/B
//                            test), 15 to 30 of them, as draft entries the team accepts by merging
//   AUDIT.md                 the few sharpest problems, ranked, never a list of a hundred
import fs from 'node:fs';
import path from 'node:path';
import { HEADER, renderDefinitions } from './definitions.mjs';
import { draftGuide } from './guide.mjs';

const one = t => String(t ?? '').replace(/\s+/g, ' ').trim();

// How much a finding would mislead a chart, from its kind. Structural breaks first; things that
// depend on what the team meant are questions, not bugs, and never lead the report.
const KINDS = [
  [/fires more than once|counted twice|double|overcount|inflated/i, 9, 'counted twice'],
  [/counted when the action failed|failed .*counted|counts? include failed|includes? failed|false success|failed attempts counted as success|failed actions counted|swallow/i, 9, 'failures counted as success'],
  [/missing event|missing action|never sent|not counted|misses|silent event loss|delivery loss|undercount/i, 8, 'missing'],
  [/exposure|one-sided goal|unequal|mixed goal|experiment|variant/i, 8, 'A/B test'],
  [/identity|attribution|account/i, 6, 'who it is counted for'],
  [/mixed (event )?meanings|mixed actions|mixed outcomes|same name/i, 6, 'one name, two meanings'],
  [/fires on render|per list item|screen load counted as action/i, 6, 'fires without the action'],
  [/property|misleading property|always the same/i, 4, 'wrong detail'],
  [/unreachable/i, 3, 'cannot run'],
  [/name does not match/i, 2, 'name question'],
  [/counted before the action succeeds|premature/i, 2, 'counted before success'],
];
// A tap, press or request that is recorded on the tap is how most apps count it on purpose
// (a like, a follow, opening a menu). Calling that a bug is noise.
const ATTEMPT = /\b(request(ed)?|attempt(ed)?|tap(ped)?|press(ed)?|click(ed)?|like|unlike|follow|unfollow|opened?|toggle)\b/i;

export function kindOf(f) {
  const text = `${f.title} ${f.class}`;
  for (const [re, weight, label] of KINDS) if (re.test(text)) return { weight, label };
  return { weight: 3, label: 'other' };
}

export function rankFindings(findings, { core = new Set() } = {}) {
  return (findings || [])
    .map(f => {
      const k = kindOf(f);
      const name = one(String(f.title || '').split(':')[0]);
      const routine = k.label === 'counted before success' && ATTEMPT.test(`${f.title} ${f.detail}`);
      let score = k.weight + (core.has(name) ? 3 : 0) + (f.class && f.class !== 'call site' ? 1 : 0);
      if (f.second_look && !['stands', 'unsure'].includes(f.second_look)) score = -1;
      return { ...f, kind: k.label, routine, score: routine ? 0 : score, event: name };
    })
    .sort((a, b) => b.score - a.score);
}

// The numbers a team relies on: the events in its main flows and its A/B tests, then the most
// widely sent of the rest, up to max.
export function coreEvents(map, max = 30) {
  const events = map.events || [];
  const names = new Set();
  for (const fl of map.flows || []) for (const s of fl.steps || []) if (s.event) names.add(s.event);
  for (const e of events) if (/experiment|exposure|variant|ab_?test/i.test(`${e.name} ${e.meaning}`)) names.add(e.name);
  const byReach = [...events].sort((a, b) => (b.senders?.length || 0) - (a.senders?.length || 0));
  for (const e of byReach) {
    if (names.size >= max) break;
    if (/sign.?up|onboard|purchase|checkout|subscri|creat|sent|send|share|invite|complet/i.test(`${e.name} ${e.meaning}`)) names.add(e.name);
  }
  return events.filter(e => names.has(e.name)).slice(0, max);
}

export function writeAudit(map, outDir, { top = 10, core = 30 } = {}) {
  const events = map.events || [];
  const coreList = coreEvents(map, core);
  const coreNames = new Set(coreList.map(e => e.name));
  const ranked = rankFindings(map.findings, { core: coreNames });
  const places = f => new Set((f.proof || []).map(p => String(p.file)));
  const words = f => new Set(one(f.title).toLowerCase().split(/[^a-z]+/).filter(w => w.length > 3));
  const overlap = (a, b) => { const x = words(a), y = words(b); return [...x].filter(w => y.has(w)).length / Math.max(1, Math.min(x.size, y.size)); };
  const shared = (a, b) => [...places(a)].filter(x => places(b).has(x)).length;
  const same = (a, b) => (a.kind === b.kind && (shared(a, b) >= 2 || (shared(a, b) >= 1 && overlap(a, b) >= 0.4))) || (shared(a, b) >= 1 && overlap(a, b) >= 0.5);
  const pick = list => list.reduce((kept, f) => (kept.some(k => same(k, f)) ? kept : [...kept, f]), []);
  // no more than two of one kind, so ten items are ten different things to look at
  // only the repetitive, usually-intended kinds are capped at two; distinct structural bugs are never pushed out
  const CAPPED = new Set(['counted before success', 'name question', 'wrong detail', 'cannot run']);
  const varied = list => { const n = {}; return list.filter(f => !CAPPED.has(f.kind) || (n[f.kind] = (n[f.kind] || 0) + 1) <= 2); };
  const shown = varied(pick(ranked.filter(f => f.score > 0 && f.second_look === 'stands'))).slice(0, top);
  const unchecked = varied(pick(ranked.filter(f => f.score > 0 && !f.second_look && !shown.some(s => same(s, f))))).slice(0, Math.max(0, top - shown.length));
  const questions = ranked.filter(f => f.routine || ['name question', 'counted before success'].includes(f.kind)).length;
  fs.mkdirSync(path.join(outDir, 'tracking'), { recursive: true });
  const inventory = events.map(e => ({ name: e.name, meaning: e.meaning, other_meanings: e.other_meanings || [], sent_from: (e.senders || []).map(s => `${s.file}:${s.line}`), properties: [...new Set((e.senders || []).flatMap(s => { const p = s.properties || s.props || s.fields || []; return Array.isArray(p) ? p.map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean) : Object.keys(p); }))], core: coreNames.has(e.name) }));
  fs.writeFileSync(path.join(outDir, 'tracking', 'inventory.json'), JSON.stringify({ note: 'Written by the tracking check from the code. Do not edit by hand: it is rebuilt on every run.', events: inventory }, null, 1));
  const propsOf = e => [...new Set((e.senders || []).flatMap(s => { const p = s.properties || s.props || s.fields || []; return Array.isArray(p) ? p.map(x => (typeof x === 'string' ? x : x?.name)).filter(Boolean) : Object.keys(p); }))];
  const fieldsOf = e => Object.fromEntries(propsOf(e).map(p => { const m = /^\s*([\w.$-]+)\s*:\s*(.*)$/.exec(p); return m ? [m[1], one(m[2])] : [one(p), '']; }).filter(([k]) => k));
  const meaningOf = e => { const others = (e.other_meanings || []).map(x => one(typeof x === 'string' ? x : x?.meaning)).filter(Boolean).filter(x => x !== one(e.meaning)); return others.length ? `${one(e.meaning)} Also sent when: ${others.join('; ')}.` : one(e.meaning); };
  const entries = new Map(coreList.map(e => [e.name, { name: e.name, status: 'draft', counts: meaningOf(e), once_per: '', sent_from: [...new Set((e.senders || []).map(s => s.file))].join(', '), fields: fieldsOf(e), examples: [], rests_on: 'what the code is seen to do; drafted by the tracking check, confirmed by nobody', decided: '', checked_by: '', feeds: '', question: one((e.problems || [])[0]?.title || ''), unstated: '', other: [] }]));
  fs.writeFileSync(path.join(outDir, 'tracking', 'definitions.md'), entries.size ? renderDefinitions(entries) : HEADER);
  fs.writeFileSync(path.join(outDir, 'tracking', 'guide.md'), draftGuide(map));
  // A headline without its defensive tail, and the detail in whole sentences without the mapper's
  // own scaffolding ("Seen while reading 1 call site. The event means: ...", "Still counted: ...").
  const headline = f => one(String(f.title || '').split(/;\s/)[0]).replace(/\.$/, '');
  const sentences = t => (one(t).match(/[^.!?]+[.!?]+(\s|$)/g) || [one(t)]).map(one);
  const body = f => {
    const keep = sentences(f.detail).filter(x => !/^Seen while reading \d+ call sites?\./i.test(x) && !/^The event means:/i.test(x) && !/^Still counted:/i.test(x));
    let out = '';
    for (const x of keep) if ((out + ' ' + x).length <= 420 || !out) out = one(`${out} ${x}`);
    if (out) return out;
    const meant = /The event means:\s*(.+?)\.?(\s+Still counted:|$)/.exec(one(f.detail));
    return meant ? `It is meant to count: ${one(meant[1]).replace(/\.+$/, '')}.` : '';
  };
  const line = f => `- **${headline(f)}**${f.second_look === 'stands' ? '' : ' (not yet checked a second time)'}\n  ${body(f)}\n  Where: ${(f.proof || []).slice(0, 3).map(p => `\`${p.file}:${p.line}\``).join(', ')}`;
  const report = [
    `# Tracking audit`,
    ``,
    `${events.length} events found, sent from ${events.reduce((n, e) => n + (e.senders?.length || 0), 0)} places. The full list is in \`tracking/inventory.json\`. The ${coreList.length} that look like the numbers this product relies on are drafted in \`tracking/definitions.md\`: correct them and merge to accept them.`,
    ``,
    `## The ${shown.length + unchecked.length} sharpest problems`,
    ...shown.map(line),
    ...unchecked.map(line),
    ``,
    `Every event, where it is sent and what it carries: \`tracking/inventory.json\`. ${Math.max(0, ranked.length - shown.length - unchecked.length)} other suspected problems are not shown here; ${questions} of them are questions about what was meant (an event recorded on the tap rather than on success, a name that reads differently from what it counts). All of them are in \`.tracking-check/map.json\`.`,
  ].join('\n');
  fs.writeFileSync(path.join(outDir, 'AUDIT.md'), `${report}\n`);
  return { events: events.length, core: coreList.length, shown: shown.length, unchecked: unchecked.length, rest: ranked.length - shown.length - unchecked.length, questions };
}
