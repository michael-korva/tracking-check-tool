// One patch with every tracking fix for a pull request, ready to apply onto it. A fix goes in only if it
// passes all of these, in order:
//   1. the hard floor, no model: each edit matches the code exactly and its brackets balance, it touches
//      no migration, schema, route, controller or model (scope.mjs), and it never writes to or deletes
//      the app's stored data;
//   2. then either the fast path, no model: in every non-test file the only lines that change are
//      tracking calls with plain arguments (the rest of the code reads exactly as before), or
//   3. the safety gate: one model call reads the fix's diff, with the code around it, and must answer
//      that it changes no app behaviour. Any doubt, any unclear answer, or no model at all: held back.
// The whole patch must then apply cleanly to the pull request's code (git apply --check).
// (This replaces ~500 lines of rules that tried to prove "only tracking changed" in six languages.)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { applyEdits, changesExistingTracking, existingTestEdits, lostLines } from './track.mjs';
import { verifyEdit, balance } from './pr-check.mjs';
import { fnName, net } from './discover.mjs';
import { runAgent, extractJson } from './agent.mjs';
import { scopeBreaks, TRACKING_WORDS as TRACKING, SENDS as SENDS_RE, testPath } from './scope.mjs';

const COMMENT = /^\s*(\/\/|\/\*|\*|#(?![\w(])|<!--)/;
const CALLEE = /^(?:await\s+|try\??\s+|_\s*=\s*)?((?:[A-Za-z_$][\w$]*(?:\(\))?)(?:\??\.[A-Za-z_$][\w$]*(?:\(\))?)*)\s*\(/;
const MACRO = /^((?:[A-Za-z_]\w*::)*[A-Za-z_]\w*!)\s*\(/;
export const isSendStart = l => {
  const t = l.trim();
  const m = CALLEE.exec(t) || MACRO.exec(t);
  return !!m && (TRACKING.test(m[1]) || SENDS_RE.test(t));
};
// An edit that starts inside a tracking call already open above it in the file: that call's opening line, else ''.
export function openSendAbove(fileText, original) {
  const text = String(fileText ?? '');
  const first = String(original ?? '').split('\n').find(l => l.trim());
  const at = first ? text.indexOf(String(original ?? '')) : -1;
  if (at < 0) return '';
  let d = 0;
  for (let i = at - 1; i >= 0 && at - i < 4000; i--) {
    const ch = text[i];
    if (')}]'.includes(ch)) d++;
    else if ('({['.includes(ch)) {
      if (d > 0) {
        d--;
        continue;
      }
      if (ch !== '(') continue;
      const lineStart = text.lastIndexOf('\n', i) + 1;
      const line = text.slice(lineStart, text.indexOf('\n', i) < 0 ? text.length : text.indexOf('\n', i));
      return isSendStart(line) ? line.slice(0, i - lineStart + 1) : '';
    }
  }
  return '';
}
// The lines of every tracking call in a piece of code: [line, true for an argument line after the opening line].
export function sendSpanLines(text, { withRole = false } = {}) {
  const L = String(text ?? '').split('\n');
  const out = [];
  const add = (l, inArgs) => out.push(withRole ? [l, inArgs] : l);
  for (let i = 0; i < L.length; i++) {
    if (!isSendStart(L[i])) continue;
    let d = net(L[i]);
    add(L[i], false);
    while (d > 0 && i + 1 < L.length) {
      i++;
      d += net(L[i]);
      add(L[i], true);
    }
  }
  return out;
}

// ---- 1. the hard floor -------------------------------------------------------------------------
// Writes to data that outlives the process: device storage, a database or ORM, a cache server, a file,
// a cookie. An in-memory collection (a Set or Map's delete, set or clear, a local array) is not stored
// data: `listeners.delete(listener)` changes nothing that is saved.
const STORE_WRITE = new RegExp([
  '\\b(UserDefaults|localStorage|sessionStorage|SharedPreferences|AsyncStorage|Keychain|indexedDB)\\b',
  '\\b(setItem|removeItem|removePersistentDomain)\\s*\\(',
  'removeValue\\s*\\(\\s*forKey|removeObject\\s*\\(\\s*forKey|\\.edit\\s*\\(\\s*\\)',
  '\\.(save|persist|destroy|upsert|saveAndFlush|bulkCreate|bulk_create|commit)\\s*\\(',
  '\\b(prisma|db|database|knex|trx|tx|em|entityManager|repository|repo|\\w+Repository|\\w+Repo|\\w+Dao|dao|objects|model|Model|supabase|firestore|redis|bucket|s3)\\b[\\w.?]*\\.(insert|update|delete|remove|create|set|del|put|upsert|destroy|increment|decrement)\\w*\\s*\\(',
  '\\b(insertInto|deleteFrom|updateTable|executeUpdate|execSQL|setDoc|addDoc|updateDoc|deleteDoc)\\s*\\(',
  '\\b(INSERT\\s+INTO|UPDATE\\s+\\w+\\s+SET|DELETE\\s+FROM)\\b',
  '\\bfs\\w*\\.(writeFile|appendFile|unlink|rm|rmdir|rename|truncate)\\w*\\s*\\(',
  'document\\.cookie\\s*=|\\bcookies?\\.(set|remove|delete)\\s*\\(',
  'store\\.\\w+\\??\\.\\s*(remove\\w*|set\\w*|delete\\w*|clear)\\s*\\(|store\\.\\w+\\s*=[^=]',
].join('|'));
const sig = l => l.replace(/\s+/g, '').replace(/\{$/, '');
const placeOf = (lines, i) => {
  for (let j = i; j >= 0; j--) {
    const n = fnName(lines[j] || '');
    if (n) return n;
  }
  return '';
};
// lines a fix adds, outside tests, that write to or delete the app's saved data
export function storeWrites(edits) {
  return (edits || [])
    .filter(e => !testPath(e.file || ''))
    .flatMap(e => {
      const o = new Set(String(e.original ?? '').split('\n').map(sig));
      const r = String(e.replacement ?? '').split('\n');
      return r.map((l, i) => ({ l, where: placeOf(r, i), file: e.file })).filter(x => !o.has(sig(x.l)) && STORE_WRITE.test(x.l) && !COMMENT.test(x.l));
    });
}
// '' when the fix passes the floor, else why not
// allowServer: the team asked for database or server changes, so the scope rule (migrations, schema,
// routes, models) is lifted; stored-data writes and everything after stay as they are
export function floorReason(edits, read, { allowServer = false } = {}) {
  const scope = allowServer ? null : scopeBreaks(edits)[0];
  if (scope) return `${scope.file}: ${scope.why}`;
  const store = storeWrites(edits)[0];
  if (store) return `it writes to or deletes the app's saved data${store.where ? ` in ${store.where}` : ''} (\`${store.l.trim().slice(0, 90)}\`); a tracking fix never changes stored data`;
  for (const e of edits) {
    const text = read(e.file);
    if (text == null) continue; // a new file: nothing to match
    const v = verifyEdit(text, e);
    if (!v.ok) return v.why;
  }
  const applied = applyEdits(edits, read);
  if (!applied.ok) return applied.why;
  // Brackets are judged on the whole change to each file, never one hunk at a time: an opening line
  // in one hunk and its closing line in the next are one balanced change. A file passes when all its
  // edits together, or the whole file before and after, open and close the same brackets.
  for (const f of applied.files) {
    const mine = edits.filter(e => e.file === f.file);
    const together = balance(mine.map(e => String(e.original ?? '')).join('\n')) === balance(mine.map(e => String(e.replacement ?? '')).join('\n'));
    if (!together && balance(read(f.file) ?? '') !== balance(f.content)) return `${f.file}: its brackets do not balance`;
  }
  return '';
}

// ---- 2. the fast path: nothing but tracking calls with plain arguments changes ------------------
// The code with its tracking calls, comments and blank lines taken out, one trimmed line per entry.
const withoutSends = text => {
  const sends = new Set();
  const L = String(text ?? '').split('\n');
  for (let i = 0; i < L.length; i++) {
    if (!isSendStart(L[i])) continue;
    let d = net(L[i]);
    sends.add(i);
    while (d > 0 && i + 1 < L.length) sends.add(++i), (d += net(L[i]));
  }
  return L.filter((l, i) => !sends.has(i) && l.trim() && !COMMENT.test(l)).map(l => l.trim());
};
// plain arguments: values and names only, no call, closure or assignment (strings ignored)
const plainArgs = (line, opening) => {
  let t = line.replace(/(['"`])(?:\\.|(?!\1).)*\1/g, '""');
  if (opening) t = t.slice(t.indexOf('(') + 1);
  return !/=>|->|\bfunction\b|\|[\w&]|[\w$\])]\s*\(|(^|[^=!<>:])=(?!=)|\+\+|--/.test(t.replace(/^\s*[\w"]+\s*:(?!:)/, ''));
};
// Analytics calls that can reload feature flags or change who the person is, or which group they are in:
// an added or changed one always goes to the safety gate.
export const IDENTITY_CALL = /\.(identify|group|alias|reset|setPersonProperties\w*|setGroupProperties\w*|reloadFeatureFlags)\s*\(|\bpeople\.set\w*\s*\(|(^|[^\w$.])(identify|alias|setPersonProperties\w*)\s*\(/;
// Only tracking calls change, and only by being added: every tracking line already there stays (spacing
// aside), and no added line calls identify, group, alias, reset or sets person properties. Anything else
// is for the safety gate (a fix that corrects an existing call's arguments goes there too).
export function onlySendsChange(edits, read) {
  const app = (edits || []).filter(e => !testPath(e.file || ''));
  if (!app.length) return false;
  return app.every(e => {
    const opener = openSendAbove(read(e.file), e.original);
    const withOpener = side => (opener ? `${opener}\n${e[side] ?? ''}` : String(e[side] ?? ''));
    if (JSON.stringify(withoutSends(withOpener('original'))) !== JSON.stringify(withoutSends(withOpener('replacement')))) return false;
    const tracking = new Set(sendSpanLines(withOpener('original')));
    if (lostLines(withOpener('original'), withOpener('replacement')).some(x => tracking.has(x.line) && x.line.trim() && !COMMENT.test(x.line))) return false;
    const before = new Set(withOpener('original').split('\n').map(l => l.trim()));
    if (withOpener('replacement').split('\n').some(l => !before.has(l.trim()) && !COMMENT.test(l) && IDENTITY_CALL.test(l))) return false;
    return sendSpanLines(withOpener('replacement'), { withRole: true }).every(([l, inArgs]) => before.has(l.trim()) || COMMENT.test(l) || plainArgs(l, !inArgs));
  });
}

// ---- 3. the safety gate -------------------------------------------------------------------------
// A fix's diff for the files it touches outside tests, with the code around each change (the whole
// function where git can tell, else 12 lines either side), at most 14,000 characters.
const diffFiles = (pairs, args) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-patch-'));
  let out = '';
  try {
    for (const { file, before, after } of pairs) {
      const a = path.join(dir, 'a', file);
      const b = path.join(dir, 'b', file);
      fs.mkdirSync(path.dirname(b), { recursive: true });
      fs.writeFileSync(b, after);
      if (before != null) {
        fs.mkdirSync(path.dirname(a), { recursive: true });
        fs.writeFileSync(a, before);
      }
      try {
        execFileSync('git', ['-C', dir, 'diff', '--no-index', '--no-color', ...args, before != null ? `a/${file}` : '/dev/null', `b/${file}`], { encoding: 'utf8' });
      } catch (e) {
        out += String(e.stdout || '').replaceAll(`a/a/${file}`, `a/${file}`).replaceAll(`b/b/${file}`, `b/${file}`); // exits 1 when the files differ
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  return out;
};
// What the safety gate reads: every changed code file first, and never cut (a helper added further down
// a file was once cut off, and the gate held a correct change for it); with too much code, less context
// around each hunk, never fewer hunks. Documentation and generated files follow only if there is room,
// else they are named.
export const GATE_DIFF_LIMIT = 60000;
const DOC_OR_GENERATED = /\.(md|mdx|txt|rst|adoc|json|ya?ml|lock|snap|svg|csv)$|(^|\/)(docs?|generated|__generated__|dist|build)\/|(^|\/)CHANGELOG/i;
export function fixDiff(edits, read) {
  const applied = applyEdits(edits, read);
  if (!applied.ok) return '';
  const pairs = applied.files.filter(f => !testPath(f.file)).map(f => ({ file: f.file, before: read(f.file), after: f.content }));
  const code = pairs.filter(p => !DOC_OR_GENERATED.test(p.file));
  const rest = pairs.filter(p => DOC_OR_GENERATED.test(p.file));
  let out = diffFiles(code, ['-W']);
  if (out.length > GATE_DIFF_LIMIT) out = diffFiles(code, ['-U12']);
  const restDiff = rest.length ? diffFiles(rest, ['-U3']) : '';
  if (out.length + restDiff.length <= GATE_DIFF_LIMIT) out += restDiff;
  else out += `\n[${rest.length} documentation or generated file(s) also changed, not shown here: ${rest.map(p => p.file).join(', ')}]\n`;
  return out;
}
export const GATE_PROMPT = diff => `This is a proposed tracking change. It is meant to add or correct the app's analytics or telemetry (tracking) and nothing else. Decide whether it changes anything except tracking. Below is its diff for every file it touches outside tests, with the code around each change.

SAFE only if the fix changes no app behaviour at all: no UI, layout or copy; no control flow, condition, early return, guard or error handling; no state change; no stored data; no change to the signature of an existing function, prop or API that other code calls. Mechanical changes that the tracking edit needs are safe: adding "return" in front of an expression because a tracking call now comes before it; removing an import, variable or effect that only the tracking used; widening a private helper's visibility; adding an optional callback prop that only carries tracking; opening an inline event handler into a block while keeping its original statement unchanged; values computed only to be sent. Two cases are safe when the app's behaviour is otherwise unchanged: (a) adding an optional callback prop or parameter that only carries tracking (for example \`onSaveAction?: () => void\`), even though it touches a signature; (b) wrapping a tracking call in try/catch so a tracking error cannot break the app; (c) an optional parameter or argument that only carries tracking context into a function (an analytics id, a source label) is safe: the function does the same whether it is passed or left out, so it is not a signature change that matters; (d) adding or editing pure observability or server-logging calls (for example \`Log.alert\`, \`logger.error\`, \`Sentry.captureException\`); removing or skipping one is safe only when it is a duplicate report of an error that is still reported, and the error itself behaves exactly as before (the same value returned or the same error thrown); removing or skipping the only report of an error disables existing tracking and is unsafe; (e) changing the parameter type of an internal helper whose only job is recording telemetry or span fields, when its every caller is updated in the same fix; (f) a tracking call is not unsafe because of a possible nil or null value when the surrounding code already sets that value or falls back to a safe default or no-op (an optional chain, a default such as ?? {}, a nil check above, a no-op stand-in): judge the code as written, not an imagined nil; (g) adding a prop that only carries tracking context to an internal component, optional, or required with every internal caller updated in the same change, is safe when nothing the component renders or does changes.

UNSAFE also: any edit that can change how feature flags are evaluated, including adding, moving or calling earlier an analytics SDK call that reloads flags (for example identify, group, alias, reset, or setting person or group properties); and any edit that silently disables, bypasses or removes analytics or experiment tracking that already exists (for example an early return added to a shared tracking or experiment hook so that it stops recording).

UNSAFE on any app behaviour change, removed guard or early exit, signature change on an existing function or prop (except the safe cases (a), (c), (e) and (g) above), stored-data write, UI or toast change, or ANY doubt. When unsafe, name the app line that changes, in plain words, never a test line.

Diff:
${diff}

Reply with only this JSON: {"safe": true | false, "reason": "one plain sentence; for unsafe, name the app line"}`;
// what one safety-gate call may spend; every caller keeps this much back for it
export const GATE_USD = 0.03;
export async function judgePatchSafety({ diff, key, model, price, endpoint, maxUsd = GATE_USD, agent = runAgent }) {
  const r = await agent({ key, model, price, maxUsd, maxSteps: 1, ...(endpoint ? { endpoint } : {}), system: 'You review code changes for safety. Reply with only the JSON asked for.', prompt: GATE_PROMPT(diff) });
  const j = extractJson(r.text || '');
  if (!j || typeof j.safe !== 'boolean') return { safe: false, reason: `the safety check gave no clear answer${r.stopped ? ` (${r.stopped})` : ''}, so it is held back`, usd: r.usd };
  return { safe: j.safe, reason: String(j.reason || '').slice(0, 300) || (j.safe ? 'changes tracking only' : 'it changes app behaviour'), usd: r.usd };
}
// Every fix's verdict, before the review is written: { key: { safe, reason, via: 'floor' | 'fast' | 'gate' | 'offline', usd } }.
// judge(diff) is the safety gate (judgePatchSafety with a key and model); without one, a fix that needs it is held back.
export async function judgeFixes({ fixes, readFile, judge = null, allowServer = false }) {
  const out = {};
  for (const fx of fixes) {
    const edits = fx.edits || [];
    if (!edits.length) continue;
    const floor = floorReason(edits, readFile, { allowServer });
    if (floor) out[fx.key] = { safe: false, reason: floor, via: 'floor', usd: 0 };
    else if (onlySendsChange(edits, readFile)) out[fx.key] = { safe: true, reason: 'only tracking calls change', via: 'fast', usd: 0 };
    else if (!judge) out[fx.key] = { safe: false, reason: OFFLINE, via: 'offline', usd: 0 };
    else out[fx.key] = { ...(await judge(fixDiff(edits, readFile))), via: 'gate' };
    // test edits are checked after the app files pass, so a held-back reason always names app code first
    const smuggled = out[fx.key].safe && testSendLogic(edits, readFile);
    if (smuggled) out[fx.key] = { ...out[fx.key], safe: false, reason: `a test edit puts app logic inside a tracking call (\`${smuggled.trim().slice(0, 90)}\`)` };
  }
  return out;
}
// The first line a test edit adds inside a tracking call that is more than plain values (a closure, a
// call, an assignment), else ''. Test files are not app code, but a tracking call is not a place for logic.
export function testSendLogic(edits, read) {
  for (const e of edits || []) {
    if (!testPath(e.file || '')) continue;
    const opener = openSendAbove(read(e.file), e.original);
    const withOpener = side => (opener ? `${opener}\n${e[side] ?? ''}` : String(e[side] ?? ''));
    const before = new Set(withOpener('original').split('\n').map(l => l.trim()));
    const bad = sendSpanLines(withOpener('replacement'), { withRole: true }).find(([l, inArgs]) => !before.has(l.trim()) && !COMMENT.test(l) && !plainArgs(l, !inArgs));
    if (bad) return bad[0];
  }
  return '';
}
const OFFLINE = 'it changes more than tracking calls, and the safety check needs a model to read it';

// fixes: [{ key, plain, edits }]. readFile(path): the file on the pull request's code, or null.
// verdicts: from judgeFixes; a fix with none is checked here without a model (floor and fast path only).
export function buildPatch({ fixes, readFile: readRaw, repo = null, head = null, verdicts = {}, allowServer = false }) {
  const seen = new Map();
  const readFile = f => (seen.has(f) ? seen.get(f) : (seen.set(f, readRaw(f)), seen.get(f)));
  const acc = new Map();
  const read = f => (acc.has(f) ? acc.get(f) : readFile(f));
  const included = [];
  const withheld = [];
  for (const fx of fixes) {
    const edits = fx.edits || [];
    if (!edits.length) continue;
    // each fix is placed on the code as the fixes before it left it
    const floor = floorReason(edits, read, { allowServer });
    // app files first (floor, fast path or the gate's verdict), then the test edits
    const app = floor ? { safe: false, reason: floor } : onlySendsChange(edits, read) ? { safe: true } : verdicts[fx.key] || { safe: false, reason: OFFLINE };
    const smuggled = app.safe && testSendLogic(edits, read);
    const v = smuggled ? { safe: false, reason: `a test edit puts app logic inside a tracking call (\`${smuggled.trim().slice(0, 90)}\`)` } : app;
    if (!v.safe) {
      withheld.push({ key: fx.key, plain: fx.plain, why: v.reason });
      continue;
    }
    const applied = applyEdits(edits, read);
    for (const f of applied.files) acc.set(f.file, f.content);
    included.push({ key: fx.key, plain: fx.plain, files: [...new Set(edits.map(e => e.file))] });
  }
  if (!acc.size) return { patch: '', included, withheld, applies: null };
  const patch = diffFiles([...acc].map(([file, after]) => ({ file, before: readFile(file), after })), ['-U3']);
  // it must apply to the pull request's own code, checked without touching any checkout
  let applies = null;
  if (repo && head) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-apply-'));
    try {
      const pf = path.join(dir, 'fix.patch');
      fs.writeFileSync(pf, patch);
      const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
      execFileSync('git', ['-C', repo, 'read-tree', head], { env, stdio: 'ignore' });
      execFileSync('git', ['-C', repo, 'apply', '--cached', '--check', pf], { env, stdio: ['ignore', 'ignore', 'pipe'] });
      applies = true;
    } catch (e) {
      applies = String(e.stderr || 'does not apply').trim().slice(0, 300);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  return { patch, included, withheld, applies };
}

// One safety wall for tracking that is written, wherever it is written (#1 tc track with or without
// tests, #2 A/B setup, the evaluation runs): first, with no model, tracking that already exists is left
// as it was and an existing test only gains stand-in functions (rules; finishImpl passes rules: false
// because its own checks already report both); then the floor, the fast path, the one-call gate (held
// back when there is no model), the test-edit check, then the patch. { safe, why, patch, verdict, usd }
export async function safetyWall({ edits, readFile, allowServer = false, key = null, model, price, endpoint, maxUsd = GATE_USD, agent, rules = true }) {
  const ruleWhy = rules ? trackingRuleBreak(edits, readFile) : '';
  if (ruleWhy) return { safe: false, why: ruleWhy, patch: '', verdict: { safe: false, reason: ruleWhy, via: 'rule', usd: 0 }, usd: 0 };
  const fix = { key: 'track', plain: 'the tracking', edits };
  let usd = 0;
  const judge = !key ? null : async diff => {
    const r = await judgePatchSafety({ diff, key, model, price, endpoint, maxUsd, agent });
    usd += r.usd || 0;
    return r;
  };
  const verdicts = await judgeFixes({ fixes: [fix], readFile, judge, allowServer });
  const p = buildPatch({ fixes: [fix], readFile, verdicts, allowServer });
  const why = p.withheld[0]?.why || (p.included.length ? '' : 'nothing could be placed');
  return { safe: !why, why, patch: p.patch, verdict: verdicts.track || null, usd };
}
// Why written tracking breaks the two no-model rules of a new change, else '': it rewrites or removes
// tracking that already exists, or edits an existing test beyond adding a missing stand-in function.
export function trackingRuleBreak(edits, readFile) {
  const moved = changesExistingTracking(edits);
  if (moved.length) return `it rewrites tracking that already exists: ${moved[0].file}:${moved[0].line} (\`${moved[0].text.slice(0, 90)}\`); leave tracking that is already there exactly as it was`;
  const test = existingTestEdits(edits, readFile).find(x => !x.ok);
  if (test) return `${test.file}:${test.start_line}: ${test.why}; the only change allowed to an existing test is adding a missing stand-in function`;
  return '';
}
