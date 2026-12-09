// Reading a change's tracking with no model, so nothing depends on a model noticing it:
//   - the repository's own sending helpers (a function whose body sends, and the functions that call those)
//   - every event a change stops sending anywhere (sent before, no sender after), however it was sent:
//     a name in the call, a lookup table (MAP[flow]), an enum value (Stat.X), a typed pixel
//     (let pixel = SiteLoadingPerformancePixel.x(...); PixelKit.fire(pixel))
//   - renames and consolidations through those helpers and tables (DashboardInteractions.ts,
//     SCM_PLATFORM_SELECTED_EVENT[flow] -> trackScmPlatformSelected -> 'growth.select_platform')
//   - removals the code's own comments ask for ("Remove each entry as its experiment is cleaned up")
// Product analytics, performance, latency, error and observability telemetry are all in scope here.
import { execFileSync } from 'node:child_process';
import { SENDS, testPath, ANALYTICS_FILE, TRACKING_CALL } from './scope.mjs';
export { testPath };

const git = (repo, args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
const KEYWORDS = new Set(['if', 'for', 'while', 'switch', 'catch', 'when', 'return', 'else', 'guard', 'do', 'try', 'function', 'constructor', 'init', 'render', 'main', 'body', 'get', 'set']);
const HELPERISH = /^(track|report|log|record|fire|emit|send|capture|measure|observe)|(Track|Analytic|Telemetry|Metric|Pixel|Interaction|Event)/;

// the diff as hunks: { oldFile, newFile, oldStart, removed: [{ text, at }], added: [{ text, at }] }
export function parseDiff(text) {
  const hunks = [];
  let oldFile = null;
  let newFile = null;
  let cur = null;
  let o = 0;
  let n = 0;
  for (const l of String(text || '').split('\n')) {
    if (l.startsWith('diff --git')) cur = null;
    else if (l.startsWith('--- ')) oldFile = l === '--- /dev/null' ? null : l.replace(/^--- a\//, '');
    else if (l.startsWith('+++ ')) newFile = l === '+++ /dev/null' ? null : l.replace(/^\+\+\+ b\//, '');
    else if (l.startsWith('@@ ')) {
      const m = /-(\d+)(?:,\d+)? \+(\d+)/.exec(l);
      o = +m[1];
      n = +m[2];
      hunks.push((cur = { oldFile, newFile, file: newFile || oldFile, oldStart: o, removed: [], added: [] }));
    } else if (cur && l.startsWith('-')) cur.removed.push({ text: l.slice(1), at: o++ });
    else if (cur && l.startsWith('+')) cur.added.push({ text: l.slice(1), at: n++ });
  }
  return hunks;
}

const opens = l => (l.match(/\{/g) || []).length - (l.match(/\}/g) || []).length;
const FN = [
  /\b(?:func|fun|function|def|fn)\s+([A-Za-z_]\w*)/,
  /\b(?:const|let|var|val)\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_]\w*)\s*(?::\s*[^=]+)?=>/,
  /^\s*(?:(?:public|private|protected|static|async|readonly|override|export)\s+)*([A-Za-z_]\w*)\s*(?:=\s*(?:async\s*)?\([^)]*\)\s*(?::\s*[^=]+)?=>|\([^)]*\)\s*(?::\s*[\w<>[\]|. ]+)?\s*\{)/,
  /^\s*([A-Za-z_]\w*)\s*:\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_]\w*)\s*=>/,
  // a closure held in a property: private var record: (Option) -> Void
  /\b(?:var|let|val)\s+([A-Za-z_]\w*)\s*:\s*\(/,
];
// the function a line declares, if any (one reader for every language, used by patch.mjs too)
export const fnName = l => {
  for (const re of FN) {
    const m = re.exec(l);
    if (m && !KEYWORDS.has(m[1])) return m[1];
  }
  return null;
};
// Where the body of a function declared on line j ends: every bracket counted, strings and comments
// skipped, from the header to where the count comes back to zero. A brace count alone is thrown off by
// JSX expressions, ternaries and object literals (it once named a sibling that had closed 100 lines
// earlier: Sentry U1).
export function bodyEnd(lines, j) {
  // the header's characters, strings and comments blanked out, with their line numbers
  const chars = [];
  let quote = null;
  for (let k = j; k < lines.length && k < j + 3000; k++) {
    const l = lines[k] || '';
    for (let c = 0; c < l.length; c++) {
      const ch = l[c];
      if (quote) {
        if (ch === '\\') c++;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '/' && l[c + 1] === '/') break;
      if (ch === '"' || ch === "'" || ch === '`') {
        quote = ch;
        continue;
      }
      chars.push([ch, k]);
    }
    if (quote !== '`') quote = null;
    chars.push(['\n', k]);
  }
  // 1. past the parameter list, if the header has one
  let x = 0;
  const firstParen = chars.findIndex(([ch]) => ch === '(');
  const firstBrace = chars.findIndex(([ch]) => ch === '{');
  if (firstParen >= 0 && (firstBrace < 0 || firstParen < firstBrace)) {
    let d = 0;
    for (x = firstParen; x < chars.length; x++) {
      if ('({['.includes(chars[x][0])) d++;
      else if (')}]'.includes(chars[x][0]) && --d === 0) break;
    }
    x++;
  }
  // 2. the body: a block from its "{", or an expression after "=>" that runs to where its brackets close
  let start = x;
  while (start < chars.length && chars[start][0] !== '{' && !(chars[start][0] === '=' && chars[start + 1]?.[0] === '>')) start++;
  if (start >= chars.length) return j;
  if (chars[start][0] === '=') {
    start += 2;
    while (start < chars.length && /\s/.test(chars[start][0])) start++;
    if (chars[start]?.[0] !== '{') {
      let d = 0;
      for (let y = start; y < chars.length; y++) {
        const ch = chars[y][0];
        if ('({['.includes(ch)) d++;
        else if (')}]'.includes(ch)) {
          if (--d < 0) return chars[y][1];
        } else if (d === 0 && (ch === ';' || ch === ',')) return chars[y][1];
        else if (d === 0 && ch === '\n' && y > start) {
          const next = chars.slice(y + 1).find(([c]) => !/\s/.test(c))?.[0];
          if (!next || !/[.?:&|+\-*/=<>]/.test(next)) return chars[y][1];
        }
      }
      return lines.length - 1;
    }
  }
  let d = 0;
  for (let y = start; y < chars.length; y++) {
    const ch = chars[y][0];
    if ('({['.includes(ch)) d++;
    else if (')}]'.includes(ch) && --d === 0) return chars[y][1];
  }
  return lines.length - 1;
}
// the function a line sits in: the nearest header above it whose body reaches past it
export function enclosingFn(lines, i) {
  const own = fnName(lines[i] || '');
  if (own && /=>/.test(lines[i])) return own;
  for (let j = i - 1; j >= 0 && i - j < 1500; j--) {
    const n = fnName(lines[j] || '');
    if (n && bodyEnd(lines, j) >= i) return n;
  }
  return null;
}

