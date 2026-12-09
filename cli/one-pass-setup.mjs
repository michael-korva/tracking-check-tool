// A/B test setup (#2, `--experiment`): ONE model session with the team's request and the
// workbench's read/edit tools (no shell), handed over with submit_result, then the same safety wall as
// every other written tracking (patch.mjs safetyWall: existing tracking and tests left as they were, the
// floor, the fast path, the one-call gate, the test-edit check) on whatever it changed. It replaced the card-then-code flow for A/B tests
// after scoring 10 of 13 known cases against 9 (Setup 2026a/2026b), with no leak and 40% less spend.
// New events (#1) keep the card-then-code flow in track-flow.mjs, which still did better there.
import { runAgent, extractJson } from './agent.mjs';
import { withoutShell } from './workbench.mjs';
import { safetyWall, GATE_USD } from './patch.mjs';
import { withGuide } from './guide.mjs';

export const PROMPT = (ask, guide = '') => withGuide(`You are an engineer on this team, working in the repository through tools: read_file, list_dir, grep, edit_file and write_file. The team asks:

${ask}

First read the codebase to see whether and how it already runs A/B tests or feature-flag experiments: how a person's group is read, how seeing the test is recorded, and how events are tied to a test. If it has no experiment or feature-flag system, make no edits and call submit_result with status "no_experiment_system", saying what you searched for.

Otherwise add only the tracking the team asks for, the way this codebase already does it for its other experiments. Do not change what anyone sees or how the app behaves, do not change how flags are read or evaluated, and do not switch off or change tracking that already exists. When you are done, call submit_result with status "done" and a short plain summary of what you changed.`, guide);

export const SUBMIT_RESULT = {
  type: 'function',
  function: {
    name: 'submit_result',
    description: 'Hand over the result. Call it once; it says if anything is missing.',
    parameters: { type: 'object', properties: { status: { type: 'string', enum: ['done', 'no_experiment_system'] }, summary: { type: 'string' } }, required: ['status', 'summary'] },
  },
};
// what is wrong with a submission, given how many files were changed, or ''
export function resultProblem(j, edited) {
  if (!j || !['done', 'no_experiment_system'].includes(j.status)) return 'status must be "done" or "no_experiment_system"';
  if (!String(j.summary || '').trim()) return 'give a short plain "summary"';
  if (j.status === 'done' && !edited) return 'you changed no file: make the edits first, or submit "no_experiment_system"';
  if (j.status === 'no_experiment_system' && edited) return 'you changed files: undo them before submitting "no_experiment_system"';
  return '';
}

// The result in runTrack's shape (state, why, impl, diff, patch, safety, usd), so `tc track` and the
// headless runner read it as before. bench() opens the working copy; readFile reads the code as it was.
// gate: { model, price } for the safety gate (the caller's judge); defaults to the writer's
// wall: the safety wall (a stand-in in the self-tests). guide: the team's tracking/guide.md text, or ''
export async function setupExperiment({ ask, bench, readFile, key, model, price, gate = null, endpoint = null, maxUsd = 2, allowServer = false, guide = '', onLog = () => {}, agent = runAgent, wall = safetyWall }) {
  const out = { ask, usd: 0 };
  const ep = endpoint ? { endpoint } : {};
  const wb = bench({ allowServer });
  let r;
  let changed;
  let submitted = null;
  try {
    const tools = withoutShell(wb.tools);
    const wrapped = {
      defs: [...tools.defs, SUBMIT_RESULT],
      impl: {
        ...Object.fromEntries(Object.entries(tools.impl).map(([k, f]) => [k, a => {
          const res = f(a);
          onLog({ tool: k, args: k === 'write_file' ? { path: a.path, bytes: String(a.content || '').length } : a, result: String(res).slice(0, 300) });
          return res;
        }])),
        submit_result: j => {
          const why = resultProblem(j, wb.changes().edits.length);
          if (why) return `not accepted: ${why}. Correct it and call submit_result again.`;
          submitted = j;
          return 'received. Reply with the word done and no tool call.';
        },
      },
    };
    // the session gets the cap less what the one gate call may cost
    r = await agent({ key, model, price, ...ep, maxUsd: Math.max(0, maxUsd - GATE_USD), maxSteps: 160, finishOnCap: true, tools: wrapped, system: 'You are a careful engineer working in a real repository through tools. Hand over your result with submit_result.', prompt: PROMPT(ask, guide) });
    changed = wb.changes();
  } finally {
    wb.close();
  }
  // a result typed as text (when the cap forced a final answer) is taken only if it is complete
  const typed = !submitted ? extractJson(r.text || '') : null;
  const result = submitted || (typed && !resultProblem(typed, changed.edits.length) ? typed : null);
  Object.assign(out, { usd: r.usd, one_pass: { status: result?.status || 'no result', summary: result?.summary || '', via: submitted ? 'tool' : result ? 'text' : 'none', steps: r.steps, stopped: r.stopped || null }, reply_raw: r.text || `(no reply: ${r.stopped})`, diff: changed.diff });
  if (result?.status === 'no_experiment_system') return { ...out, state: 'no experiment system', why: result.summary, usd: +out.usd.toFixed(3) };
  if (result?.status !== 'done' || !changed.edits.length) return { ...out, state: 'not written', why: r.stopped || 'nothing was handed over', usd: +out.usd.toFixed(3) };
  // the only check after the session: the safety wall, on whatever was changed
  const impl = { edits: changed.edits, test: null, needs: [] };
  const w = await wall({ edits: impl.edits, readFile, allowServer, key, model: gate?.model || model, price: gate?.price || price, ...ep, maxUsd: GATE_USD });
  out.usd += w.usd || 0;
  const verdict = { safe: w.safe, reason: w.why || w.verdict?.reason || 'only tracking calls change', usd: w.usd || 0, via: w.verdict?.via || 'rule' };
  // the patch is the working copy's own diff, offered only when the wall passed it
  return { ...out, impl, patch: w.safe ? changed.diff : '', safety: verdict, state: w.safe ? 'written, not run' : 'written, not usable', why: w.safe ? `checked without running: the safety wall passed it (${verdict.reason})` : w.why, usd: +out.usd.toFixed(3) };
}
