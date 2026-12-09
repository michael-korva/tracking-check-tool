#!/usr/bin/env node
// Map: work out, from the code alone, everything a product measures and what is wrong with it today.
// Writes map.json (for agents), MAP.md (for people) and report.html. Read-only on the repository.
//
//   node map.mjs --repo=<dir> --model=<id> --price=<in,cached,out> --max-usd=4 [--out=<dir>] [--env=<file>]
//   node map.mjs --render=<dir>          (rebuild MAP.md and report.html from map.json)
//
// Steps: 1 find how events are sent  2 list every call site (plain search, no model)
//        3 describe each call site    4 merge by event  5 audit passes over the whole map
//        6 a second reader tries to knock every finding down  7 write the files
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { gitTools, runAgent, extractJson, eventNamesRead, gatewayKey } from './agent.mjs';
import { LEARN_PROMPT, findCallSites } from './memory.mjs';
import { TRACKING_SCOPE } from './one-pass.mjs';

const arg = (k, d) => {
  const a = process.argv.find(x => x.startsWith(`--${k}=`));
  return a ? a.slice(k.length + 3) : d;
};
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const md = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');

// ---------- rendering ----------
function render(dir) {
  const m = JSON.parse(fs.readFileSync(path.join(dir, 'map.json'), 'utf8'));
  const stands = m.findings.filter(f => f.second_look === 'stands');
  const unsure = m.findings.filter(f => f.second_look === 'unsure');
  const events = [...m.events].sort((a, b) => a.name.localeCompare(b.name));
  const where = e => [...new Set(e.senders.map(s => s.platform || 'unknown'))].join(', ');
  const lines = [];
  lines.push(`# What ${m.repo_name} measures`, '', `Worked out from the code on ${m.finished_at.slice(0, 10)}. ${events.length} events, ${m.call_sites} places that send them.`, '');
  for (const w of m.warnings || []) lines.push(`> **This map is incomplete.** ${w}`, '');
  lines.push('## How tracking works here', '', m.scope.summary || '', '');
  if (m.scope.not_analytics?.length) lines.push('**Not analytics here** (never reported): ' + m.scope.not_analytics.join('; '), '');
  lines.push(`## What is wrong today (${stands.length})`, '');
  for (const f of stands) lines.push(`- **${f.title}** ${f.detail || ''} _Where:_ ${(f.proof || []).map(p => `\`${p.file}:${p.line}\``).join(', ')}. _Fix:_ ${f.fix || 'n/a'}`);
  if (!stands.length) lines.push('Nothing survived the second look.');
  if (unsure.length) lines.push('', `## Could not be settled from the code (${unsure.length})`, '', ...unsure.map(f => `- ${f.title} (${f.second_why || ''})`));
  if (m.flows?.length) {
    lines.push('', '## Flows', '');
    for (const fl of m.flows) lines.push(`**${fl.name}**: ` + (fl.steps || []).map(s => `${s.action} → ${s.event ? '`' + s.event + '`' : '_not counted_'}`).join(' · '), '');
  }
  lines.push('', '## Every event', '', '| Event | What it means | Sent from | Reachable | Notes |', '|---|---|---|---|---|');
  for (const e of events) lines.push(`| \`${md(e.name)}\` | ${md(e.meaning)} | ${md(where(e))} (${e.senders.length}) | ${md(e.reachable)} | ${md([(e.read_by || []).length ? 'read by ' + [...new Set(e.read_by)].slice(0, 3).join(', ') : '', ...(e.problems || [])].filter(Boolean).join('; '))} |`);
  if (m.defined_not_sent?.length) lines.push('', '## In the event list, sent by nothing', '', m.defined_not_sent.map(n => '`' + n + '`').join(', '));
  fs.writeFileSync(path.join(dir, 'MAP.md'), lines.join('\n') + '\n');

  const card = f => `<article><h3>${esc(f.title)}</h3>${f.detail ? `<p>${esc(f.detail)}</p>` : ''}${f.fix ? `<p><b>Fix:</b> ${esc(f.fix)}</p>` : ''}${f.second_why ? `<p class="meta">Second reader: ${esc(f.second_why)}</p>` : ''}<p class="proof">${(f.proof || []).slice(0, 6).map(p => `<code>${esc(p.file)}:${esc(p.line)}</code>`).join(' ')}</p></article>`;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tracking map</title>