// file contents by commit, read once (a large repository costs ~150 ms per git call)
const cache = new Map();
const show = (repo, rev, f) => {
  const k = `${repo}\0${rev}\0${f}`;
  if (!cache.has(k)) {
    let t = null;
    try {
      t = git(repo, ['show', `${rev}:${f}`]);
    } catch {}
    if (cache.size > 5000) cache.clear();
    cache.set(k, t);
  }
  return cache.get(k);
};
// many files in one git call
export function showMany(repo, specs) {
  const want = specs.filter(sp => !cache.has(`${repo}\0${sp.rev}\0${sp.file}`));
  if (want.length) {
    let buf = Buffer.alloc(0);
    try {
      buf = execFileSync('git', ['-C', repo, 'cat-file', '--batch'], { input: want.map(sp => `${sp.rev}:${sp.file}`).join('\n') + '\n', maxBuffer: 1024 * 1024 * 1024, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {}
    let at = 0;
    for (const sp of want) {
      const nl = buf.indexOf(10, at);
      if (nl < 0) break;
      const header = buf.slice(at, nl).toString();
      const m = /^\S+ (\w+) (\d+)$/.exec(header);
      if (!m) {
        cache.set(`${repo}\0${sp.rev}\0${sp.file}`, null);
        at = nl + 1;
        continue;
      }
      const size = +m[2];
      cache.set(`${repo}\0${sp.rev}\0${sp.file}`, m[1] === 'blob' ? buf.slice(nl + 1, nl + 1 + size).toString('utf8') : null);
      at = nl + 1 + size + 1;
    }
  }
  return specs.map(sp => cache.get(`${repo}\0${sp.rev}\0${sp.file}`) ?? null);
}
export const memo = read => {
  const m = new Map();
  return f => (m.has(f) ? m.get(f) : (m.set(f, read(f)), m.get(f)));
};
// functions that send, found from the sends in the given files (two rounds: helpers of helpers)
export function discoverHelpers({ repo, revs, files }) {
  const names = new Set();
  const where = new Map(); // helper -> a file that defines it
  names.where = where;
  const texts = [];
  const specs = revs.flatMap(rev => files.filter(f => !testPath(f)).map(file => ({ rev, file })));
  showMany(repo, specs).forEach((t, i) => t != null && texts.push({ file: specs[i].file, lines: t.split('\n') }));
  for (let round = 0; round < 2; round++) {
    const re = sendRe(names);
    for (const { file, lines } of texts)
      lines.forEach((l, i) => {
        if (!re.test(l) || /^\s*(\/\/|\*|#)/.test(l)) return;
        const n = enclosingFn(lines, i);
        if (n && n.length > 3 && !/^(on|handle|use)[A-Z]/.test(n) && !/^[A-Z]/.test(n) && (HELPERISH.test(n) || ANALYTICS_FILE.test(file))) {
          names.add(n);
          if (!where.has(n)) where.set(n, file);
        }
      });
  }
  return names;
}
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a name as a whole word in a line (a dotted or spaced name as plain text)
const wordRe = k => (/^\w+$/.test(k) ? new RegExp(`(^|[^\\w])${esc(k)}($|[^\\w])`) : { test: l => l.includes(k) });
// a line that uses the name: Type.MEMBER only as Type.MEMBER, or bare (a static import); Other.MEMBER is
// another constant (Woo C-A3: AiSupportChatEscalationTrigger.ERROR_DIALOG is not HumanSupportContactSource.ERROR_DIALOG)
export const usesName = (name, text) => {
  const k = keyOf(name);
  if (!wordRe(k).test(text)) return false;
  if (k === name) return true;
  const type = name.slice(0, -k.length - 1).split('.').pop();
  const quals = [...text.matchAll(new RegExp(`([A-Za-z_]\\w*)\\s*\\.\\s*${esc(k)}\\b`, 'g'))].map(m => m[1]);
  return quals.includes(type) || new RegExp(`(^|[^\\w.])${esc(k)}\\b`).test(text);
};
// a line that declares the name as a key of a registry or object (KEY: ..., 'KEY' = ...), not a use
const keyLineRe = k => new RegExp(`^\\s*['"\`]?${esc(k)}['"\`]?\\s*[:=]`);
// brackets opened minus closed on a line (patch.mjs reads sends with the same count)
export const net = l => (l.match(/[({[]/g) || []).length - (l.match(/[)}\]]/g) || []).length;
// a parameter, field or property saying where something came from
const SAYS_WHERE = /\b(source|location|surface|origin|placement|entry_?point|entryPoint|tab|from|context|screen|view_?type|referrer)\b\s*[:=]/i;
const NOT_SENDS = /\btrack(Element|Dimensions|Size|Position|Scroll|Focus|Changes|By|Index|Layout)\w*\s*\(/;
export const isSend = (re, l) => re.test(l) && !NOT_SENDS.test(l);
export const sendRe = helpers => (helpers?.size ? new RegExp(`${SENDS.source}|(?:^|[^\\w.])(?:\\w+\\.)?(${[...helpers].map(esc).join('|')})\\s*\\(`) : SENDS);

// the event names one send hands over
const LITERAL = /['"`]([A-Za-z][\w:.\- ]{2,80})['"`]/;
const TYPED = /\b([A-Z]\w*(?:Pixel|Event|Stat|Metric|Analytics|Telemetry|Interaction)s?\w*)\.([a-z]\w{3,})\b/;
const CONST = /\b([A-Z]\w*)\.([A-Z][A-Z0-9_]{3,})\b/;
// an enum of event names with PascalCase members: MetaMetricsEventName.ErrorOccured
const NAMED = /\b([A-Z]\w*(?:Event|Metric|Pixel|Stat|Analytics|Telemetry)\w*)\.([A-Z][a-z]\w{3,})\b/;
// A typed name, not a method of a builder or client that only wraps the name
// (AnalyticsEventBuilder.createEventBuilder(MetaMetricsEvents.PRICE_ALERT_NOTIFICATION_OPENED) sends the constant).
const METHODISH = /^(create|build|get|set|add|with|make|new|from|track|log|send|fire|record|report|emit|capture|shared|instance|default)/;
const BUILDERISH = /(Builder|Manager|Service|Client|Helper|Provider|Factory|Controller|Utils?)$/;
const typedName = text => {
  for (const m of String(text).matchAll(new RegExp(TYPED.source, 'g'))) if (!METHODISH.test(m[2]) && !BUILDERISH.test(m[1])) return m;
  return null;
};
function tableValues(lines, name) {
  const at = lines.findIndex(l => new RegExp(`\\b(const|let|var|val)\\s+${esc(name)}\\b[^=]*=\\s*(\\{|\\[|mapOf|\\[:)`).test(l));
  if (at < 0) return [];
  const out = [];
  let d = 0;
  for (let i = at; i < lines.length && i < at + 80; i++) {
    for (const m of lines[i].matchAll(/:\s*['"`]([A-Za-z][\w:.\- ]{2,80})['"`]|to\s+['"]([A-Za-z][\w:.\- ]{2,80})['"]/g)) out.push(m[1] || m[2]);
    d += opens(lines[i]) + (lines[i].match(/\[/g) || []).length - (lines[i].match(/\]/g) || []).length;
    if (i > at && d <= 0) break;
  }
  return out;
}
// the first argument of the first call on the line: ( ... , or ( ... )
function firstArg(call) {
  const open = call.indexOf('(');
  if (open < 0) return '';
  let d = 0;
  for (let i = open; i < call.length; i++) {
    const ch = call[i];
    if ('([{'.includes(ch)) d++;
    else if (')]}'.includes(ch)) d--;
    if ((d === 1 && ch === ',') || d === 0) return call.slice(open + 1, i).trim();
  }
  return call.slice(open + 1).trim();
}
export function namesSent(call, lines = [], fileLines = lines) {
  const label = /^([a-z]\w*)\s*(?::|=(?!=))\s*/.exec(firstArg(call))?.[1];
  if (label && /^(source|from|origin|context|location|placement|mode|reason|value|count|surface|entry|target|position|index|trigger)$/i.test(label)) return [];
  let arg = firstArg(call).replace(/^[a-z]\w*\s*(?::|=(?!=))\s*/, '');
  const lit = /^['"`]([A-Za-z][\w:.\- ]{2,80})['"`]$/.exec(arg);
  if (lit) return [lit[1]];
  const typed = typedName(arg);
  if (typed) return [`${typed[1]}.${typed[2]}`];
  const cons = CONST.exec(arg);
  if (cons) return [`${cons[1]}.${cons[2]}`];
  const named = NAMED.exec(arg);
  if (named) return [`${named[1]}.${named[2]}`];
  const table = /^([A-Z_][A-Za-z0-9_]{3,})\s*\[/.exec(arg);
  if (table) return tableValues(fileLines, table[1]);
  // an enum case given by its short form: Pixel.fire(.someEvent) / fire(pixel: .someEvent)
  const member = /^\.([a-z]\w{3,})\b/.exec(arg);
  if (member) return [member[1]];
  // a value built just before: let pixel = SiteLoadingPerformancePixel.x(...); PixelKit.fire(pixel)
  // a name given by label further on: fireExperimentPixel(for: x, metric: "popupHandled")
  const labelled = /\b(metric|event|eventName|name|pixel|action)\s*:\s*['"]([A-Za-z][\w:.\- ]{2,80})['"]/.exec(call);
  if (labelled && !/^[a-z]\w*$/.test(arg)) return [labelled[2]];
  const v = /^([a-z]\w*)$/.exec(arg);
  if (v) {
    for (let i = lines.length - 1; i >= 0; i--) {
      const m = new RegExp(`\\b(?:let|val|const|var)\\s+${v[1]}\\b[^=]*=\\s*(.+)$`).exec(lines[i]);
      if (m) return [typedName(m[1]), CONST.exec(m[1])].filter(Boolean).slice(0, 1).map(x => `${x[1]}.${x[2]}`);
    }
  }
  return [];
}

// still sent at this commit: used outside tests anywhere but its own definition line
export const definitionLine = (l, key) => {
  const k = esc(key);
  return new RegExp(`^\\s*(case\\s+${k}\\b|['"\`]${k}['"\`]\\s*:|${k}\\s*(\\(|,|;|$|=\\s*['"])|(public\\s+|static\\s+|const\\s+|val\\s+|let\\s+)+${k}\\b)`).test(l) || /^\s*case\b.*:\s*(return\b.*)?$/.test(l) || /^\s*(\/\/|\*|#)/.test(l);
};
// which of these names are still used at a commit: one search for all of them
export const keyOf = name => (name.includes('.') && /^[A-Z]/.test(name) ? name.split('.').pop() : name);
export function usedSet(repo, rev, names) {
  const keys = [...new Set(names.map(keyOf))];
  const used = new Set();
  if (!keys.length) return used;
  const tests = keys.map(k => [k, wordRe(k)]);
  for (const r of grepRows(repo, rev, keys)) for (const [k, re] of tests) if (!used.has(k) && re.test(r.text) && !definitionLine(r.text, k)) used.add(k);
  return new Set(names.filter(n => used.has(keyOf(n))));
}

// sends a change removes, by hunk: [{ hunk, name, file, line }]
export function removedSends({ hunks, helpers, readBase }) {
  readBase = memo(readBase);
  const re = sendRe(helpers);
  const out = [];
  hunks.forEach((h, hi) => {
    if (!h.oldFile || testPath(h.oldFile)) return;
    const base = (readBase(h.oldFile) || '').split('\n');
    h.removed.forEach((r, ri) => {
      if (!isSend(re, r.text) || /^\s*(\/\/|\*|#)/.test(r.text)) return;
      const call = [r.text, ...h.removed.slice(ri + 1, ri + 3).map(x => x.text)].join(' ');
      const before = base.slice(Math.max(0, r.at - 15), r.at - 1);
      for (const name of namesSent(call, before.length ? before : h.removed.slice(0, ri).map(x => x.text), base)) out.push({ hunk: hi, name, file: h.oldFile, line: r.at });
    });
  });
  return out;
}
// the event names sent by sends a change adds, following a helper the change calls into
export function addedSendNames({ hunk, helpers, readHead }) {
  readHead = memo(readHead);
  const re = sendRe(helpers);
  const out = new Set();
  const file = (hunk.newFile && readHead(hunk.newFile)) || '';
  const lines = file.split('\n');
  hunk.added.forEach((a, ai) => {
    if (!isSend(re, a.text)) return;
    const call = [a.text, ...hunk.added.slice(ai + 1, ai + 3).map(x => x.text)].join(' ');
    for (const n of namesSent(call, lines.slice(Math.max(0, a.at - 15), a.at - 1), lines)) out.add(n);
    const h = [...(helpers || [])].find(x => new RegExp(`(^|[^\\w])${esc(x)}\\s*\\(`).test(a.text));
    if (h) for (const n of helperSends(h, readHead, hunk.newFile, helpers)) out.add(n);
  });
  return out;
}
function helperSends(name, readHead, file, helpers) {
  const out = new Set();
  const text = readHead(file) || '';
  const imp = new RegExp(`import[^;]*\\b${esc(name)}\\b[^;]*from\\s+['"](\\.{1,2}/[^'"]+)['"]`).exec(text);
  const candidates = [text];
  const home = helpers?.where?.get(name);
  if (home && home !== file) candidates.push(readHead(home) || '');
  if (imp) {
    const dir = file.split('/').slice(0, -1);
    for (const part of imp[1].split('/')) part === '..' ? dir.pop() : part !== '.' && dir.push(part);
    for (const ext of ['.ts', '.tsx', '.js', '.jsx', '/index.ts', '/index.tsx']) {
      const t = readHead(dir.join('/') + ext);
      if (t) candidates.push(t);
    }
  }
  const re = sendRe(new Set([...(helpers || [])].filter(h => h !== name)));
  for (const t of candidates) {
    const lines = t.split('\n');
    const at = lines.findIndex(l => fnName(l) === name);
    if (at < 0) continue;
    let d = 0;
    let opened = false;
    for (let i = at; i < lines.length && i < at + 120; i++) {
      if (i > at && re.test(lines[i])) for (const n of namesSent([lines[i], lines[i + 1] || ''].join(' '), lines.slice(at, i), lines)) out.add(n);
      d += opens(lines[i]);
      if (d > 0) opened = true;
      if (opened && d <= 0) break;
    }
  }
  return out;
}

// events sent before and by no one after: [{ name, file, line, hunk }]
export function lostSends({ repo, base, head, hunks, helpers, readBase }) {
  const seen = new Set();
  const removed = removedSends({ hunks, helpers, readBase }).filter(r => !seen.has(r.name) && seen.add(r.name));
  const names = removed.map(r => r.name);
  // the removed send itself shows it was sent before; lost when nothing uses it after
  const atHead = usedSet(repo, head, names);
  return removed.filter(r => !atHead.has(r.name));
}

// several sends folded into one: a hunk that removes a lost name and adds a send (or a call to a
// helper that sends) of another name. [{ kind: 'consolidated', from: [names], to, file }]
export function foldedSends({ hunks, lost, helpers, readHead, readBase = () => '' }) {
  readHead = memo(readHead);
  readBase = memo(readBase);
  const by = new Map();
  hunks.forEach((h, hi) => {
    const gone = lost.filter(l => l.hunk === hi).map(l => l.name);
    if (!gone.length) return;
    const kept = new Set(removedSends({ hunks: [h], helpers, readBase }).map(r => r.name));
    const to = [...addedSendNames({ hunk: h, helpers, readHead })].filter(n => !gone.includes(n));
    const fresh = to.filter(n => !kept.has(n));
    const target = fresh.length === 1 ? fresh[0] : to.length === 1 ? to[0] : null;
    if (!target) {
      // the send is handed to a tracking call that picks its own name outside this code
      // (trackErrorAsAnalytics from @metamask/analytics-controller): say so, never call it a loss
      const re = sendRe(helpers);
      const call = h.added.map(a => a.text).find(t => isSend(re, t) && !namesSent(t).length);
      const callee = call && (/((?:[A-Za-z_$][\w$]*\.)*[A-Za-z_$][\w$]*)\s*\(/.exec(call.trim()) || [])[1];
      if (callee && !to.length) {
        const e = by.get(`handoff:${callee}`) || { kind: 'handed_off', from: new Set(), to: callee, file: h.file };
        gone.forEach(g => e.from.add(g));
        by.set(`handoff:${callee}`, e);
      }
      return;
    }
    const e = by.get(target) || { kind: 'consolidated', from: new Set(), to: target, file: h.file };
    gone.forEach(g => e.from.add(g));
    by.set(target, e);
  });
  return [...by.values()].map(e => ({ ...e, from: [...e.from] }));
}

// removals the code's own comment asks for: [{ names: [..], comment, file }]
const CLEANUP = /\b(remove|delete|drop)\b[^.]{0,80}\b(as|when|once|after)\b[^.]{0,80}\b(clean(ed)?[ -]?up|retired|finished|over|ends?|concluded|shipped|rolled out|removed|done)\b/i;
const STOP = new Set(['rawValue', 'self', 'true', 'false', 'null', 'this', 'static', 'const', 'return', 'String', 'value']);
export function documentedCleanups({ hunks, readBase }) {
  readBase = memo(readBase);
  const out = [];
  for (const h of hunks) {
    if (!h.oldFile || !h.removed.length || testPath(h.oldFile)) continue;
    const base = (readBase(h.oldFile) || '').split('\n');
    const first = h.removed[0].at;
    const above = base.slice(Math.max(0, first - 21), first - 1);
    const comment = above.filter(l => /^\s*(\/\/|\/?\*|#)/.test(l)).map(l => l.replace(/^\s*(\/\/\/?|\/?\*+|#+)\s*/, '')).join(' ');
    const m = CLEANUP.exec(comment);
    if (!m) continue;
    const names = [...new Set(h.removed.flatMap(r => r.text.match(/[A-Za-z_]\w{3,}/g) || []).filter(n => !STOP.has(n)))];
    const sentence = comment.split(/(?<=[.!?])\s+/).find(s => CLEANUP.test(s)) || comment;
    out.push({ names, comment: sentence.trim().slice(0, 200), file: h.oldFile });
  }
  return out;
}

// A send lost from one path while its name lives on elsewhere: the function that sent it is deleted,
// nothing in the change sends that name from a new place, and the deleted code is about one device,
// platform, size class, flag or variant (onExperimentalAddressBarCancelPressed, "Safe on iPhone").
// The name-based check cannot see this; the person on that path stops being counted.
// [{ name, fn, file, line }]
const PATH_WORDS = /\b(iphone|ipad|phone|tablet|compact|idiom|ispad|isphone|platform\.os|android|ios|macos|watchos|desktop|mobile|experimental|legacy|variant|rollout|treatment|control)\b|Experimental|Legacy|IPhone|IPad|Phone|Tablet|Compact|Variant/i;
export function pathLosses({ repo, base, head, hunks, helpers, readBase, readHead, lost = [] }) {
  readBase = memo(readBase);
  readHead = memo(readHead);
  const addedNames = new Set(hunks.flatMap(h => [...addedSendNames({ hunk: h, helpers, readHead })]));
  const out = [];
  const seen = new Set();
  for (const r of removedSends({ hunks, helpers, readBase })) {
    if (lost.some(l => l.name === r.name) || addedNames.has(r.name) || seen.has(r.name)) continue;
    const lines = (readBase(r.file) || '').split('\n');
    const fn = enclosingFn(lines, r.line - 1);
    if (!fn) continue;
    // the function is gone after the change: no file the change touches defines it any more
    const files = [...new Set(hunks.map(h => h.newFile).filter(Boolean))];
    if (files.some(f => (readHead(f) || '').split('\n').some(l => fnName(l) === fn))) continue;
    // the deleted function itself must say which device, platform or variant it serves: its name, its
    // body, or the comment right above it (a wide window caught retired flows next to it)
    const header = lines.findLastIndex((l, k) => k < r.line && fnName(l) === fn);
    const above = [];
    for (let k = header - 1; k >= 0 && k >= header - 4 && /^\s*(\/\/|\/?\*|#)/.test(lines[k]); k--) above.push(lines[k]);
    const context = [fn, ...above, ...lines.slice(header, bodyEnd(lines, header) + 1)].join('\n');
    if (header < 0 || !PATH_WORDS.test(context)) continue;
    // High precision: only a parallel path. The file survives and, in that same file, another path still
    // sends the name (iPhone's onExperimentalAddressBarCancelPressed gone, iPad's onCancelPressed kept).
    // A send that leaves with a deleted file or flow (a retired funnel, a legacy screen) is not asked
    // here; the reader's path rule covers what this cannot settle.
    const headLines = (readHead(r.file) || '').split('\n');
    if (!headLines.length || readHead(r.file) == null) continue;
    const re = sendRe(helpers);
    const key = keyOf(r.name);
    const sibling = headLines.findIndex((l, k) => l.includes(key) && !definitionLine(l, key) && (isSend(re, l) || isSend(re, headLines[k - 1] || '')));
    if (sibling < 0) continue;
    seen.add(r.name);
    out.push({ name: r.name, fn, file: r.file, line: r.line });
  }
  return out;
}

// ---------- pointers for the first full read, at $0 ----------
// A short list of places to open, found by plain searches before any model reads the change. Only
// file:line pointers (no code), each list capped, so it costs little and cannot crowd out the diff:
//   - the tracking helpers in the changed files, and the tracking calls the change adds or removes
//   - every other place that already used an event the change touches, before the change, in files it
//     does not touch (a second sender now mixed in; a sibling sender left behind): one search for all
//   - code in other files that leads into changed tracking: the actions, handlers and functions the
//     changed tracking sits in, and where they are dispatched or called from (a source value set in a
//     handler that another panel dispatches)
//   - events sent before and by nothing after, and sends lost from one device or variant path
const DEF_LINE = /^\s*(?:(?:pub(?:\([^)]*\))?|export|public|private|internal|open|final|abstract|data|sealed|static|default)\s+)*(?:struct|enum|class|interface|type|trait|impl|protocol|object|fn|fun|func|function|def)\b/;
const IMPORT_LINE = /^\s*(?:use|import|from|export\s*\{|#include|@import)\b|^\s*(?:[A-Z]\w*\s*,\s*){2,}$|^\s*\}?\s*from\s+['"]/;
const GENERIC_FN = new Set(['render', 'init', 'new', 'build', 'main', 'body', 'constructor', 'update', 'view', 'default', 'setup', 'run', 'call', 'invoke', 'apply', 'handle', 'register', 'configure', 'body']);
// a parameter or field saying where something came from: its values are set call by call
function grepRows(repo, rev, keys, extra = []) {
  if (!keys.length) return [];
  let out = '';
  try {
    out = git(repo, ['grep', '-n', ...extra, '-F', ...keys.flatMap(k => ['-e', k]), rev, '--', '.', ':!*test*', ':!*Test*', ':!*spec*', ':!*__mocks__*', ':!*.md', ':!*.json', ':!*.json5', ':!*.snap', ':!*.lock', ':!*.svg', ':!*.po', ':!*.xliff', ':!*.strings']);
  } catch {
    return [];
  }
  return out
    .split('\n')
    .map(row => /^[^:]+:([^:]+):(\d+):(.*)$/.exec(row))
    .filter(Boolean)
    .map(m => ({ file: m[1], line: +m[2], text: m[3] }))
    .filter(r => !testPath(r.file));
}
// the action, handler or function a changed line sits in: a closure's typed action
// (register_action(|w, action: &ReviewBranchDiff, ..|), else the enclosing function's name
export function handlerSymbol(lines, i) {
  for (let k = i; k >= 0 && k >= i - 80; k--) {
    const l = lines[k];
    const action = /\|[^|]*\b\w+\s*:\s*&(?:mut\s+)?([A-Z]\w{3,})\b[^|]*\|/.exec(l) || /\b(?:register_action|on_action|addAction|listen|subscribe)\b[^\n]*?\b([A-Z]\w{3,})\b/.exec(l);
    if (action) return action[1];
    const fn = fnName(l);
    if (fn) return GENERIC_FN.has(fn) || fn.length < 5 ? null : fn;
  }
  return null;
}
export function preReadPointers({ repo, base, head, diffText, caps = {} }) {
  const cap = { helpers: 8, sendLines: 16, events: 12, perEvent: 5, symbols: 8, perSymbol: 4, lost: 10, chars: 4500, ...caps };
  const hunks = parseDiff(diffText).filter(h => !testPath(h.file || ''));
  const files = [...new Set(hunks.flatMap(h => [h.oldFile, h.newFile]).filter(Boolean))];
  const touched = new Set(files);
  const readBase = memo(f => showMany(repo, [{ rev: base, file: f }])[0]);
  const readHead = memo(f => showMany(repo, [{ rev: head, file: f }])[0]);
  showMany(repo, files.flatMap(file => [{ rev: base, file }, { rev: head, file }]));
  const helpers = discoverHelpers({ repo, revs: [base, head], files });
  const re = sendRe(helpers);
  const parts = [];
  const at = (f, n) => `${f}:${n}`;

  // 1. the tracking helpers in the changed files, and the tracking calls the change adds or removes
  const helperAt = [...helpers]
    .map(h => {
      const f = helpers.where.get(h);
      const lines = (readHead(f) || readBase(f) || '').split('\n');
      const n = lines.findIndex(l => fnName(l) === h);
      return n < 0 ? null : `${h} (${at(f, n + 1)})`;
    })
    .filter(Boolean);
  if (helperAt.length) parts.push(`Tracking helpers in the changed files: ${helperAt.slice(0, cap.helpers).join(', ')}${helperAt.length > cap.helpers ? `, and ${helperAt.length - cap.helpers} more` : ''}.`);
  const sendLines = [];
  for (const h of hunks) {
    for (const a of h.added) if (isSend(re, a.text) && !/^\s*(\/\/|\*|#)/.test(a.text)) sendLines.push(`added ${at(h.newFile, a.at)}`);
    for (const r of h.removed) if (isSend(re, r.text) && !/^\s*(\/\/|\*|#)/.test(r.text)) sendLines.push(`removed ${at(h.oldFile, r.at)} (before)`);
  }
  if (sendLines.length) parts.push(`Tracking calls this change adds or removes: ${sendLines.slice(0, cap.sendLines).join(', ')}${sendLines.length > cap.sendLines ? `, and ${sendLines.length - cap.sendLines} more` : ''}.`);

  // 2. other places that used each touched event before the change, in files the change does not touch
  const names = new Set();
  for (const h of hunks) if (h.newFile) for (const n of addedSendNames({ hunk: h, helpers, readHead })) names.add(n);
  for (const r of removedSends({ hunks, helpers, readBase })) names.add(r.name);
  const events = [...names].slice(0, cap.events);
  const keys = [...new Set(events.map(keyOf))].filter(k => k.length > 3);
  const rows = grepRows(repo, base, keys);
  const removedAt = new Set(hunks.flatMap(h => h.removed.map(r => `${h.oldFile}:${r.at}`)));
  const elsewhere = [];
  const fresh = [];
  for (const name of events) {
    const k = keyOf(name);
    const keyLine = keyLineRe(k);
    // every use but the lines this change removes (those are moved or dropped, and listed above);
    // uses in the code proper before uses in the event registry files
    const hits = rows
      .filter(r => !removedAt.has(`${r.file}:${r.line}`) && usesName(name, r.text) && !definitionLine(r.text, k) && !keyLine.test(r.text) && !IMPORT_LINE.test(r.text) && !DEF_LINE.test(r.text))
      .sort((a, b) => (ANALYTICS_FILE.test(a.file) ? 1 : 0) - (ANALYTICS_FILE.test(b.file) ? 1 : 0));
    const anyBefore = rows.some(r => usesName(name, r.text) && !definitionLine(r.text, k) && !IMPORT_LINE.test(r.text));
    if (hits.length) elsewhere.push(`- ${name}: ${hits.slice(0, cap.perEvent).map(r => at(r.file, r.line) + (touched.has(r.file) ? ' (a line this change keeps)' : '')).join(', ')}${hits.length > cap.perEvent ? `, and ${hits.length - cap.perEvent} more` : ''}`);
    else if (!anyBefore) fresh.push(name);
  }
  if (elsewhere.length) parts.push(`Events this change sends or stops sending that were ALSO used before the change, somewhere it leaves in place (line numbers on side "before"; each is another sender or reader of the same number; if this change now sends it from a new place, both places land in one number):\n${elsewhere.join('\n')}`);
  if (fresh.length) parts.push(`Names this change sends that nothing used before it: ${fresh.slice(0, cap.events).join(', ')}.`);

  // 3. code in other files that leads into changed tracking
  const whereParam = hunks.some(h => h.added.some(a => SAYS_WHERE.test(a.text)));
  const symbols = new Map(); // symbol -> where it is handled
  for (const h of hunks) {
    if (!h.newFile) continue;
    const lines = (readHead(h.newFile) || '').split('\n');
    for (const a of h.added) {
      const t = a.text;
      const tracking = (isSend(re, t) && !/^\s*(\/\/|\*|#)/.test(t)) || (SAYS_WHERE.test(t) && /['"`]/.test(t)) || (whereParam && /^\s*['"`][\w:.\- ]{2,40}['"`]\s*,?\s*$/.test(t));
      if (!tracking) continue;
      const s = handlerSymbol(lines, a.at - 1);
      if (s && !symbols.has(s) && !helpers.has(s)) symbols.set(s, at(h.newFile, a.at));
    }
  }
  const syms = [...symbols.keys()].slice(0, cap.symbols);
  if (syms.length) {
    const srows = grepRows(repo, head, syms, ['-w']);
    const callers = [];
    for (const s of syms) {
      const [hf] = symbols.get(s).split(':');
      const w = wordRe(s);
      const hits = srows.filter(r => r.file !== hf && w.test(r.text) && !DEF_LINE.test(r.text) && !IMPORT_LINE.test(r.text) && !definitionLine(r.text, s));
      if (hits.length) callers.push(`- ${s} (the changed tracking at ${symbols.get(s)} sits in it): used from ${hits.slice(0, cap.perSymbol).map(r => at(r.file, r.line)).join(', ')}${hits.length > cap.perSymbol ? `, and ${hits.length - cap.perSymbol} more` : ''}`);
    }
    if (callers.length) parts.push(`Code in other files that leads into the changed tracking (open each to see what the tracking records when it is reached that way):\n${callers.join('\n')}`);
  }

  // 4. events lost everywhere, and sends lost from one path
  const lost = lostSends({ repo, base, head, hunks, helpers, readBase });
  if (lost.length) parts.push(`Sent before this change and by nothing after it: ${lost.slice(0, cap.lost).map(l => `${l.name} (was at ${at(l.file, l.line)})`).join(', ')}${lost.length > cap.lost ? `, and ${lost.length - cap.lost} more` : ''}.`);
  const paths = pathLosses({ repo, base, head, hunks, helpers, readBase, readHead, lost });
  if (paths.length) parts.push(`Still sent elsewhere, but no longer from the path this change deletes: ${paths.slice(0, cap.lost).map(p => `${p.name} (was sent from ${p.fn}, ${at(p.file, p.line)})`).join(', ')}.`);

  let text = parts.join('\n\n');
  if (text.length > cap.chars) {
    const cut = text.lastIndexOf('\n', cap.chars);
    text = (cut > 0 ? text.slice(0, cut) : text.slice(0, cap.chars)) + '\n[list cut short]';
  }
  return { text, events, symbols: syms, lost: lost.map(l => l.name), paths: paths.map(p => p.name) };
}

// The same name now also sent from a new place, with nothing in the send to tell the places apart:
// every chart of that name now counts the new place too. Read the way every other send is read here
// (a call over several lines, an enum constant, a name handed to the repository's own helper), plus,
// as before, every quoted name on a one-line tracking call. Not widening: a move (the name's old
// send is removed in the same change, or every earlier use is on a line the change removes), a send
// that says where it came from, and a name that before the change only appeared in an event registry.
// [{ name, file, line, created }]
function callText(lines, i) {
  let d = 0;
  const out = [];
  for (let k = i; k < lines.length && k < i + 15; k++) {
    out.push(lines[k]);
    d += net(lines[k]);
    if (d <= 0) break;
  }
  return out.join('\n');
}
export function widenedSends({ repo, base, hunks, helpers, readBase, readHead }) {
  readBase = memo(readBase);
  readHead = memo(readHead);
  const re = sendRe(helpers);
  const moved = new Set(removedSends({ hunks, helpers, readBase }).map(r => keyOf(r.name)));
  const removedAt = new Set(hunks.flatMap(h => h.removed.map(r => `${h.oldFile}:${r.at}`)));
  const removedText = hunks.flatMap(h => h.removed.map(r => r.text)).join('\n');
  const created = new Set(hunks.filter(h => !h.oldFile && h.newFile).map(h => h.newFile));
  const cand = [];
  for (const h of hunks) {
    if (!h.newFile || testPath(h.newFile)) continue;
    const lines = (readHead(h.newFile) || '').split('\n');
    for (const a of h.added) {
      if (/^\s*(\/\/|\*|#)/.test(a.text)) continue;
      const send = isSend(re, a.text);
      const oneLine = TRACKING_CALL.test(a.text);
      if (!send && !oneLine) continue;
      const call = callText(lines, a.at - 1);
      if (SAYS_WHERE.test(call)) continue;
      const names = new Set(send ? namesSent(call.replace(/\n\s*/g, ' '), lines.slice(Math.max(0, a.at - 16), a.at - 1), lines) : []);
      if (oneLine) for (const m of a.text.matchAll(/['"`]([A-Za-z][\w:.\- ]{3,60})['"`]/g)) names.add(m[1]);
      for (const name of names) if (!cand.some(c => c.name === name)) cand.push({ name, file: h.newFile, line: a.at, created: created.has(h.newFile) });
    }
  }
  const keep = cand.filter(c => !moved.has(keyOf(c.name)) && !removedText.includes(keyOf(c.name)));
  if (!keep.length) return [];
  const rows = grepRows(repo, base, [...new Set(keep.map(c => keyOf(c.name)))]).filter(r => !removedAt.has(`${r.file}:${r.line}`));
  // A sender in a component (a file named for it, like LearnMorePreference.java) that the change takes
  // out of a screen (a removed line, not an import, in another file names it) is a move too: WordPress
  // App Settings dropped <LearnMorePreference> and sends the same event from its new view model.
  const removedUses = hunks.flatMap(h => h.removed.filter(r => !IMPORT_LINE.test(r.text)).map(r => ({ file: h.oldFile, text: r.text })));
  const stemOf = f => (String(f).split('/').pop() || '').replace(/\.[^.]+$/, '');
  const takenOut = file => {
    const stem = stemOf(file);
    return stem.length >= 8 && /[a-z][A-Z]/.test(stem) && removedUses.some(r => r.file !== file && wordRe(stem).test(r.text));
  };
  return keep.filter(c => {
    const k = keyOf(c.name);
    const keyLine = keyLineRe(k);
    // sent or used before the change somewhere outside the event registry files, in a place the change keeps
    return rows.some(r => usesName(c.name, r.text) && !definitionLine(r.text, k) && !keyLine.test(r.text) && (!ANALYTICS_FILE.test(r.file) || isSend(re, r.text)) && !takenOut(r.file));
  });
}

// Renames across files: a name the change stops sending everywhere, and a brand-new name it starts
// sending, in different files (Bluesky: post:gallery:openLightbox in Gallery, post:photoEmbed:open in
// ImageEmbed). High precision only, because an accidental drop next to an unrelated new event must
// never be explained away as a rename. A pair needs all of:
//   - both names namespaced the same way (the same first segment before ':' '.' or '/'); plain names never pair;
//   - the same action word in both last segments ("open", "swipe"), not a generic one ("clicked", "viewed");
//   - one candidate each way: the lost name fits exactly one new name and that new name exactly one lost name;
//   - and the change says it renames: its message says rename or namespace, or says refactor, migrate or
//     move ... to together with what is renamed (analytics, tracking, telemetry, event, metric, pixel, name);
//     a bare "Refactor checkout screen" is a redesign, not a rename. Or two or more pairs make the same
//     swap of one segment (gallery -> photoEmbed).
// lost, fresh: names; message: the change's own message. Returns [{ from, to, why }].
const ACTIONS = new Set(['open', 'close', 'swipe', 'scroll', 'share', 'like', 'unlike', 'save', 'delete', 'remove', 'add', 'select', 'play', 'pause', 'start', 'stop', 'submit', 'send', 'dismiss', 'expand', 'collapse', 'search', 'follow', 'unfollow', 'impression', 'load', 'copy', 'download', 'upload', 'edit', 'create', 'report', 'block', 'mute', 'pin', 'repost', 'reply', 'quote', 'login', 'logout', 'signup', 'subscribe', 'purchase', 'toggle', 'switch', 'enable', 'disable', 'accept', 'decline', 'skip', 'complete', 'finish', 'fail', 'retry', 'refresh', 'zoom', 'drag', 'drop', 'navigate', 'dwell', 'hide', 'reveal', 'translate', 'bookmark', 'mention', 'embed', 'preview']);
const segs = n => String(n).split(/[:./]/).filter(Boolean);
const stem = w => w.replace(/(ed|ing)$/, '').replace(/([^s])s$/, '$1');
const words = s => String(s).replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(w => w.length >= 3).map(stem);
export function pairRenames(lost, fresh, message = '') {
  const said = /\b(renam\w*|namespac\w*)/i.test(message) || (/\b(refactor\w*|migrat\w*|mov(e|ed|es|ing)\b[^.\n]{0,60}\bto\b)/i.test(message) && /\b(analytics?|tracking|tracks?|telemetry|events?|metrics?|pixels?|names?)\b/i.test(message));
  const ns = n => (segs(n).length > 1 ? segs(n)[0] : '');
  const acts = n => new Set(words(segs(n).pop()).filter(w => ACTIONS.has(w)));
  const fits = (a, b) => {
    if (!ns(a) || ns(a) !== ns(b) || a === b) return false;
    const x = acts(a);
    return [...acts(b)].some(w => x.has(w));
  };
  const pairs = [];
  for (const a of lost) {
    const to = fresh.filter(b => fits(a, b));
    if (to.length !== 1 || lost.filter(x => fits(x, to[0])).length !== 1) continue;
    pairs.push({ from: a, to: to[0] });
  }
  // the swap of one middle segment a pair makes (gallery -> photoEmbed), counted across pairs
  const swap = p => {
    const x = segs(p.from);
    const y = segs(p.to);
    if (x.length !== y.length || x.length < 3) return '';
    const d = x.slice(0, -1).map((s, i) => (s !== y[i] ? `${s} to ${y[i]}` : '')).filter(Boolean);
    return d.length === 1 ? d[0] : '';
  };
  const swaps = new Map();
  for (const p of pairs) if (swap(p)) swaps.set(swap(p), (swaps.get(swap(p)) || 0) + 1);
  return pairs
    .filter(p => said || (swap(p) && swaps.get(swap(p)) >= 2))
    .map(p => ({ ...p, why: said ? "the change's own message says it renames or moves names" : `the same swap (${swap(p)}) in ${swaps.get(swap(p))} names` }));
}
