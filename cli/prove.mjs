// Proof by running. A bug call from reading is an opinion. This step turns one into a test in the
// project's own test framework that fails on the pull request's code because of the defect, and
// reads the test run to say whether the claim is proven. It never runs anything itself: the caller
// runs the test wherever the project's tests normally run (the team's own CI) and hands the result back.
import { runAgent, extractJson } from './agent.mjs';
import { renderEntry } from './definitions.mjs';
import { live, writeTestLive } from './live-test.mjs';

export const provePrompt = (c, f, message, howRun = '', entry = null) => `${f.kind === 'meaning_check' ? 'A team has written down what one of its analytics events means, and nobody has checked the code against it. Write automated tests that do. One proof test for each statement of the written meaning that running can check: the moment it is recorded, what it is counted once per, and what each field holds. A proof test passes when the code does what the statement says and fails when it does not. You are not told whether anything is wrong: do not assume either way, and do not bend a test toward what the code happens to do. List every statement test in "proof_tests".' : 'A tracking check on a pull request found the defect below by reading the code. Reading is not proof. Write one automated test that proves it by running the code.'} Side "after" is the pull request's code; side "before" is the code it started from.

What the pull request says it does:
${message || '(nothing stated)'}

Defect:
${JSON.stringify({ plain: f.plain, number: f.number, before: f.before, after: f.after, kind: f.kind, why: f.refute_why, proof: f.proof }, null, 1)}
${entry ? `
What the team's own file says this event means (${entry.status === 'confirmed' ? 'confirmed by a person' : 'a draft nobody has confirmed yet'}):
${renderEntry(entry)}

Take the record that should arrive from this entry, not from your own reading of the code. In "definition" give source "written meaning" and quote the line of the entry your proof test checks. If the point the defect turns on is listed under "Not stated anywhere", or the entry does not speak to it, say exactly that in "definition.quote" and still write the test: it will be put to the team as a question.
` : ''}
What the test must do:
- Start where a person starts: call the real handler, hook or component that the action triggers, on side "after".
- Assert on what arrives at the analytics boundary: the last call in this codebase before the event leaves for the analytics tool (the analytics library's own send, or the one thin wrapper every event goes through). Find that boundary by opening the code; say which call it is.
- Replace only the boundary itself and things outside the app (the network, cookies, storage, the clock). Every app function between the trigger and the boundary must run for real. A stand-in placed in the middle hides exactly the kind of defect you are proving: if an existing test nearby does that, do not copy that part of it.
- State the record that should arrive, and where that expectation comes from: the pull request's own words, an event definition or registry in the code, an existing test, or what the code sent before the change. Quote it with file and line. If nothing in the repository supports an expectation, write no test and say so in "why_no_test".
- Add a control in the same file: one test showing the same event (the one the defect is about) arriving correctly at the same boundary in the plain, ordinary case, through the same setup. Only if that event is never sent correctly at all, use the nearest event sent from the same code. If the control fails, the setup is broken and the result means nothing. The whole file is also run on side "before": a control about the same event fails there when the event did not exist yet, which is how new tracking is told apart from tracking that used to work. So do not make the control about some other event.
- The proof test must fail on side "after" for the reason in the defect and no other. Assert on the one field or count that is wrong, not on the whole payload.
- Every test in "proof_tests" checks the defect's one claim and nothing else. Do not add a second claim as a proof test: a test that passes on side "after" does not belong there. Another check goes in "control_tests", and only if it passes on side "after".

How to write it:
- Use this repository's own test framework, file naming and helpers. Open an existing test near the code and follow its style so the project's test runner picks the file up with no configuration change.
- A new file only. Do not edit any existing file.${howRun ? `\n- The file will be run from the repository root with this command, where {file} is your file's path: ${howRun}\n  Put the file where that command's configuration will pick it up.` : ''}
- Open every file you rely on. Do not guess an import path, a helper's name or a function's arguments.
- You cannot run the test and you are not asked to. It will be run for you on side "after"; if it gives no verdict, the run is handed back to you to repair it. Not having run it is never a reason to write no test. Decline only when nothing in the repository supports an expectation, or the path cannot be driven by a test at all.
- Open the test runner's configuration and every setup file it loads before you write anything. A stand-in installed there for every test (for the tracking library, the router, the analytics client) changes what your test really runs, and you may have to undo it in your file.

Reply with only this JSON:
{"file": "path of the new test file", "content": "the whole file", "proof_tests": ["exact name of each test that must fail while the defect is there"], "control_tests": ["exact name of each control test"], "boundary": {"call": "the call you assert on", "file": "path", "line": 0}, "expected": "the record that should arrive, in one sentence", "definition": {"source": "pull request text" | "event definition" | "existing test" | "previous behaviour", "file": "path or empty", "line": 0, "quote": "the words or code the expectation rests on"}, "modeled_on": "path of the existing test you followed", "fails_because": "one sentence a non-engineer can read", "why_no_test": ""}`;

