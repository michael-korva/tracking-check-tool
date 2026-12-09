// Writing a test the way an engineer does: in a live working copy, running an existing nearby test
// first and then the new one as often as needed. Guards use it on the code before a change, proofs on
// the pull request's code. What the test shows is still decided afterwards by running it
// independently, never by the model's word.
import { runAgent, extractJson } from './agent.mjs';
import { isTestFile } from './scope.mjs';

export const nearbyTestRule = howRun => `Find an existing test close to that code and RUN IT FIRST with this project's own test runner${howRun ? ` (for one file, for example: ${howRun})` : ''}. Do not write anything until you have seen an existing test pass here: that tells you how tests run in this project, what they stand in for, and how they render. Name your new file the way that test is named, in a folder the same runner picks up, and copy its set-up.`;

// The blind prompts tell the model it cannot run anything; in a live working copy those lines go.
export const live = (prompt, { side, howRun }) => `${String(prompt).split('\n').filter(l => !/^- You cannot run/.test(l)).join('\n')}

You have a live working copy of side "${side}" (the current folder) and a shell, with no network. ${nearbyTestRule(howRun)} Then write your one new test file there and run it, reading the output and fixing it, until it does what is asked above. Change no other file: leave in the working copy only your new test file. Put scratch output under /tmp. When you are done, reply with only the JSON asked for, with the file's final content.`;

export const KEEP_GOING_TEST = 'You stopped before your new test file exists and runs, and most of your budget is left. A hard case needs more steps, not an explanation: run the nearby test, copy its set-up, write the file, run it and fix it. Stop and explain only if the path truly cannot be driven by a test in this project, and then say exactly why.';

// bench(): a fresh working copy. Returns the reply with "file" and "content" read from the working
// copy, or j: null with why when anything other than one new test file was changed.
export async function writeTestLive({ bench, prompt, key, model, price, maxUsd, keepGoing = true }) {
  const wb = bench();
  try {
    const nudge = keepGoing ? (text, so) => (so.usd < maxUsd * 0.5 && !wb.changes().edits.some(e => e.create && isTestFile(e.file)) ? KEEP_GOING_TEST : null) : null;
    const r = await runAgent({ key, model, price, maxUsd, maxSteps: 120, nudge, tools: wb.tools, system: 'You are a careful test engineer working in a real repository through tools. Use them to look, write and run things. When you are done, reply with only the JSON asked for and no tool call.', prompt });
    const j = extractJson(r.text || '');
    const ch = wb.changes();
    const created = ch.edits.filter(e => e.create).map(e => e.file);
    const file = j?.file && created.includes(j.file) ? j.file : created.find(isTestFile) || null;
    const others = [...new Set(ch.edits.map(e => e.file).filter(f => f !== file))];
    const base = { raw: r.text || '', stopped: r.stopped, usd: r.usd, nudged: !!r.nudged, steps: r.steps };
    if (others.length) return { ...base, j: null, why: `it changed other files (${others.slice(0, 5).join(', ')}), so the test was not used` };
    if (!file) return { ...base, j: j ? { ...j, content: '' } : null, why: j?.why_no_test || j?.why_no_guard || 'no new test file was left in the working copy' };
    return { ...base, j: { ...(j || {}), file, content: ch.readNow(file) } };
  } finally {
    wb.close();
  }
}
