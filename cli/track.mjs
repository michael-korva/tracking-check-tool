// Setting up the tracking for something a team is about to ship. Two small jobs, with a person in
// between. First the model proposes a card: what will be counted, once per what, with examples that
// must count and one that must not. The person corrects or approves it; the approved card is the
// source of truth. Then the model implements exactly that card: the tracking code in the
// codebase's own style and a test whose expectations are the card's examples, word for word.
// Ordinary code, not a model, decides from the test run whether the code does what the card says.
import { runAgent, extractJson } from './agent.mjs';
import { verifyEdit } from './pr-check.mjs';
import { safeTestPath, atComparison } from './prove.mjs';
import { scopeBreaks, SCOPE_RULE, isTestFile, SENDS } from './scope.mjs';
import { withGuide } from './guide.mjs';

// noTests: the project is not tested here, so nothing on the card leans on its tests.
export const cardPrompt = ({ ask, definitions = '', noTests = false, guide = '' }) => withGuide(`A team is about to ship something and wants it measured. Propose exactly what should be counted, for them to approve. You can read the code with your tools (side "now" is the code as it is today).

What they asked for, in their words:
${ask}
${definitions ? `\nThe team keeps what its numbers mean in one file, and that file is the source of truth. These entries are near what is asked:\n${definitions}\n\nReuse a name and a meaning that is already there. Never redefine a "confirmed" entry: if what is asked needs a confirmed entry to mean something else, say so in "question" and propose a new event beside it.\n` : ''}
Do this:
1. Find the action in the code: the screen, the control, the handler, and what happens after it (a request, a navigation). Pick the place that covers the whole action and the whole audience the team named, not a narrower case (one screen size, one part of the screen, one of several ways in, signed-in people only) unless they asked for that.
2. Check whether it is already counted by an existing event. If it is, say so in "already" and propose nothing new.
3. Find how this codebase names and sends events: open one to three existing examples of the same kind (an event, a metric, an experiment's exposure) for nearby features, see what they carry (which fields a chart would split by), and follow exactly how they are sent and registered (an event enum, type map or schema, a list of experiments that are tracked, a metrics documentation file). Event names and field values on the card are the text actually sent: where the code uses a constant, open its definition and write the value it holds, not the constant's name. If the constant comes from a package, its definition is on side "installed" (the installed packages) when that side is offered.
4. Propose one event, or the fewest that answer what they asked.

The card says what is counted, not how it is built: never ask for new database tables, outboxes, queues, routes or delivery guarantees; it is sent the way this codebase already sends events. If that way can lose or repeat a record now and then, say so briefly in "question" and still propose the event: never hold the card back for it.

For each event give examples: concrete situations a person can picture, each with exactly what should be recorded. At least one that counts, and at least one nearby situation that must NOT count (the action cancelled, a failure, the screen merely shown again). Where the team's words leave it open what counts (the tap or the success; once per visit or every time), do not decide silently: put the choice in "question" with both options, and write the examples for the option you recommend.

When the card is ready, call submit_card once with it, in this shape (the tool checks it and tells you what is missing; never type the card as text):
{"already": "the existing event that already counts this, or empty", "events": [{"event": "the name, in this codebase's style", "counts": "one sentence: whose action, which occurrence, at what moment", "once_per": "what makes two records the same thing counted twice (an identity such as a run, a session or a click, never how the record is delivered or stored)", "fields": {"field": "what its value means and where it comes from"}, "examples": [{"name": "short name of the situation", "does": "what the person does, step by step", "expect": {"event": "the event name", "count": 1, "fields": {"field": "the exact value expected in this example"}}}]}], "question": "the one choice that would change the count, with both options, or empty", "modeled_on": "path:line of the existing tracking you followed"}`, guide);