<style>
:root{--bg:#fff;--fg:#16181d;--mute:#5d6470;--line:#e3e6ea;--card:#f7f8fa;--hot:#b42318}
@media (prefers-color-scheme:dark){:root{--bg:#111316;--fg:#e9ebee;--mute:#9aa2ad;--line:#2a2e35;--card:#191c21;--hot:#ff8a7a}}
body{background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif;margin:0;padding:32px 16px}
main{max-width:900px;margin:0 auto} h1{font-size:28px;margin:0 0 4px} h2{font-size:19px;margin:36px 0 12px;border-top:1px solid var(--line);padding-top:20px} h3{font-size:17px;margin:0 0 6px}
.lede,.meta{color:var(--mute)} .meta{font-size:14px}
.nums{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:12px;margin:20px 0}
.nums div{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:14px} .nums b{display:block;font-size:30px;line-height:1.1} .nums .hot b{color:var(--hot)}
article{background:var(--card);border:1px solid var(--line);border-radius:10px;padding:16px;margin:0 0 12px} article p{margin:6px 0}
code{font:13px ui-monospace,Menlo,monospace;background:var(--bg);border:1px solid var(--line);border-radius:4px;padding:1px 4px;overflow-wrap:anywhere}
.scroll{overflow-x:auto} table{border-collapse:collapse;width:100%;font-size:14px} th,td{text-align:left;padding:6px 8px;border-bottom:1px solid var(--line);vertical-align:top}
</style></head><body><main>
<h1>What ${esc(m.repo_name)} measures</h1>
<p class="lede">Worked out from the code on ${esc(m.finished_at.slice(0, 10))}.</p>
${(m.warnings || []).map(w => `<article><h3>This map is incomplete</h3><p>${esc(w)}</p></article>`).join('')}
<div class="nums"><div class="hot"><b>${stands.length}</b>things wrong today</div><div><b>${events.length}</b>events</div><div><b>${m.call_sites}</b>places that send them</div><div><b>${(m.defined_not_sent || []).length}</b>listed but never sent</div></div>
<h2>What is wrong today</h2>${stands.map(card).join('') || '<p>Nothing survived the second look.</p>'}
${unsure.length ? `<h2>Could not be settled from the code (${unsure.length})</h2>${unsure.map(card).join('')}` : ''}
${m.flows?.length ? `<h2>Flows</h2>${m.flows.map(fl => `<p><b>${esc(fl.name)}</b><br>${(fl.steps || []).map(s => `${esc(s.action)} → ${s.event ? `<code>${esc(s.event)}</code>` : '<i>not counted</i>'}`).join(' · ')}</p>`).join('')}` : ''}
<h2>Every event</h2><div class="scroll"><table><tr><th>Event</th><th>What it means</th><th>Sent from</th><th>Reachable</th></tr>
${events.map(e => `<tr><td><code>${esc(e.name)}</code></td><td>${esc(e.meaning)}</td><td>${esc(where(e))} (${e.senders.length})</td><td>${esc(e.reachable)}</td></tr>`).join('')}</table></div>
<h2>How tracking works here</h2><p>${esc(m.scope.summary || '')}</p>
<p class="meta">This reads code only. It has not watched the app send anything. Every item gives the file and line to confirm. Model spend for this run: $${Number(m.usd).toFixed(2)} (${esc(m.model)}).</p>
</main></body></html>`;
  fs.writeFileSync(path.join(dir, 'report.html'), html);
  return { events: events.length, wrong_today: stands.length, unsure: unsure.length, defined_not_sent: (m.defined_not_sent || []).length };
}
if (arg('render')) {
  console.log(render(path.resolve(arg('render'))));
  process.exit(0);
}

// ---------- setup ----------
const repo = path.resolve(arg('repo', '.'));
const outDir = path.resolve(arg('out', './tracking-map'));
const model = arg('model');
const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
const maxUsd = +arg('max-usd', 'NaN');
if (!model || ![pi, pc, po, maxUsd].every(Number.isFinite)) {
  console.error('give --model, --price=in,cached,out (USD per 1M tokens) and --max-usd');
  process.exit(2);
}
const price = { in: pi, cached: pc, out: po };
const envFile = arg('env');
const key = gatewayKey(envFile);
if (!key) {
  console.error('no AI_GATEWAY_API_KEY (set it, or pass --env=<file>)');
  process.exit(2);
}
const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
const head = git(['rev-parse', 'HEAD']).trim();
const tools = gitTools({ repo, sides: { head } });
const SYSTEM = 'You are a careful code reviewer with three read-only tools (side "head"). Open the code before you state anything about it. When you are done, reply with only the JSON asked for and no tool call.';
let spent = 0;
const over = () => spent >= maxUsd;
const ask = async (prompt, cap = 0.6, useTools = true) => {
  if (over()) return null;
  const r = await runAgent({ key, model, price, system: SYSTEM, prompt, tools: useTools ? tools : undefined, maxUsd: cap, maxSteps: useTools ? 60 : 1 });
  spent += r.usd;
  return extractJson(r.text || '');
};
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < items.length && !over()) {
      const item = items[i++];
      try {
        await fn(item);
      } catch (e) {
        console.error('step failed:', String(e.message).slice(0, 200));
      }
    }
  }));
}
fs.mkdirSync(outDir, { recursive: true });
const log = s => console.error(`${s} ($${spent.toFixed(2)} so far)`);

// ---------- 1. how are events sent here ----------
const scope = (await ask(LEARN_PROMPT, 0.8)) || { summary: '', senders: [], event_list_files: [], not_analytics: [] };
log(`1. found ${scope.senders.length} ways events are sent`);

// ---------- 2. every call site, by plain search ----------
const found = findCallSites({ repo, rev: head, senders: scope.senders });
const all = found.sites;
const warnings = found.warnings;
log(`2. ${all.length} call sites in ${new Set(all.map(s => s.file)).size} files`);

// ---------- 3. describe every call site, a batch of files at a time ----------
const batches = [];
let cur = [];
let lastFile = '';
for (const s of all) {
  if (cur.length >= 22 && s.file !== lastFile) {
    batches.push(cur);
    cur = [];
  }
  cur.push(s);
  lastFile = s.file;
}
if (cur.length) batches.push(cur);
const rows = [];
await pool(batches, +arg('concurrency', '4'), async batch => {
  const j = await ask(`Below are places in this codebase that send tracking (analytics events, A/B test records or error reports). For each one, open the file and work out what it records. Follow constants to the real event name. Read enough of the surrounding code to say what the person or system did to cause it.

How tracking works here: ${scope.summary}

Call sites:
${batch.map((s, i) => `${i}. ${s.file}:${s.line}  ${s.text}`).join('\n')}

For "reachable": is this code on a path a user (or a real server trigger) can reach today? Say "yes" only if you traced an importer, route or navigator entry; "no" if nothing imports the file or the branch can never run; otherwise "unknown".

For "problems": only things you can see in the code that make a number wrong. Use these exact labels and nothing else: "fires more than once per action", "fires on render or per list item", "counted before the action succeeds", "counted when the action failed or was cancelled", "property reads something that is always the same or does not exist", "name does not match what is counted", "unreachable code". Use "counted before the action succeeds" only when the action is a request to a server or database that can fail and the event is sent before the answer; never for copying to the clipboard, opening a panel or any other local action. Leave the list empty when there is nothing; most call sites are fine.

Reply with only this JSON:
{"rows": [{"i": 0, "events": ["event_name"], "meaning": "what the person or system did, 12 words at most, plain words", "moment": "on tap | after the server confirms | on screen shown | on a timer | server-side | other", "properties": ["name: where the value comes from"], "conditions": "flag, platform or sign-in condition in front of it, or empty", "reachable": "yes | no | unknown", "why_reachable": "the importer or route you traced, as path:line", "problems": []}]}`, 0.5);
  for (const r of j?.rows || []) {
    const s = batch[r.i];
    if (s) rows.push({ ...s, ...r });
  }
});
log(`3. described ${rows.length} of ${all.length} call sites`);

// ---------- 4. merge by event ----------
const byName = new Map();
for (const r of rows) {
  for (const name of r.events || []) {
    if (!name || typeof name !== 'string') continue;
    if (!byName.has(name)) byName.set(name, { name, meanings: [], senders: [], problems: new Set() });
    const e = byName.get(name);
    e.meanings.push(r.meaning);
    e.senders.push({ platform: r.platform, file: r.file, line: r.line, moment: r.moment, reachable: r.reachable, why_reachable: r.why_reachable, conditions: r.conditions, properties: r.properties });
    for (const p of r.problems || []) e.problems.add(`${p} (${r.file}:${r.line})`);
  }
}
const events = [...byName.values()].map(e => {
  const reach = e.senders.map(s => s.reachable);
  return { name: e.name, meaning: e.meanings[0] || '', other_meanings: [...new Set(e.meanings.slice(1))].filter(x => x && x !== e.meanings[0]).slice(0, 4), senders: e.senders, problems: [...e.problems], reachable: reach.includes('yes') ? 'yes' : reach.every(r => r === 'no') ? 'no' : 'unknown' };
});
let definedNotSent = [];
if (scope.event_list_files?.length) {
  const j = await ask(`These files define this codebase's list of product-analytics event names: ${scope.event_list_files.join(', ')}. Read them and list every event name string they define.

Reply with only this JSON: {"names": ["event_name"]}`, 0.4);
  definedNotSent = (j?.names || []).filter(n => !byName.has(n));
}
// Self-check 2: if the project keeps a list of event names and most of them have no sender, the map
// is incomplete, not the product. Say so loudly instead of reporting hundreds of "never sent" events.
if (scope.event_list_files?.length && definedNotSent.length > events.length) warnings.push(`${definedNotSent.length} event names are defined but only ${events.length} were found being sent. That is more likely a gap in this map than in the product. Treat everything below as partial.`);
for (const w of warnings) console.error(`WARNING: ${w}`);
log(`4. ${events.length} events, ${definedNotSent.length} listed but with no sender found`);

// ---------- 4b. who reads each event ----------
// Queries, dashboards kept as code and admin pages that read events back out of the analytics
// store. An event that something reads matters more; a reader of an event nothing sends is
// a chart that is flat and nobody has noticed. Plain search, no model.
const NOT_READER = /(^|\/)(__tests__|__mocks__|node_modules|dist|build|\.next)\/|\.(test|spec)\.[a-z]+$|\.(md|mdx|lock|snap|svg|png)$/i;
let readerFiles = [];
try {
  readerFiles = git(['grep', '-l', '-I', '-F', '-e', 'FROM events', '-e', 'from events', '-e', 'HogQL', '-e', 'hogql', '-e', "event = '", '-e', 'event IN (', '-e', 'event in (', head])
    .split('\n').map(l => l.replace(/^[0-9a-f]+:/, '')).filter(f => f && !NOT_READER.test(f)).slice(0, 120);
} catch {
  readerFiles = [];
}
const readers = [];
const sentNames = new Set(events.map(e => e.name));
const eventByName = new Map(events.map(e => [e.name, e]));
const orphanReads = new Map();
for (const file of readerFiles) {
  let text = '';
  try {
    text = git(['show', `${head}:${file}`]);
  } catch {
    continue;
  }
  const names = eventNamesRead(text);
  if (!names.length) continue;
  readers.push({ file, events: names });
  const lineOf = n => text.split('\n').findIndex(l => l.includes(n)) + 1;
  for (const n of names) {
    if (sentNames.has(n)) {
      const e = eventByName.get(n);
      (e.read_by = e.read_by || []).push(file);
    } else if (!n.startsWith('$')) {
      if (!orphanReads.has(n)) orphanReads.set(n, []);
      orphanReads.get(n).push({ file, line: lineOf(n) });
    }
  }
}
log(`4b. ${readers.length} files read events back; ${events.filter(e => e.read_by).length} events are read by something; ${orphanReads.size} names are read but no sender was found`);

// ---------- 5. audit passes over the whole map ----------
const digest = events.map(e => `${e.name} | ${e.meaning} | ${[...new Set(e.senders.map(s => s.platform))].join('+')} | ${e.senders.slice(0, 3).map(s => `${s.file}:${s.line} ${s.moment}`).join(' ; ')}${e.other_meanings.length ? ' | ALSO MEANS: ' + e.other_meanings.join(' / ') : ''}`).join('\n').slice(0, 60000);
const FINDING = `{"findings": [{"title": "one sentence a non-engineer can read: which number is wrong and how", "detail": "two or three sentences: what a person does, what is recorded, why that is wrong", "class": "a few words", "proof": [{"file": "path", "line": 0}], "fix": "one or two lines"}]}`;
const RULES = `Rules: open the code on both ends (the action and the send) before you claim anything. Report only things that make a number wrong for someone reading a chart: not style, not missing tests, not events you would add. Before reporting anything about a screen, prove a user can reach it. Eight findings at most; fewer is fine; none is fine.`;
const passes = [
  ['identity and start-up', `Audit identity and start-up. On every sign-up, sign-in and sign-out path on every platform: is the person identified, is the identity reset on sign-out, is anonymous activity linked to the account, and do all platforms use the same person id? How does the library start, what happens to events sent before it is ready or before consent, and does any helper swallow failures silently?`],
  ['sign-up and core flows', `Audit the main flows end to end: sign-up, sign-in, onboarding, and the two or three core actions of this product (work out what they are from the events). For each flow, walk the live screens and forms as a user would, and for every step say which event is sent. Report steps that send nothing while an event for them exists, steps counted twice, and events whose only senders sit on forms or screens that nothing renders any more.`],
  ['same name, different meaning', `Audit consistency. Look for one event name sent from places that mean different things (the lines marked ALSO MEANS are leads), the same action counted under different names on different platforms, an action that exists on two platforms and is counted on only one, and properties with the same name that carry different things.`],
  ['experiments and switches', `Audit experiments and feature switches: every A/B test or flag that changes what users see. For each: is every group, including control, counted as exposed on the same terms; is exposure recorded when the person actually sees the variant; do the goal events work? Also report events that exist only behind a switch that is off. If there are no experiments, return an empty list.`],
];
const findings = [];
for (const [name, at] of orphanReads) findings.push({ title: `A query reads "${name}", and no code was found that sends it`, detail: `Read in ${at.length} place${at.length === 1 ? '' : 's'}. If nothing sends it, every number built on it is flat. It may be sent by code outside this repository or under a name built at run time; check before trusting this.`, class: 'read but not sent', proof: at.slice(0, 4), fix: '', pass: 'readers' });
await pool(passes, 4, async ([label, task]) => {
  const j = await ask(`${task}

How tracking works here: ${scope.summary}

Every event found, one per line (name | meaning | platforms | first senders):
${digest}

${definedNotSent.length ? `In the event list but with no sender found: ${definedNotSent.join(', ')}\n\n` : ''}${RULES}

Reply with only this JSON:
${FINDING}`, 0.9);
  for (const f of j?.findings || []) findings.push({ ...f, pass: label });
});
// problems seen while describing call sites become findings too
// One finding per event and kind of problem, however many call sites show it. These go after the
// audit findings so that a tight budget is spent on the audit findings first.
for (const e of events) {
  const kinds = new Map();
  for (const p of e.problems) {
    const label = p.replace(/ \(.*\)$/, '');
    const at = p.match(/\((.+):(\d+)\)$/);
    if (!kinds.has(label)) kinds.set(label, []);
    if (at) kinds.get(label).push({ file: at[1], line: +at[2] });
  }
  for (const [label, proof] of kinds) findings.push({ title: `${e.name}: ${label}`, detail: `Seen while reading ${proof.length} call site${proof.length === 1 ? '' : 's'}. The event means: ${e.meaning}.`, class: 'call site', proof: proof.slice(0, 4), fix: '', pass: 'call sites' });
}
log(`5. ${findings.length} findings before the second look`);

// Flows come before the second look: they are cheap, and the map is not complete without them.
const flowsJ = await ask(`From the events below, name the three to six main user flows of this product (for example sign-up, onboarding, the core action, sharing, paying) and list their steps in order, each with the event that counts it, or null if the step sends nothing. Use only what the code shows; open files when the order is unclear.

${digest}

Reply with only this JSON: {"flows": [{"name": "Sign-up", "steps": [{"action": "plain words", "event": "event_name or null"}]}]}`, 0.6);

// ---------- 6. second reader tries to knock each one down ----------
// Only the sharpest few get it (--second-look, default 12): the Day-1 report shows ten, and a second
// look on every raw finding is where the budget went. The rest stay in map.json, unranked noise.
const { rankFindings, coreEvents, writeAudit } = await import('./audit.mjs');
const coreNames = new Set(coreEvents({ events, flows: flowsJ?.flows || [] }).map(e => e.name));
const ranked = rankFindings(findings, { core: coreNames });
findings.splice(0, findings.length, ...ranked);
const toLook = ranked.filter(f => f.score > 0).slice(0, +arg('second-look', '12'));
await pool(toLook, 4, async f => {
  const j = await ask(`A reviewer says the following is wrong with this codebase's product analytics. Your only job is to try to knock it down. Open the files.

Finding:
${JSON.stringify(f, null, 1)}

How tracking works here: ${scope.summary}

Check, in this order: (1) Is the code they point to reachable by a real user or trigger today? Trace an importer or route. (2) Is the claim true as stated, or is the event sent somewhere else they missed (search for the event name and for other senders)? (3) Is it about tracking at all? ${TRACKING_SCOPE} (4) Is the behaviour clearly deliberate (a comment, a test, or the design says so)? (5) Is the title broader than the proof? Check whether another event already records the same thing (for example a product-specific event that covers what a generic one does not). If the core holds but the title overstates it, the result is still "stands", and you must give a corrected title that says exactly what is and is not affected, including what is still counted.

Reply with only this JSON:
{"result": "stands" | "wrong" | "unreachable" | "deliberate" | "not_analytics" | "unsure", "why": "two sentences a non-engineer can read", "narrowed_title": "only if the original title overstated: the precise version, else empty", "still_counted": "what related thing is still recorded, or empty", "proof": [{"file": "path", "line": 0}]}`, 0.4);
  f.second_look = j?.result || 'unsure';
  f.second_why = j?.why || '';
  if (j?.narrowed_title && f.second_look === 'stands') {
    f.title_as_first_written = f.title;
    f.title = j.narrowed_title;
  }
  if (j?.still_counted) f.detail = `${f.detail || ''} Still counted: ${j.still_counted}`.trim();
  if (j?.proof?.length && f.second_look === 'stands') f.proof = [...(f.proof || []), ...j.proof].slice(0, 8);
});
log(`6. ${findings.filter(f => f.second_look === 'stands').length} findings stand`);

// ---------- 7. write ----------
fs.writeFileSync(path.join(outDir, 'map.json'), JSON.stringify({ repo_name: path.basename(repo), head, model, usd: +spent.toFixed(4), finished_at: new Date().toISOString(), call_sites: all.length, warnings, scope, readers, events, defined_not_sent: definedNotSent, flows: flowsJ?.flows || [], findings }, null, 1));
if (over()) console.error(`stopped early: spend cap of $${maxUsd} reached`);
// the two layers of the source of truth, and the short report
const audit = writeAudit(JSON.parse(fs.readFileSync(path.join(outDir, 'map.json'), 'utf8')), outDir);
console.error(JSON.stringify({ ...render(outDir), audit, usd: +spent.toFixed(2), out: outDir }));
