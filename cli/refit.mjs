// When a pull request redesigns a screen, the test that guards a number may no longer find its way
// in (a button renamed, a form moved, a step split): it "could not run". Then the model, in a live
// working copy of the pull request's code, refits HOW the test reaches the action. What the test
// expects is locked by ordinary code: the same test names, every expected value still there, and
// no change to anything but the test file. Run again: a failure at a comparison is a real break
// across the redesign; a pass is the updated guard, handed to the team in the pull request.
import { runAgent, extractJson } from './agent.mjs';

const one = t => String(t ?? '').replace(/\s+/g, ' ').trim();
export const testNames = content => [...String(content || '').matchAll(/\b(?:it|test)(?:\.each\([^)]*\))?\s*\(\s*(['"`])((?:\\.|(?!\1).)*)\1/g)].map(m => m[2]).sort();
// what a test expects: the literals on its expect(...) lines (numbers and strings), as a multiset
export function expectations(content) {
  const out = [];
  for (const line of String(content || '').split('\n')) {
    if (!/\bexpect\s*\(|assert\w*\s*\(|EXPECTED/.test(line)) continue;
    for (const m of line.matchAll(/(['"`])((?:\\.|(?!\1).)*)\1|\b\d+(?:\.\d+)?\b/g)) out.push(m[2] ?? m[0]);
  }
  return out.sort();
}
// every expectation of the original must still be in the refit (it may add checks, never drop or change one)
export function keepsExpectations(before, after) {
  const pool = [...expectations(after)];
  const missing = [];
  for (const x of expectations(before)) {
    const i = pool.indexOf(x);
    if (i < 0) missing.push(x);
    else pool.splice(i, 1);
  }
  const lost = testNames(before).filter(n => !testNames(after).includes(n));
  return { ok: !missing.length && !lost.length, missing, lost };
}

export const refitPrompt = ({ entry, file, content, why, howRun = '' }) => `A team guards one of its numbers with the test below, and a pull request has changed the screen it drives: on the pull request's code the test could not get as far as checking what was sent. You have a working copy of the pull request's code and a shell, with no network.

What the number means, from the team's own file:
${entry}

The test, at ${file}:
${content}

Why it could not run on this pull request:
${String(why || '').slice(0, 3000)}

Refit the test to the new screen:
- Keep every test name exactly as it is, and keep everything each test expects to be sent exactly as it is (the event name, the count, every field and value). Change only how the test gets there: what it renders, the set-up around it, how it finds and performs the action on the new screen.
- Never change an expectation to match what the new code sends. If the new code sends something different, or nothing, the test must fail at its comparison: that is the guard doing its job.
- If the action no longer exists anywhere in the new code (removed, not moved), do not invent a replacement: leave that test failing and say so in "gone".
- Change only ${file}. Never edit a source file.
- Run the test with this project's runner${howRun ? ` (for one file: ${howRun})` : ''} until every test either passes or fails at its comparison of what was sent.

Reply with only this JSON and no tool call: {"changed": "one sentence: what you changed about how the test reaches the action", "gone": ["a test whose action no longer exists, and what happened to it"]}`;

// bench(): a live working copy of the pull request's code. runFile(test): runs one test (content
// given) and returns { ran, tests, messages, log }. read(run): the caller's reading of a run.
export async function refitEntryTest({ entry, file, content, why, bench, runFile, read, key, model, price, maxUsd = 0.8, howRun = '' }) {
  const wb = bench();
  let refit = null;
  let reply = {};
  let usd = 0;
  let others = [];
  try {
    const r = await runAgent({ key, model, price, maxUsd, maxSteps: 80, tools: wb.tools, system: 'You are a careful test engineer working in a real repository through tools. When you are done, reply with only the JSON asked for and no tool call.', prompt: refitPrompt({ entry, file, content, why, howRun }) });
    usd = r.usd;
    reply = extractJson(r.text || '') || {};
    const changed = wb.changes();
    others = changed.edits.map(e => e.file).filter(f => f !== file);
    if (changed.edits.some(e => e.file === file)) refit = changed.readNow(file);
  } finally {
    wb.close();
  }
  if (!refit) return { state: 'could not run', refused: 'no refit was made', usd, reply };
  if (others.length) return { state: 'could not run', refused: `the refit changed other files (${others.join(', ')}), so it was not used`, usd, reply };
  const lock = keepsExpectations(content, refit);
  if (!lock.ok) return { state: 'could not run', refused: `the refit changed what the test expects (${[...lock.lost.map(n => `test "${n}" removed`), ...lock.missing.slice(0, 5).map(x => `"${one(x).slice(0, 40)}" no longer expected`)].join('; ')}), so it was not used`, usd, reply };
  const result = read(runFile({ file, content: refit }));
  return { ...result, refitted: { changed: one(reply.changed), gone: reply.gone || [] }, content: refit, usd };
}