// bench(): a live working copy of side "after", the pull request's code. Without it, blind.
const askProof = async ({ prompt, bench, howRun, tools, key, model, price, maxUsd }) => {
  if (bench) {
    const w = await writeTestLive({ bench, prompt: live(prompt, { side: 'after', howRun }), key, model, price, maxUsd });
    return { usd: w.usd, text: w.j ? JSON.stringify({ ...w.j, ...(w.why ? { why_no_test: w.why } : {}) }) : JSON.stringify({ why_no_test: w.why }), raw: w.raw, stopped: w.stopped };
  }
  const r = await runAgent({ key, model, price, maxUsd, tools, prompt, system: 'You are a careful test engineer with read-only tools. When you are done, reply with only the JSON and no tool call.' });
  return { usd: r.usd, text: r.text || '', raw: r.text || '', stopped: r.stopped };
};

export async function writeProof({ c, f, message, howRun, entry = null, tools, key, model, price, maxUsd = 1.5, bench = null }) {
  const r = await askProof({ prompt: provePrompt(c, f, message, howRun, entry), bench, howRun, tools, key, model, price, maxUsd });
  const j = extractJson(r.text || '');
  const ok = j && typeof j.file === 'string' && typeof j.content === 'string' && j.content.trim() && Array.isArray(j.proof_tests) && j.proof_tests.length;
  return { usd: r.usd, raw: r.raw, stopped: r.stopped, proof: ok ? j : null, why_no_test: j?.why_no_test || (ok ? '' : 'no usable test was returned') };
}

// The test was run on the pull request's code and did not give a verdict: its own control failed, or
// the file did not run. The author gets the run back, and only the run: never the team's later fix.
export const repairPrompt = (proof, result, log) => `You wrote the test below to prove a tracking defect on a pull request. It was run on side "after", the pull request's code. It gave no verdict: ${result.verdict.state} (${result.verdict.why}).

Your test, at ${proof.file}:
${proof.content}

What each test did:
${JSON.stringify(result.run.tests || {}, null, 1)}

The test run's output (cut):
${String(log || result.run.error || '').replace(/\u001b\[[0-9;]*m/g, '').slice(0, 9000)}

A control that fails means your setup does not carry an event from the trigger to the boundary at all, so the proof tests failing proves nothing yet. Find out why by opening the code: the test runner's configuration and the setup files it loads, any stand-in installed for every test, the providers the hook or component needs around it, and how an event really travels from the trigger to the boundary. Then return the whole corrected file.

Do not make the control pass by weakening it. It must still start from the real trigger, run every app function on the way for real, and assert on a real field at the same boundary as the proof tests. Do not change what the proof tests assert. If the path cannot be driven in a test at all, say so in "why_no_test" and return no content.

Reply with only the same JSON as before: {"file", "content", "proof_tests", "control_tests", "boundary", "expected", "definition", "modeled_on", "fails_because", "why_no_test"}.`;

export async function repairProof({ proof, result, log, tools, key, model, price, maxUsd = 1.5, bench = null, howRun = '' }) {
  const r = await askProof({ prompt: repairPrompt(proof, result, log), bench, howRun, tools, key, model, price, maxUsd });
  const j = extractJson(r.text || '');
  const ok = j && typeof j.file === 'string' && typeof j.content === 'string' && j.content.trim() && Array.isArray(j.proof_tests) && j.proof_tests.length;
  // a repair changes the file and its test names; what should arrive, and why, stay as first written
  return { usd: r.usd, raw: r.raw, stopped: r.stopped, proof: ok ? { ...proof, file: j.file, content: j.content, proof_tests: j.proof_tests, control_tests: Array.isArray(j.control_tests) ? j.control_tests : proof.control_tests } : null, why_no_test: j?.why_no_test || (ok ? '' : 'no usable test was returned') };
}

