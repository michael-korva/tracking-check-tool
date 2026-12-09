// What the tool remembers about a repository, so that a pull-request check reads only the change
// and looks the rest up.
//
// Learned once with a model (cheap): which functions send events here, which functions read an
// A/B test or a flag. Everything after that is plain search with no model: every call site of
// those functions, and "where else is this name sent or read?".
//
//   node memory.mjs learn --repo=<dir> [--rev=HEAD] --model=<id> --price=<in,cached,out> --out=<memory.json> [--env=<file>]
//   node memory.mjs where --repo=<dir> [--rev=HEAD] --memory=<memory.json> --name=<event, property or flag name>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { execFileSync } from 'node:child_process';
import { gitTools, runAgent, extractJson, gatewayKey } from './agent.mjs';
import { TRACKING_SCOPE } from './one-pass.mjs';

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
export const NOT_CODE = /(^|\/)(__tests__|__mocks__|__snapshots__|tests?|e2e|fixtures|node_modules|dist|build|\.next|vendor)\/|\.(test|spec|stories)\.[a-z]+$|_test\.(go|py)$|(^|\/)test_[^/]+\.py$|\.(md|mdx|json|lock|snap|svg|png)$/i;

// The scope is the pull-request check's own (one-pass.mjs TRACKING_SCOPE), word for word: what this
// read lists as helpers goes into tracking/guide.md, which every check then follows.
export const LEARN_PROMPT = `Work out how this codebase records tracking. ${TRACKING_SCOPE} If the product is itself an analytics or data tool, its own features are not tracking either.

Find every function or call that sends such an event or report: SDK calls (PostHog, Amplitude, Mixpanel, Segment, Sentry and the like), the project's own wrappers and helpers (including thin wrappers around other wrappers), and server-side senders. For each give a search pattern that a plain text search can use to find every call site.

Also find how this codebase reads A/B tests and feature flags (which function or hook returns the variant a person is in, or whether a flag is on), and how it records that a person was shown a test (the exposure).

Reply with only this JSON:
{"summary": "5 sentences at most, plain words: which tool, which functions send events, where names are defined, how the library starts, anything unusual such as automatic click capture being on or off",
 "senders": [{"name": "trackEvent", "platform": "web | mobile | server | shared", "defined_in": "path:line", "search": "a JavaScript regular expression matching a call, for example \\\\btrackEvent\\\\( (no POSIX classes such as [[:alnum:]])", "name_argument": "how the event name is given, for example first argument, a constant from EVENTS"}],
 "flag_readers": [{"name": "useFeatureFlagVariantKey", "platform": "web | mobile | server | shared", "defined_in": "path:line", "search": "a JavaScript regular expression matching a call"}],
 "exposure": "one or two sentences: how exposure to an A/B test is recorded here (which event or helper, and when), or empty if the code has no A/B tests",
 "event_list_files": ["files that define the list of event names, if any"],
 "not_analytics": ["short phrases naming what looks like counting here but is left out: infrastructure and server performance metrics, traces and spans, plain debug logs, billing meters that record no product action or conversion, and an analytics product's own features; never error or crash reports"]}`;