export const checksRepairPrompt = (card, impl, failing) => `You implemented the approved measurement below, and with your change every example on the card comes out right. The project's own checks were then run on your whole change, and the ones below failed. Correct the change so they pass and the examples still come out right.

The approved card (it cannot change):
${JSON.stringify(card, null, 1)}

Your edits:
${JSON.stringify(impl.edits, null, 1)}

Your test, at ${impl.test.file}:
${impl.test.content}

The checks that failed:
${failing.map(c => `## ${c.name}\n${c.output}`).join('\n\n')}

- Never edit a file a tool generates: the generator is run for you. If the generator itself failed, the cause is in your source or your test (a name that must be unique, a query that does not match the schema).
- If one of the project's existing tests fails only because its stand-in for an object lacks something you added, add an edit that corrects the stand-in in that test file. Never delete an existing test or weaken what it checks. If an existing test fails because your code changed what the app does for it, correct your code.
- One test per example on the card, named exactly as the example, and no others. Never change what an example expects.
- "edits" in your reply is the complete list, each quoting lines exactly as they are on side now (today's code, without your earlier edits).

Reply with only this JSON, in exactly this shape: {"edits": [{"file": "path", "start_line": 0, "original": "the exact current lines on side now", "replacement": "the new lines"}], "test": {"file": "${impl.test.file}", "content": "the whole corrected file"}, "boundary": {"call": "", "file": "", "line": 0}, "why_not": ""}`;

// The examples as the card states them, and as the test file carries them. They must be the same:
// a test that passes against different expectations proves nothing about the card.
export const expectedOf = card => Object.fromEntries((card.events || []).flatMap(e => e.examples || []).map(x => [x.name, x.expect]));
export function expectedInTest(content) {
  const m = /\/\/ EXPECTED-START\s*\n\s*const EXPECTED\s*=\s*([\s\S]*?);?\s*\n\s*\/\/ EXPECTED-END/.exec(String(content || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch {
    return null;
  }
}
const same = (a, b) => JSON.stringify(sortKeys(a)) === JSON.stringify(sortKeys(b));
const sortKeys = v => (Array.isArray(v) ? v.map(sortKeys) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sortKeys(v[k])])) : v);
export const keepsTheCard = (card, content) => same(expectedOf(card), expectedInTest(content));

// Apply the edits to the files' text. Every edit has to quote lines that are really there.
export function applyEdits(edits, readFile) {
  const byFile = new Map();
  for (const e of edits || []) byFile.set(e.file, [...(byFile.get(e.file) || []), e]);
  const files = [];
  for (const [file, list] of byFile) {
    let text = readFile(file);
    // a new file: one edit that creates it
    if (text == null && list.length === 1 && list[0].create) {
      files.push({ file, content: String(list[0].replacement ?? '') });
      continue;
    }
    if (text == null) return { ok: false, why: `${file} does not exist` };
    const placed = [];
    for (const e of list) {
      const v = verifyEdit(text, e);
      if (!v.ok) return { ok: false, why: `${file}: ${v.why}` };
      placed.push({ ...v });
    }
    // bottom-up, so earlier line numbers stay true
    const lines = text.replace(/\r/g, '').split('\n');
    for (const v of placed.sort((a, b) => b.start_line - a.start_line)) lines.splice(v.start_line - 1, v.end_line - v.start_line + 1, ...v.replacement.split('\n'));
    files.push({ file, content: lines.join('\n') });
  }
  return { ok: true, files };
}

// One run, example by example, read from the project's own test report and nothing else.
// "right": the example's test passed. "wrong": it failed at a comparison (the action was done and
// what was sent did not match). "could not run": it failed some other way, or is missing.
// Nothing has to be printed or marked in the test for this.
export function readTrackRun(card, run) {
  const names = Object.keys(expectedOf(card));
  const examples = names.map(name => {
    const status = run?.ran ? run.tests[name] : undefined;
    const raw = String(run?.messages?.[name] || '');
    const result = status === 'passed' ? 'right' : status === 'failed' && raw && atComparison(raw) ? 'wrong' : 'could not run';
    return { name, result, message: result === 'right' ? '' : String(raw || run?.error || (status ? '' : 'not found in the run')).split('\n    at ')[0].replace(/\u001b\[[0-9;]*m/g, '').slice(0, 500) };
  });
  const state = examples.every(e => e.result === 'right') ? 'right' : examples.some(e => e.result === 'could not run') ? 'could not run' : 'wrong';
  return { state, examples };
}

const ask = async (prompt, { tools, key, model, price, maxUsd, endpoint }) => {
  const r = await runAgent({ key, model, price, maxUsd, tools, prompt, ...(endpoint ? { endpoint } : {}), system: 'You are a careful engineer with read-only tools. When you are done, reply with only the JSON and no tool call.' });
  return { j: extractJson(r.text || ''), raw: r.text || '', usd: r.usd, stopped: r.stopped };
};

// A card is usable when it names an event that already counts this, or lists events that each have a
// name and at least one example.
export const cardProblem = card => {
  if (!card || typeof card !== 'object' || Array.isArray(card)) return 'the card must be one object';
  if (card.already && !(card.events || []).length) return '';
  if (!Array.isArray(card.events) || !card.events.length) return 'events is missing or empty';
  const bad = card.events.findIndex(e => !e?.event || !Array.isArray(e.examples) || !e.examples.length);
  if (bad >= 0) return `events[${bad}] needs "event" and at least one example`;
  return '';
};
const str = { type: 'string' };
// The card is handed over through a tool, never typed as text: the arguments arrive as one parsed object
// (a parse error or a missing part goes back to the model to correct), in the shape the rest of the flow
// reads (events, examples, already, question).
export const SUBMIT_CARD = {
  type: 'function',
  function: {
    name: 'submit_card',
    description: 'Hand over the finished card. Call it once; it says if anything is missing.',
    parameters: {
      type: 'object',
      properties: {
        already: str,
        events: { type: 'array', items: { type: 'object', properties: { event: str, counts: str, once_per: str, fields: { type: 'object' }, examples: { type: 'array', items: { type: 'object', properties: { name: str, does: str, expect: { type: 'object' } } } } }, required: ['event', 'examples'] } },
        question: str,
        modeled_on: str,
      },
    },
  },
};
// guide: the team's tracking/guide.md text (cli/guide.mjs), '' when there is none
export async function proposeCard({ ask: words, definitions = '', noTests = false, guide = '', tools = { impl: {}, defs: [] }, ...m }) {
  let submitted = null;
  const withSubmit = {
    defs: [...tools.defs, SUBMIT_CARD],
    impl: { ...tools.impl, submit_card: card => {
      const why = cardProblem(card);
      if (why) return `not accepted: ${why}. Correct it and call submit_card again.`;
      submitted = card;
      return 'card received. Reply with the word done and no tool call.';
    } },
  };
  const r = await ask(cardPrompt({ ask: words, definitions, noTests, guide }), { ...m, tools: withSubmit });
  // the card as handed over; a card typed as text instead is taken only if it parses and is complete
  const card = submitted || (r.j && !cardProblem(r.j) ? r.j : null);
  return { card, raw: submitted ? JSON.stringify(submitted, null, 1) : r.raw, via: submitted ? 'tool' : card ? 'text' : '', usd: r.usd };
}

// ---------------------------------------------------------------------------------------------
// Three things ordinary code checks after the examples come out right.

export { isTestFile };

// 1. Edits to a team's existing tests. The only edit allowed without a person is adding a missing
// stand-in function ("name: jest.fn()," or Vitest's "name: vi.fn(),") to an existing stand-in: every existing line stays, in
// order, and every added line is exactly that shape. Anything else needs a person.
export function existingTestEdits(edits, readFile) {
  const out = [];
  for (const e of edits || []) {
    if (!isTestFile(e.file) || readFile(e.file) == null) continue;
    const before = String(e.original).split('\n');
    const after = String(e.replacement).split('\n');
    let i = 0;
    const added = [];
    for (const line of after) {
      if (i < before.length && line === before[i]) i++;
      else added.push(line);
    }
    const removed = i < before.length;
    const bad = added.filter(l => !/^\s*[A-Za-z_$][\w$]*:\s*(jest|vi)\.fn\(\),?\s*$/.test(l));
    out.push({ file: e.file, start_line: e.start_line, ok: !removed && !bad.length && added.length > 0, why: removed ? 'it removes or changes lines of an existing test' : bad.length ? `it adds more than a missing stand-in function: "${bad[0].trim().slice(0, 90)}"` : added.length ? '' : 'it changes nothing' });
  }
  return out;
}

// Tracking that already exists must be left as it was. An edit that removes or rewrites a line
// which already sends tracking changes numbers the card never mentioned, for every screen that
// uses that line. Lines are compared ignoring spacing, so re-wrapping is not a change.
export function changesExistingTracking(edits, sends = SENDS) {
  return (edits || []).filter(e => !isTestFile(e.file)).flatMap(e => lostLines(e.original, e.replacement).filter(x => sends.test(x.line)).map(x => ({ file: e.file, line: (e.start_line || 0) + x.i, text: x.line.trim().slice(0, 160) })));
}
// The lines of `original` that `replacement` no longer has, spacing ignored and each line kept once:
// [{ line, i }] with i the line's index in original.
export function lostLines(original, replacement) {
  const squash = l => l.replace(/\s+/g, '');
  const after = new Map();
  for (const l of String(replacement ?? '').split('\n')) after.set(squash(l), (after.get(squash(l)) || 0) + 1);
  const out = [];
  String(original ?? '').split('\n').forEach((line, i) => {
    const k = squash(line);
    if (after.get(k)) after.set(k, after.get(k) - 1);
    else out.push({ line, i });
  });
  return out;
}

// The project's own checks on the working copy, then on the patch exactly as it would be handed
// over, plus the rule above. Anything that is not plainly a pass is a failure.
export async function runAllChecks({ impl, applied, readFile, runChecks, allowServer = false }) {
  let checked = [];
  const outside = allowServer ? [] : scopeBreaks([...impl.edits, ...(impl.test ? [{ file: impl.test.file, create: true }] : [])]);
  if (outside.length) checked.push({ name: 'stays a tracking change', ok: false, output: `${outside.map(x => `${x.file}: ${x.why}`).join('\n')}\n${SCOPE_RULE} Remove these and send the event where this codebase already sends events; if that cannot count it, say what would be needed.` });
  const rule = existingTestEdits(impl.edits, readFile).filter(x => !x.ok);
  if (rule.length) checked.push({ name: 'edits to existing tests', ok: false, output: rule.map(x => `${x.file}:${x.start_line}: ${x.why}. The only change allowed to an existing test is adding a missing stand-in function (name: jest.fn(), or name: vi.fn(),) with every existing line left as it is.`).join('\n') });
  const moved = changesExistingTracking(impl.edits);
  if (moved.length) checked.push({ name: 'tracking that already exists is left as it was', ok: false, output: moved.map(x => `${x.file}:${x.line} already sends tracking and your edit removes or rewrites it: ${x.text}`).join('\n') + '\nOther screens rely on these lines. Leave them exactly as they are. If the card names an event or a field differently from what this code really sends, do not change the existing code to fit the card: reply with "why_not" saying what the code really sends.' });
  if (readFile(impl.test.file) != null) checked.push({ name: 'the new test is a new file', ok: false, output: `${impl.test.file} already exists. The test must be a new file.` });
  let generated;
  if (runChecks) {
    const working = await runChecks(impl.test, applied.files);
    generated = working.generated;
    checked.push(...working);
    if (checked.every(c => c.ok === true) && Array.isArray(generated)) {
      // the patch exactly as it would be handed over (edits, the test, the generator's files), on
      // a clean checkout with no generator run: what the team's own build will see
      const delivered = await runChecks(impl.test, [...applied.files, ...generated], { delivered: true });
      checked.push(...delivered.map(c => ({ ...c, name: `the patch as delivered, on a clean checkout: ${c.name}` })));
    }
  }
  if (Array.isArray(generated)) checked = Object.assign(checked, { generated });
  return { checked, failing: checked.filter(c => c.ok !== true) };
}

// 2. Can the test tell right code from wrong code? A separate job, which never sees the test,
// writes a few wrong versions of the change. Each is run against the test; one that leaves every
// example right was not caught, and the test is strengthened until it is.
export const wrongVersionsPrompt = ({ card, edits }) => `A team approved the measurement below, and the edits below implement it correctly. A test will guard it. Before the team trusts that test, we need to know it can tell the right code from wrong code. You will not see the test.

Write up to 5 wrong versions of the edits. Each is ONE realistic mistake an engineer could make implementing this card, small enough that the screen still works, and each must make at least one example on the card come out wrong (a different count, or a wrong field).

The approved card:
${JSON.stringify(card, null, 1)}

The correct edits (each quotes lines as they are on side "now", which is the code without them):
${JSON.stringify(edits, null, 1)}

Kinds of mistake. Write one version of EVERY kind that applies to this card before writing a second of any kind:
- Sent too early: recorded when the data arrives or the component first exists, not at the moment the card says (when the person sees it, or acts). This applies whenever the card's moment comes later than the first moment the data is there (a list fetched before its step is opened, a screen mounted before it is shown).
- Sent again: recorded on every render, every reopening or every repeat where the card says once.
- Sent when it must not count: the condition that excludes the card's "must not count" examples is dropped.
- A wrong value: a field is hard-coded, or taken from the wrong object (the destination where the card says the page, one group's value for every group).

Rules:
- Each wrong version is a complete list of edits against side "now" (not a change to the correct edits), quoting lines exactly as they are today with their line numbers. Read the files with your tools first. A file the correct edits create (marked "create") exists for every wrong version with the content shown: to make the mistake there, edit it by quoting its lines from that content.
- It must still run: change only what the mistake needs. Do not edit tests or files a tool generates.
- Name the card example that must come out wrong.

Reply with only this JSON:
{"versions": [{"name": "three or four words", "mistake": "one sentence a product person understands", "example": "the name of the card example that must come out wrong", "edits": [{"file": "path", "start_line": 0, "original": "the exact current lines on side now", "replacement": "the new lines"}]}]}`;

export const strengthenPrompt = (card, impl, survivors, lastTry = '') => `You wrote the test below for the approved measurement below. It passes on the correct code. It ALSO passes, with every example right, on the wrong versions of the code listed after it. So today it cannot tell the right code from those mistakes.

Change the test, and only the test, so that on each wrong version the named example comes out wrong, while every example still comes out right on the correct code.

The approved card (it cannot change):
${JSON.stringify(card, null, 1)}

The correct edits:
${JSON.stringify(impl.edits, null, 1)}

Your test, at ${impl.test.file}:
${impl.test.content}

The wrong versions it does not catch:
${JSON.stringify(survivors.map(s => ({ name: s.name, mistake: s.mistake, example_that_must_come_out_wrong: s.example, edits: s.edits })), null, 1)}
${lastTry ? `\nYour last attempt at a stronger test did not come out right on the correct code:\n${lastTry}\n` : ''}
How:
- Do the steps in the order a person does them, and make the test show the state the example describes before the moment that should be counted (the list really closed and reopened, the option really selected, the bigger image really bigger).
- Where the mistake is about WHEN something is sent, check the records at two moments: none (or the earlier number) just before the moment the card names, and the card's count after it.
- Where the mistake is that something is not applied (a treatment, a selection), check that it is applied on the screen before comparing the records.
- One test per example and no others, named exactly as the example. Never change what an example expects on the correct code. Put an added check before the final comparison of what was sent.
- Change only the tests of the examples named above, and shared helpers only as far as those tests need. Leave every other test exactly as it is: a new check added to an example nobody asked about is how a stronger test gets thrown away.
- Do not change the code under test.

Reply with only this JSON: {"test": {"file": "${impl.test.file}", "content": "the whole corrected file"}}`;

// created: the new files the correct change makes. They exist for every wrong version too (a wrong
// version of a new helper edits that helper), and are kept when a version leaves them alone.
export async function judgeWrongVersions({ card, test, versions, readFile, runTest, created = [] }) {
  const out = [];
  const made = new Map(created.filter(e => e.create).map(e => [e.file, String(e.replacement ?? '')]));
  const read = f => (made.has(f) ? made.get(f) : readFile(f));
  for (const v of versions) {
    const own = applyEdits(v.edits.map(e => (made.has(e.file) ? { ...e, create: false } : e)), read);
    const applied = own.ok ? { ...own, files: [...own.files, ...[...made].filter(([f]) => !own.files.some(x => x.file === f)).map(([file, content]) => ({ file, content }))] } : own;
    if (!applied.ok) {
      out.push({ name: v.name, mistake: v.mistake, example: v.example, state: 'does not apply', why: applied.why });
      continue;
    }
    const run = readTrackRun(card, await runTest(test, applied.files));
    const wrong = run.examples.filter(e => e.result === 'wrong').map(e => e.name);
    // caught: the example this version was written to break reached its comparison and failed.
    // If only some other example failed, the mistake itself was not shown to be detected, and that
    // is said. A version that only stops the screen from working is not a subtle mistake.
    const named = run.examples.some(e => e.name === v.example);
    const state = !wrong.length ? (run.state === 'right' ? 'not caught' : 'broke the screen, not judged') : !named || wrong.includes(v.example) ? 'caught' : 'caught only by a different example';
    out.push({ name: v.name, mistake: v.mistake, example: v.example, state, caught_by: wrong });
  }
  return out;
}

export async function hardenTest({ card, impl, readFile, runTest, rounds = 2, versions = null, onStep = () => {}, ...m }) {
  let usd = 0;
  if (!versions) {
    const w = await ask(wrongVersionsPrompt({ card, edits: impl.edits }), m);
    usd += w.usd;
    versions = (w.j?.versions || []).filter(v => v && v.name && Array.isArray(v.edits) && v.edits.length && !v.edits.some(e => isTestFile(e.file))).slice(0, 5);
    onStep({ step: 'wrong versions', raw: w.raw, versions });
  }
  let test = impl.test;
  let judged = await judgeWrongVersions({ card, test, versions, readFile, runTest, created: impl.edits });
  const first = judged;
  onStep({ step: 'judged', n: 0, judged });
  const real = applyEdits(impl.edits, readFile);
  let lastTry = '';
  for (let n = 1; n <= rounds && real.ok; n++) {
    const survivors = judged.filter(j => j.state === 'not caught');
    if (!survivors.length) break;
    const r = await ask(strengthenPrompt(card, { ...impl, test }, survivors.map(s => ({ ...s, edits: versions.find(v => v.name === s.name).edits })), lastTry), m);
    usd += r.usd;
    onStep({ step: 'strengthen', n, raw: r.raw });
    const t = r.j?.test;
    if (!(t && typeof t.content === 'string' && t.content.trim())) {
      lastTry = 'the reply had no usable test';
      continue;
    }
    const candidate = { file: test.file, content: t.content };
    // a stronger test is only kept if it still comes out right on the correct code
    const onReal = readTrackRun(card, await runTest(candidate, real.files));
    onStep({ step: 'stronger test on the correct code', n, result: onReal, test: candidate });
    if (onReal.state !== 'right') {
      lastTry = JSON.stringify(onReal.examples.filter(e => e.result !== 'right'), null, 1);
      continue;
    }
    lastTry = '';
    test = candidate;
    judged = await judgeWrongVersions({ card, test, versions, readFile, runTest, created: impl.edits });
    onStep({ step: 'judged', n, judged });
  }
  return { test, changed: test !== impl.test, versions, first, judged, usd };
}

// 3. An edit to shared code has to be needed. For each edited file that other, unedited code
// imports: leave its edits out and run everything again. If every example is still right and every
// check still passes, those edits were not needed and are dropped.
export async function dropUnneededEdits({ card, impl, readFile, runTest, runChecks, importersOf, allowServer = false }) {
  let edits = impl.edits;
  const files = [...new Set(edits.map(e => e.file))];
  const tried = [];
  for (const file of files) {
    if (isTestFile(file)) continue;
    const users = (await importersOf(file)).filter(f => !files.includes(f) && !isTestFile(f));
    if (!users.length) continue;
    const without = edits.filter(e => e.file !== file);
    if (!without.length) continue;
    const applied = applyEdits(without, readFile);
    let why = '';
    if (!applied.ok) why = `the other edits do not fit without it: ${applied.why}`;
    else {
      const run = readTrackRun(card, await runTest(impl.test, applied.files));
      if (run.state !== 'right') why = `without it: ${run.examples.filter(e => e.result !== 'right').map(e => `"${e.name}" ${e.result}`).join(', ')}`;
      else {
        const { failing } = await runAllChecks({ impl: { ...impl, edits: without }, applied, readFile, runChecks, allowServer });
        if (failing.length) why = `without it these fail: ${failing.map(c => c.name).join(', ')}`;
      }
    }
    tried.push({ file, used_by: users.length, needed: !!why, why });
    if (!why) edits = without;
  }
  return { edits, dropped: tried.filter(t => !t.needed).map(t => t.file), tried };
}

// Everything after the examples first come out right and the checks pass: strengthen the test
// against wrong versions, drop unneeded edits to shared code, then run the whole thing once more
// on exactly what will be handed over. Also used on its own for a saved change.
// versions: wrong versions supplied by a person or a saved list; with none, a model writes them.
export async function finishImpl({ card, impl, readFile, runTest, runChecks = null, harden = false, versions = null, importersOf = null, repairRounds = 2, allowServer = false, onStep = () => {}, ...m }) {
  let usd = 0;
  let hardened = null;
  if (harden) {
    hardened = await hardenTest({ card, impl, readFile, runTest, versions, onStep, ...m });
    usd += hardened.usd;
    if (hardened.changed) impl = { ...impl, test: hardened.test };
  }
  let dropped = null;
  if (importersOf) {
    dropped = await dropUnneededEdits({ card, impl, readFile, runTest, runChecks, importersOf, allowServer });
    onStep({ step: 'unneeded edits', dropped });
    if (dropped.dropped.length) impl = { ...impl, edits: dropped.edits };
  }
  let applied = applyEdits(impl.edits, readFile);
  let run = await runTest(impl.test, applied.files);
  let result = { ...readTrackRun(card, run), log: run.log };
  let { checked, failing } = await runAllChecks({ impl, applied, readFile, runChecks, allowServer });
  onStep({ step: 'checks', n: 'final', checks: checked });
  // a strengthened test or a trimmed patch can trip a check (a lint rule, most often): it goes
  // back for correction like any other failed check, and everything is run again
  for (let n = 1; n <= repairRounds && result.state === 'right' && failing.length && (hardened?.changed || dropped?.dropped.length); n++) {
    const r = await ask(checksRepairPrompt(card, impl, failing), m);
    usd += r.usd;
    onStep({ step: 'repair', n: `final-${n}`, raw: r.raw });
    const fixedTest = r.j?.test && safeTestPath(r.j.test.file) && typeof r.j.test.content === 'string' && r.j.test.content.trim() ? r.j.test : null;
    const fixedEdits = Array.isArray(r.j?.edits) && r.j.edits.length ? r.j.edits : null;
    if (!fixedTest && !fixedEdits) break;
    const next = { ...impl, test: fixedTest || impl.test, edits: fixedEdits || impl.edits };
    const nextApplied = applyEdits(next.edits, readFile);
    if (!nextApplied.ok) break;
    impl = next;
    applied = nextApplied;
    run = await runTest(impl.test, applied.files);
    result = { ...readTrackRun(card, run), log: run.log };
    ({ checked, failing } = await runAllChecks({ impl, applied, readFile, runChecks, allowServer }));
    onStep({ step: 'checks', n: `final-${n}`, checks: checked });
  }
  // the same safety wall as every other written tracking (patch.mjs): a change it holds back fails here
  const { safetyWall } = await import('./patch.mjs');
  const wall = await safetyWall({ edits: impl.edits, readFile, allowServer, key: m.key, model: m.model, price: m.price, endpoint: m.endpoint, rules: false });
  usd += wall.usd;
  if (!wall.safe) {
    checked.push({ name: 'the safety check', ok: false, ran: true, output: wall.why });
    failing = checked.filter(c => c.ok !== true);
  }
  // the same test with none of the edits: what should count must now be seen NOT to count
  const bare = readTrackRun(card, await runTest(impl.test, []));
  // and the final test against the same wrong versions, on the final edits' neighbours
  const wrongVersions = hardened ? await judgeWrongVersions({ card, test: impl.test, versions: hardened.versions, readFile, runTest, created: impl.edits }) : null;
  return { impl, applied, result, checked, failing, bare, hardened, dropped, wrongVersions, usd };
}

// What may be said about a finished change. Plain "works" needs: every example right with the
// change, the counting examples wrong without it, every check passed (run, not skipped), and no
// wrong version left uncaught where that was tried.
// Whether a finished change may be left in the team's checkout: written and checked without running
// (no tests here), or working with nothing failed. A change that fails a check (the safety check
// included), is not shown to be new, or has a test that misses wrong versions is never written.
export const isWritable = state => state === 'written, not run' || (/^works\b/.test(String(state || '')) && !/fails|not shown|does not catch/.test(String(state)));
export function verdictOf({ card, result, bare, checked, failing, wrongVersions, checksRan, edits = [] }) {
  if (result.state !== 'right') return { state: 'not shown to work', why: `the examples were: ${result.examples.map(e => `${e.name}: ${e.result}`).join('; ')}` };
  const counting = Object.entries(expectedOf(card)).filter(([, x]) => x.count > 0).map(([n]) => n);
  // with the change it passes, without it it does not: that is the whole comparison. Whether it
  // failed at a comparison or because something the change adds is not there is reported, not required.
  const proves = counting.length > 0 && counting.every(n => bare.examples.find(e => e.name === n)?.result !== 'right');
  const parts = [];
  const why = [];
  if (!proves) {
    parts.push('not shown to be new');
    why.push('without the new code the examples that should count did not come out wrong, so the test does not show the new code is what counts them');
  }
  if (failing.length) {
    parts.push("fails the project's checks");
    why.push(`failed: ${failing.map(c => c.name).join(', ')}`);
  } else if (!checksRan) parts.push("the project's checks not run");
  const missed = (wrongVersions || []).filter(v => v.state === 'not caught');
  if (missed.length) {
    parts.push(`its test does not catch ${missed.length} of ${wrongVersions.length} wrong versions`);
    why.push(`not caught: ${missed.map(v => v.name).join(', ')}`);
  }
  // tried, and not one judged: the test's strength is unknown, which is said, never passed over
  if (Array.isArray(wrongVersions) && wrongVersions.length && !wrongVersions.some(v => v.state === 'caught' || v.state === 'not caught')) parts.push('its test was not checked against any wrong version');
  // versions that could not be judged, or were caught by the wrong example, are counted, not hidden
  const loose = (wrongVersions || []).filter(v => v.state !== 'caught' && v.state !== 'not caught');
  if (loose.length) why.push(`${loose.length} of ${wrongVersions.length} wrong versions not cleanly judged: ${loose.map(v => `${v.name} (${v.state})`).join(', ')}`);
  return { state: ['works', ...parts].join(', '), why: why.join('; ') };
}