// Read one test run (name -> "passed" | "failed", plus whether the file ran at all) against what the
// test's author said each test is for. The only way to "proven" is: the file ran, every control
// passed, and every proof test failed.
export function verdict(proof, run) {
  if (!run || !run.ran) return { state: 'did not run', why: run?.error || 'the test file did not run' };
  const status = name => run.tests[name];
  const missing = [...proof.proof_tests, ...(proof.control_tests || [])].filter(n => !status(n));
  if (missing.length) return { state: 'did not run', why: `not found in the run: ${missing.join('; ')}` };
  const controlsFailed = (proof.control_tests || []).filter(n => status(n) !== 'passed');
  if (controlsFailed.length) return { state: 'setup broken', why: `the control failed, so the result means nothing: ${controlsFailed.join('; ')}` };
  if (!(proof.control_tests || []).length) return { state: 'no control', why: 'there is no control test, so a failure could be a broken setup' };
  const failed = proof.proof_tests.filter(n => status(n) === 'failed');
  // A proof test only shows something when it fails at its comparison. One that fails earlier
  // (a button it could not find, an error thrown on the way) never got there and shows nothing.
  const notThere = failed.filter(n => !atComparison(run.messages?.[n]));
  if (failed.length && notThere.length === failed.length) return { state: 'did not reach its comparison', why: `the proof test failed before comparing anything: ${String(run.messages?.[notThere[0]] || '').replace(/\u001b\[[0-9;]*m/g, '').split('\n')[0].slice(0, 200)}` };
  if (notThere.length) return { state: 'partly proven', why: `failed at a comparison: ${failed.filter(n => !notThere.includes(n)).join('; ')}; failed before comparing anything: ${notThere.join('; ')}` };
  if (failed.length === proof.proof_tests.length) return { state: 'proven', why: 'the control passed and every proof test failed' };
  if (!failed.length) return { state: 'not proven', why: 'the proof test passes on the code said to be broken' };
  return { state: 'partly proven', why: `failed: ${failed.join('; ')}` };
}