// Every call site of the given functions at one revision, by plain search. No model.
export function findCallSites({ repo, rev, senders, kind = 'sends', files = null }) {
  const sites = new Map();
  if (files && !files.length) return { sites: [], warnings: [], silent: [] };
  // git's own regular expressions differ between machines (some ignore \b and match nothing),
  // so git only finds lines containing a plain anchor word and each pattern is applied here.
  // One search for all the anchors at once: a pass over a large repository is slow.
  const prepared = [];
  for (const s of senders || []) {
    const anchor = (String(s.search).replace(/\\[bBdDsSwW]/g, ' ').match(/[A-Za-z_]{3,}/g) || []).sort((a, b) => b.length - a.length)[0];
    if (!anchor) continue;
    let pattern = null;
    try {
      pattern = new RegExp(toJsPattern(s.search));
    } catch {
      pattern = null; // unreadable pattern: fall back to the anchor word followed by "("
    }
    prepared.push({ s, anchor, pattern, defFile: String(s.defined_in || '').split(':')[0] });
  }
  let out = '';
  if (prepared.length) {
    try {
      out = git(repo, ['grep', '-n', '-I', '-F', ...[...new Set(prepared.map(p => p.anchor))].flatMap(a => ['-e', a]), rev, ...(files ? ['--', ...files.map(f => `:(literal)${f}`)] : [])]);
    } catch {
      out = ''; // no line contains any anchor
    }
  }
  for (const line of out.split('\n')) {
    const m = line.match(/^[^:]+:(.+?):(\d+):(.*)$/);
    if (!m || NOT_CODE.test(m[1])) continue;
    if (/^\s*(\/\/|\*|\/\*|#)/.test(m[3]) || /^\s*import\b/.test(m[3])) continue; // comments and imports
    for (const { s, anchor, pattern, defFile } of prepared) {
      if (!m[3].includes(anchor)) continue;
      if (pattern ? !pattern.test(m[3]) : !m[3].includes(anchor + '(')) continue;
      if (m[1] === defFile && /function |const \w+ = |export |=>|^\s*def /.test(m[3]) && !/\(\s*['"`]/.test(m[3])) continue; // the helper's own definition
      const k = `${m[1]}:${m[2]}`;
      if (!sites.has(k)) sites.set(k, { file: m[1], line: +m[2], text: m[3].trim().slice(0, 200), sender: s.name, platform: s.platform, kind });
      break;
    }
  }
  const all = [...sites.values()].sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  if (files) return { sites: all, warnings: [], silent: [] }; // a partial search says nothing about which senders are unused
  for (const s of senders || []) s.matches = all.filter(x => x.sender === s.name).length;
  const silent = (senders || []).filter(s => s.matches === 0).map(s => s.name);
  const warnings = [];
  // Self-check: a function the code is said to use, with no call site found, means the search is wrong.
  if (senders?.length && silent.length > senders.length / 2) warnings.push(`No call site was found for ${silent.length} of the ${senders.length} functions (${silent.slice(0, 6).join(', ')}). The search is probably missing most of the code.`);
  return { sites: all, warnings, silent };
}

// Models sometimes write POSIX character classes, which JavaScript reads as something else and
// then silently matches nothing. Translate the common ones.
const POSIX = { alnum: 'A-Za-z0-9', alpha: 'A-Za-z', digit: '0-9', upper: 'A-Z', lower: 'a-z', space: '\\s', word: '\\w', punct: '!-\\/:-@\\[-`{-~' };
export const toJsPattern = src => String(src).replace(/\[:(\w+):\]/g, (m, name) => POSIX[name] ?? m);
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isIdent = s => /^[A-Za-z_$][\w$]*$/.test(s);
const GENERIC = new Set(['event', 'events', 'name', 'type', 'action', 'value', 'label', 'category', 'properties', 'props', 'track', 'click', 'view', 'source', 'origin', 'true', 'false', 'null', 'undefined', 'default', 'control', 'test', 'error', 'success']);

// Call sites looked up file by file and remembered, so a check only searches the files it needs.
// Listing every call site of a large repository up front takes minutes when a sender has a common
// name (add, send, report): that made the lookup unusable on a 32,000-file codebase.
export function lazySites({ repo, rev, memory }) {
  const cache = new Map();
  return files => {
    const all = [...new Set(files)];
    const want = all.filter(f => !cache.has(f));
    for (let at = 0; at < want.length; at += 200) {
      const part = want.slice(at, at + 200);
      for (const f of part) cache.set(f, []);
      const found = [...findCallSites({ repo, rev, senders: memory.senders, kind: 'sends', files: part }).sites, ...findCallSites({ repo, rev, senders: memory.flag_readers, kind: 'reads_flag', files: part }).sites];
      for (const x of found) cache.get(x.file)?.push(x);
    }
    return all.flatMap(f => cache.get(f) || []);
  };
}

// Every place each name (an event, a property key, a flag key) appears in code at one revision, and
// what kind of place it is: inside a call that sends an event, inside a call that reads a flag,
// where it is defined, or a plain mention. One step of indirection is followed: if the name is the
// value of a constant, the constant's uses are found too. No model. All names go in one search.
// Give either `sites` (every call site, already listed) or `sitesOf` (a lookup by file, see lazySites).
const MAX_FILES = 300;
export function whereElseMany({ repo, rev, names, sites = [], sitesOf = null }) {
  const grep = words => {
    if (!words.length) return [];
    let out = '';
    try {
      out = git(repo, ['grep', '-n', '-I', '-F', ...words.flatMap(w => ['-e', w]), rev]);
    } catch {
      return [];
    }
    const hits = [];
    for (const raw of out.split('\n')) {
      const m = raw.match(/^[^:]+:(.+?):(\d+):(.*)$/);
      if (!m || NOT_CODE.test(m[1]) || /^\s*(\/\/|\*|\/\*|#)/.test(m[3])) continue;
      hits.push({ file: m[1], line: +m[2], text: m[3] });
    }
    return hits;
  };
  const want = [...new Set(names)];
  const hits = new Map(want.map(n => [n, new Map()]));
  const constants = new Map(); // constant name -> the event or flag name it holds
  const matchers = want.map(name => ({ name, asString: new RegExp(`['"\`]${esc(name)}['"\`]`), asToken: isIdent(name) ? new RegExp(`(^|[^\\w$])${esc(name)}($|[^\\w$])`) : null, constant: new RegExp(`([A-Za-z_$][\\w$]*)\\s*[:=]\\s*['"\`]${esc(name)}['"\`]`) }));
  for (const h of grep(want)) {
    for (const m of matchers) {
      if (!h.text.includes(m.name)) continue;
      if (!m.asString.test(h.text) && !(m.asToken && m.asToken.test(h.text))) continue;
      hits.get(m.name).set(`${h.file}:${h.line}`, h);
      const c = h.text.match(m.constant);
      if (c && c[1].length >= 5 && !GENERIC.has(c[1].toLowerCase()) && !constants.has(c[1]) && [...constants.values()].filter(n => n === m.name).length < 3) constants.set(c[1], m.name);
    }
  }
  const tokens = [...constants].map(([ident, name]) => ({ ident, name, token: new RegExp(`(^|[^\\w$])${esc(ident)}($|[^\\w$])`) }));
  for (const h of grep(tokens.map(t => t.ident))) {
    if (/^\s*import\b/.test(h.text)) continue;
    for (const t of tokens) {
      const k = `${h.file}:${h.line}`;
      if (t.token.test(h.text) && !hits.get(t.name).has(k)) hits.get(t.name).set(k, { ...h, via: t.ident });
    }
  }
  const files = [...new Set([...hits.values()].flatMap(rows => [...rows.values()].map(h => h.file)))];
  const byFile = new Map();
  for (const s of sitesOf ? sitesOf(files.slice(0, MAX_FILES)) : sites) {
    if (!byFile.has(s.file)) byFile.set(s.file, []);
    byFile.get(s.file).push(s);
  }
  const order = { sends: 0, reads_flag: 1, defines: 2, mentions: 3 };
  const out = new Map();
  for (const [name, rows] of hits) {
    const defines = new RegExp(`^\\s*(export\\s+)?(const|let|var|static|readonly|final)?\\s*[\\w$.'"\\[\\]]+\\s*[:=]\\s*['"\`]${esc(name)}['"\`]`);
    const classify = h => {
      // A call's arguments usually sit on the call's own line or the few lines after it.
      const near = (byFile.get(h.file) || []).filter(s => h.line >= s.line && h.line <= s.line + 12).sort((a, b) => b.line - a.line)[0];
      return { file: h.file, line: h.line, text: h.text.trim().slice(0, 180), kind: near ? near.kind : defines.test(h.text) ? 'defines' : 'mentions', via: h.via || undefined, sender: near?.sender };
    };
    out.set(name, [...rows.values()].map(classify).sort((a, b) => order[a.kind] - order[b.kind] || a.file.localeCompare(b.file) || a.line - b.line));
  }
  return out;
}
export const whereElse = ({ name, ...rest }) => whereElseMany({ ...rest, names: [name] }).get(name) || [];

const KIND = { sends: 'sends it', reads_flag: 'reads it as a flag or A/B test', defines: 'defines it', mentions: 'mentions it' };
export function formatWhere(name, rows, touched = new Set(), cap = 40) {
  if (!rows.length) return `"${name}" does not appear in the code under that exact spelling. If it is built from parts or comes from a variable, search for the parts with grep.`;
  const line = r => `- ${r.file}:${r.line} ${KIND[r.kind]}${r.via ? ` (through the constant ${r.via})` : ''}${touched.size ? (touched.has(r.file) ? ' [file changed by this pull request]' : ' [NOT touched by this pull request]') : ''}: ${r.text}`;
  const counts = Object.keys(KIND).map(k => [k, rows.filter(r => r.kind === k).length]).filter(([, n]) => n).map(([k, n]) => `${n} ${KIND[k].replace(' it', '')}`).join(', ');
  return [`"${name}": ${rows.length} places (${counts}).`, ...rows.slice(0, cap).map(line), ...(rows.length > cap ? [`[${rows.length - cap} more not shown]`] : [])].join('\n');
}

// Load a memory file, or learn it with a model and save it.
export async function loadOrLearn({ file, repo, rev, run }) {
  if (file && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const tools = gitTools({ repo, sides: { head: rev } });
  const r = await run({ tools, maxUsd: 0.8, maxSteps: 60, prompt: LEARN_PROMPT, system: 'You are a careful code reviewer with three read-only tools (side "head"). Open the code before you state anything about it. When you are done, reply with only the JSON asked for and no tool call.' });
  const j = extractJson(r.text || '') || {};
  const memory = { learned_at: new Date().toISOString(), learned_from: rev, usd: +r.usd.toFixed(4), summary: j.summary || '', senders: j.senders || [], flag_readers: j.flag_readers || [], exposure: j.exposure || '', event_list_files: j.event_list_files || [], not_analytics: j.not_analytics || [] };
  // One pass is never complete, and a pattern that matches nothing fails silently. So: run the
  // search, then show a second reader the list and what matched nothing, and ask what is missing.
  for (let round = 0; round < 2 && memory.senders.length; round++) {
    const a = findCallSites({ repo, rev, senders: memory.senders, kind: 'sends' });
    const b = findCallSites({ repo, rev, senders: memory.flag_readers, kind: 'reads_flag' });
    const list = rows => rows.map(x => `- ${x.name} (${x.defined_in || 'no file given'}) pattern ${x.search} : ${x.matches} call sites found`).join('\n') || '(none)';
    const r2 = await run({ tools, maxUsd: 0.6, maxSteps: 60, system: 'You are a careful code reviewer with three read-only tools (side "head"). Open the code before you state anything about it. When you are done, reply with only the JSON asked for and no tool call.', prompt: `An earlier reader listed how this codebase sends tracking and how it reads A/B tests and feature flags. ${TRACKING_SCOPE} The list below is what they found, with the number of call sites each search pattern matched. Your job is to find what is MISSING or WRONG. Do not repeat what is right.

Ways events are sent:
${list(memory.senders)}

Ways A/B tests and flags are read:
${list(memory.flag_readers)}

Check, in this order:
1. Any pattern that found 0 call sites is wrong or the function is unused. Open the definition, search for real calls, and give a corrected JavaScript regular expression, or say the function is unused.
2. Start from each SDK itself (the lowest-level call that leaves the app, for every analytics, marketing, customer-messaging and error-reporting tool in use, on every platform and on the server) and search outward for every function that calls it or wraps it. List any that are not above. Include identify, group and alias calls, page and screen view calls, error and crash reports, and server-side senders. Leave out what the scope above leaves out.
3. Do the same for A/B tests and flags: every function or hook that returns a variant or a flag value, and every function that records exposure.

Reply with only this JSON (empty lists if nothing is missing):
{"add_senders": [{"name": "", "platform": "web | mobile | server | shared", "defined_in": "path:line", "search": "a JavaScript regular expression matching a call", "name_argument": ""}],
 "add_flag_readers": [{"name": "", "platform": "", "defined_in": "path:line", "search": "a JavaScript regular expression matching a call"}],
 "fix": [{"name": "the name as listed above", "search": "the corrected pattern"}],
 "unused": ["names as listed above that have no real call"]}` });
    memory.usd = +(memory.usd + r2.usd).toFixed(4);
    const k = extractJson(r2.text || '');
    if (!k) break;
    const fixes = new Map((k.fix || []).map(f => [f.name, f.search]));
    for (const row of [...memory.senders, ...memory.flag_readers]) if (fixes.has(row.name) && fixes.get(row.name)) row.search = fixes.get(row.name);
    const unused = new Set(k.unused || []);
    for (const row of [...memory.senders, ...memory.flag_readers]) if (unused.has(row.name)) row.unused = true;
    const have = new Set([...memory.senders, ...memory.flag_readers].map(x => x.search));
    const addS = (k.add_senders || []).filter(x => x.search && !have.has(x.search));
    const addF = (k.add_flag_readers || []).filter(x => x.search && !have.has(x.search));
    memory.senders.push(...addS);
    memory.flag_readers.push(...addF);
    memory.rounds = (memory.rounds || 1) + 1;
    if (!addS.length && !addF.length && !fixes.size) break;
  }
  memory.senders = memory.senders.filter(x => !x.unused);
  memory.flag_readers = memory.flag_readers.filter(x => !x.unused);
  const last = sitesAt({ repo, rev, memory });
  memory.matches_nothing = [...memory.senders, ...memory.flag_readers].filter(x => !x.matches).map(x => x.name);
  memory.send_sites = last.sites.filter(x => x.kind === 'sends').length;
  memory.flag_sites = last.sites.filter(x => x.kind === 'reads_flag').length;
  if (file && memory.senders.length) fs.writeFileSync(file, JSON.stringify(memory, null, 1));
  return memory;
}

export function sitesAt({ repo, rev, memory }) {
  const a = findCallSites({ repo, rev, senders: memory.senders, kind: 'sends' });
  const b = findCallSites({ repo, rev, senders: memory.flag_readers, kind: 'reads_flag' });
  return { sites: [...a.sites, ...b.sites], warnings: [...a.warnings, ...b.warnings.map(w => `Flags: ${w}`)] };
}

async function main() {
  const arg = (k, d) => {
    const a = process.argv.find(x => x.startsWith(`--${k}=`));
    return a ? a.slice(k.length + 3) : d;
  };
  const cmd = process.argv[2];
  const repo = path.resolve(arg('repo', '.'));
  const rev = git(repo, ['rev-parse', arg('rev', 'HEAD')]).trim();
  if (cmd === 'learn') {
    const [pi, pc, po] = String(arg('price', '')).split(',').map(Number);
    const envFile = arg('env');
    const key = gatewayKey(envFile);
    const memory = await loadOrLearn({ file: path.resolve(arg('out', 'tracking-memory.json')), repo, rev, run: o => runAgent({ key, model: arg('model'), price: { in: pi, cached: pc, out: po }, ...o }) });
    const { sites, warnings } = sitesAt({ repo, rev, memory });
    console.log(JSON.stringify({ senders: memory.senders.length, flag_readers: memory.flag_readers.length, send_sites: sites.filter(s => s.kind === 'sends').length, flag_sites: sites.filter(s => s.kind === 'reads_flag').length, rounds: memory.rounds, matches_nothing: memory.matches_nothing, usd: memory.usd, warnings }));
  } else if (cmd === 'where') {
    const memory = JSON.parse(fs.readFileSync(path.resolve(arg('memory')), 'utf8'));
    console.log(formatWhere(arg('name'), whereElse({ repo, rev, name: arg('name'), sitesOf: lazySites({ repo, rev, memory }) })));
  } else {
    console.error('usage: memory.mjs learn|where (see the top of the file)');
    process.exit(2);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();