// Did this failure come from a comparison (expect(...) in Jest, an assertion in Vitest), or from
// something earlier? With no message to read, the older behaviour is kept and it counts.
// An assertion that something was FOUND on the screen (an element, a button, a field) failing is the
// test not getting there, not a number being wrong: "could not find", "unable to find", or an
// expected-truthy check on something that came back undefined or null. The same for a check on what
// the screen shows (its text, a value, an attribute): a redesign changes those, and the record that
// was sent was never compared. Only a comparison of what was sent can say a number is broken.
const NOT_FOUND = /could not find|unable to find|not found|no element|expected (undefined|null) to (be truthy|exist|be defined)|toBeTruthy|toBeInTheDocument|toBeVisible/i;
const ON_SCREEN = new RegExp([
  'TestingLibraryElementError', 'Found multiple elements', 'No instances found', 'empty DOMWrapper', // Testing Library, Vue Test Utils
  'toHaveTextContent|toHaveAttribute|toHaveValue|toHaveDisplayValue|toHaveClass|toHaveStyle|toHaveFocus|toBeDisabled|toBeEnabled|toBeChecked|toHaveAccessibleName|toHaveRole|toBeEmptyDOMElement', // jest-dom
  'Expected (substring|pattern):[\\s\\S]*Received string:', // Jest toContain / toMatch on text
  "expected ['\"`][^]*?['\"`] to (contain|include|match|have string)", // Chai and Vitest on text
  'expected (<\\w|HTML\\w*Element|\\[HTML\\w*Element|DOMWrapper|Element )', // an element itself
  'locator\\.|waiting for (locator|getBy)|resolved to 0 elements|strict mode violation', // Playwright
  'Expected to find element|Timed out retrying', // Cypress
].join('|'), 'i');
export const atComparison = message => {
  const first = String(message || '').replace(/\u001b\[[0-9;]*m/g, '').trim();
  if (first && NOT_FOUND.test(first.split('\n').slice(0, 3).join(' '))) return false;
  if (first && ON_SCREEN.test(first.split('\n').slice(0, 8).join('\n'))) return false;
  return !first || /^(\w*Error: )?(expect\(|expected |assert)/i.test(first);
};

// A Jest or Vitest --json report, reduced to what verdict() reads. One file is expected.
export function readJestJson(report, file) {
  const suite = (report?.testResults || []).find(s => !file || String(s.name || '').endsWith(file)) || (report?.testResults || [])[0];
  if (!suite) return { ran: false, error: 'no test file in the report' };
  const tests = Object.fromEntries((suite.assertionResults || []).map(a => [a.title, a.status]));
  // by full name too, for a test inside a describe block
  for (const a of suite.assertionResults || []) tests[a.fullName] = a.status;
  if (!Object.keys(tests).length) return { ran: false, error: String(suite.message || suite.failureMessage || 'the file failed before any test ran').slice(0, 1500) };
  const messages = Object.fromEntries((suite.assertionResults || []).filter(a => a.status === 'failed').flatMap(a => [[a.title, String((a.failureMessages || [])[0] || '').slice(0, 1200)], [a.fullName, String((a.failureMessages || [])[0] || '').slice(0, 1200)]]));
  return { ran: true, tests, messages };
}

// ---------- block or ask ----------
// One finding, from nothing to a state the comment can act on. The rule is mechanical on purpose: no
// model is asked whether an expectation "covers" the case.
//   regression  the test fails on the pull request's code and every test in it passes on the code
//               before the change. The team's own earlier code set the expectation. Only this blocks.
//   proven      the test fails on the pull request's code, with its control passing, but it does not
//               pass on the code before (new tracking, or the change moved the contract). The code does
//               what the finding says; whether that is wrong is the team's call, so it is asked.
//   anything else: no verdict, and the finding stays what it was, a call from reading.
export const NO_VERDICT = ['setup broken', 'did not run', 'no control', 'did not reach its comparison'];
export const safeTestPath = p => typeof p === 'string' && !!p && !p.startsWith('/') && !p.startsWith('-') && !p.split('/').includes('..');
const allPass = (proof, run) => !!run?.ran && [...proof.proof_tests, ...(proof.control_tests || [])].every(n => run.tests[n] === 'passed');

export function proofState(proof, after, before) {
  const v = verdict(proof, after);
  // Partly proven: some proof test failed at its comparison, with the control passing. The code
  // before still decides whether that part used to work.
  if (v.state === 'partly proven') {
    const failedHere = proof.proof_tests.filter(n => after.tests[n] === 'failed' && atComparison(after.messages?.[n]));
    if (failedHere.length && before && allPass(proof, before)) return { state: 'regression', why: `every test in the file passes on the code before this change, and on the change it fails at a comparison: ${failedHere.join('; ')}`, partly: true };
    return v;
  }
  if (v.state !== 'proven') return v;
  // The same failure on the code before the change: the test shows what the code does, and shows
  // nothing about whether this change caused it.
  if (before?.ran && (proof.control_tests || []).every(n => before.tests[n] === 'passed') && proof.proof_tests.every(n => before.tests[n] === 'failed')) return { state: 'unchanged', why: 'the proof tests fail the same way on the code before this change: either it was already so, or the test checks something the change adds' };
  if (before && allPass(proof, before)) return { state: 'regression', why: 'every test in the file passes on the code before this change, and the proof tests fail on the change' };
  if (!before) return { state: 'proven', why: 'the proof tests fail on the change; the test was not run on the code before it' };
  return { state: 'proven', why: before.ran ? 'the proof tests fail on the change; they do not all pass on the code before it either' : 'the proof tests fail on the change; the test file does not run on the code before it' };
}

// runTest(side, proof) runs proof.content at proof.file on side "after" (the pull request's code) or
// "before" (the code it started from) and returns { ran, tests, messages, error, log }. It is the
// caller's: the team's CI in real use, a sealed container in our own tests.
export async function proveFinding({ c, f, message, howRun, entry = null, tools, key, model, price, maxUsd = 0.35, tries = 3, runTest, saved = null, bench = null, onStep = () => {} }) {
  let usd = 0;
  let proof = saved;
  if (!proof) {
    const r = await writeProof({ c, f, message, howRun, entry, tools, key, model, price, maxUsd, bench });
    usd += r.usd;
    onStep({ step: 'written', raw: r.raw, proof: r.proof, stopped: r.stopped });
    if (!r.proof) return { state: 'no test written', why: r.why_no_test, proof: null, runs: {}, tries: [], usd };
    proof = r.proof;
  }
  const states = [];
  let after;
  for (let n = 1; ; n++) {
    if (!safeTestPath(proof.file)) return { state: 'no test written', why: `the test's path is not inside the repository: ${proof.file}`, proof: null, runs: {}, tries: states, usd };
    after = await runTest('after', proof);
    const v = verdict(proof, after);
    states.push(v.state);
    onStep({ step: 'run', n, side: 'after', verdict: v, run: after, proof });
    if (!NO_VERDICT.includes(v.state) || n >= tries) break;
    const r = await repairProof({ proof, result: { run: after, verdict: v }, log: after.log, tools, key, model, price, maxUsd, bench, howRun });
    usd += r.usd;
    onStep({ step: 'repair', n, raw: r.raw, proof: r.proof, previous: proof });
    if (!r.proof) break;
    proof = r.proof;
  }
  let before = null;
  if (['proven', 'partly proven'].includes(verdict(proof, after).state)) {
    before = await runTest('before', proof);
    onStep({ step: 'run', side: 'before', run: before, proof });
  }
  return { ...proofState(proof, after, before), proof, runs: { after, before }, tries: states, usd };
}

// What the comment needs from a proveFinding result, small enough to keep in a file.
export function proofRecord(r) {
  const p = r.proof;
  const first = Object.entries(r.runs?.after?.messages || {}).find(([name]) => (p?.proof_tests || []).includes(name));
  return {
    state: r.state,
    why: r.why,
    ...(p ? { file: p.file, content: p.content, proof_tests: p.proof_tests, control_tests: p.control_tests || [], expected: p.expected || '', definition: p.definition || null, boundary: p.boundary || null } : {}),
    ...(first ? { failed: first[0], message: String(first[1]).split('\n    at ')[0].replace(/\u001b\[[0-9;]*m/g, '').replace(/^Error: /, '').replace(/\s+/g, ' ').trim().slice(0, 400) } : {}),
    tries: r.tries || [],
  };
}
