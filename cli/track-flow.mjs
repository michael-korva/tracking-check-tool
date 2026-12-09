// Setting up tracking for something new, or an A/B test, end to end: the one engine behind
// `tc track` (in a team's own checkout) and the evaluation runs (in a sealed container).
//   1. propose what to count from one sentence (read-only), unless a card is given
//   2. implement it in a live working copy: the model edits files and runs the project's tests
//   3. judge it independently, without the model: with and without the change, the project's
//      related tests, wrong versions the test must catch, the rules on existing tests and tracking
// The caller supplies where things run: bench(), runTest(test, files), runChecks (or null),
// readFile(path) for the code as it was, and tools (read-only, for the card and the wrong versions).
import { runAgent, extractJson } from './agent.mjs';
import { proposeCard, finishImpl, verdictOf, isTestFile } from './track.mjs';
import { workPrompt, noTestsPrompt, withoutShell } from './workbench.mjs';
import { safetyWall, GATE_USD } from './patch.mjs';
import { SCOPE_RULE } from './scope.mjs';
import { setupExperiment } from './one-pass-setup.mjs';

export const KEEP_GOING = `You stopped before there is a passing test for every example, and most of your budget is left. A hard case needs more steps, not an explanation. Get the test set-up working (a stand-in for whatever it cannot run: a native module, a network call, a package that is not built), wire the event where the action happens, and keep running your test and fixing it until every example passes. Never change how the app behaves for the person to make it easier. ${SCOPE_RULE} Stop and explain only if the request cannot be met without changing what the app does, its navigation, its database schema or its control flow, and then say exactly what.`;

// The card is a real stop: code is written only from a card that was handed in (a person approved it),
// or with autoApprove for a headless run. planOnly returns the card and writes nothing.
// endpoint: the model endpoint (tests point it at a stand-in).
// The card step's share of the case cap: enough for a dearer model to read before it answers.
export const cardBudget = cap => Math.min(0.6, cap * 0.4);
// One more turn for a change the safety wall held back: the exact reason goes back to the code step,
// which may correct it while staying tracking-only; then the whole wall runs again. Never a weaker wall.
export const SAFETY_RETRY = why => `

Your change is still in the working copy (read the files to see it). The safety check held it back for this reason:
${why}
Correct your change so that the app behaves exactly as before and only tracking is added: fix that point and nothing else, and keep the tracking the card asks for. If it cannot be made safe, remove your change and say why in "notes". When you are done, reply with only the JSON asked for above.`;
// safetyRetries: how many times a held-back change goes back to the code step (no-tests runs)
// guide: the team's tracking/guide.md text (cli/guide.mjs), '' when there is none
export async function runTrack({ ask, experiment = false, definitions = '', guide = '', card = null, impl = null, harden = true, howRun = '', bench, runTest, runChecks = null, readFile, tools, key, model, price, judge = null, cap = 2, keepGoing = true, allowServer = false, noTests = false, autoApprove = false, planOnly = false, endpoint = null, safetyRetries = 1, onLog = () => {} }) {
  // An A/B test: one session that reads, edits and hands over, then the safety gate
  // (one-pass-setup.mjs). There is no card to approve, so it writes only with autoApprove.
  if (experiment) {
    if (planOnly || !autoApprove) return { ask, usd: 0, state: 'not written', why: 'an A/B test is set up in one pass, with no plan to approve first: run again with --auto-approve to let it write' };
    return setupExperiment({ ask, bench, readFile, key, model, price, gate: judge, endpoint, maxUsd: cap, allowServer, guide, onLog });
  }
  // judge: { model, price } for the independent judging (wrong versions); defaults to the writer's
  const jm = judge?.model || model;
  const jp = judge?.price || price;
  const out = { ask, usd: 0 };
  let usd = 0;
  const approved = !!card;
  const ep = endpoint ? { endpoint } : {};
  if (!card) {
    const p = await proposeCard({ ask, definitions, noTests, guide, tools, key, model, price, ...ep, maxUsd: cardBudget(cap) });
    usd += p.usd;
    out.card_raw = p.raw;
    out.card_via = p.via;
    card = p.card;
    if (!card) return { ...out, state: 'no card', usd: +usd.toFixed(3) };
  }
  out.card = card;
  if (card.already && !(card.events || []).length) return { ...out, state: 'already counted', usd: +usd.toFixed(3) };
  if (planOnly || (!approved && !autoApprove)) return { ...out, state: 'card proposed', why: 'nothing is written until the card is approved', usd: +usd.toFixed(3) };
  // 2. the live working copy
  let wall = null;
  if (!impl) {
    const wb = bench({ allowServer });
    try {
      // no tests here: read, search and edit only, no shell
      const benchTools = noTests ? withoutShell(wb.tools) : wb.tools;
      const wrapped = { defs: benchTools.defs, impl: Object.fromEntries(Object.entries(benchTools.impl).map(([k, f]) => [k, a => { const r = f(a); onLog({ tool: k, args: k === 'write_file' ? { path: a.path, bytes: String(a.content || '').length } : a, result: String(r).slice(-1500) }); return r; }])) };
      const budget = Math.max(0.2, cap * 0.75 - usd);
      // stopped early, with no new test and most of the budget left: send it back once
      const nudge = keepGoing && !noTests ? (text, so) => (so.usd < budget * 0.5 && !wb.changes().edits.some(e => e.create && isTestFile(e.file)) ? KEEP_GOING : null) : null;
      // with no tests there is no shell, so the model is never told it can run anything
      const system = `You are a careful engineer working in a real repository through tools. Use the tools to ${noTests ? 'read and change files; nothing can be run here' : 'look, change and run things'}. When you are done, reply with only the JSON asked for and no tool call.`;
      const prompt = noTests ? noTestsPrompt(workPrompt({ card, howRun, approved, guide })) : workPrompt({ card, howRun, approved, guide });
      const r = await runAgent({ key, model, price, ...ep, maxUsd: budget, maxSteps: 160, nudge, tools: wrapped, system, prompt });
      usd += r.usd;
      out.work = { usd: +r.usd.toFixed(3), steps: r.steps, stopped: r.stopped, runs: wb.runs(), nudged: !!r.nudged, input_tokens: r.inputTokens, cached_tokens: r.cachedTokens, cache_hit: r.cacheHit };
      out.reply_raw = r.text || `(no reply: ${r.stopped})`;
      const reply = extractJson(r.text || '') || {};
      out.reply = reply;
      const changed = wb.changes();
      out.diff = changed.diff;
      const testFile = reply.test_file && changed.edits.some(e => e.file === reply.test_file) ? reply.test_file : (changed.edits.find(e => e.create && isTestFile(e.file)) || {}).file;
      if (testFile) impl = { edits: changed.edits.filter(e => e.file !== testFile), test: { file: testFile, content: changed.readNow(testFile) }, needs: reply.needs || [] };
      // no tests here: the change is judged without running anything, while the working copy is still
      // open, so a change the wall holds back gets one chance to be put right
      if (noTests) {
        impl = { edits: changed.edits.filter(e => !isTestFile(e.file)), test: null, needs: reply.needs || [] };
        // no key (offline tests): the safety check is not run and anything beyond tracking calls is held back
        const gate = async () => {
          const w = await safetyWall({ edits: impl.edits, readFile, allowServer, key, model: jm, price: jp, ...ep, maxUsd: Math.min(GATE_USD, Math.max(0, cap - usd)) });
          usd += w.usd;
          return w;
        };
        if (impl.edits.length) wall = await gate();
        const left = cap - usd - 0.04; // kept for the second gate call
        if (wall && !wall.safe && safetyRetries > 0 && key && left > 0.02) {
          const first = wall.why;
          const rr = await runAgent({ key, model, price, ...ep, maxUsd: left, maxSteps: 80, tools: wrapped, system, prompt: prompt + SAFETY_RETRY(first) });
          usd += rr.usd;
          const again = wb.changes();
          out.diff = again.diff;
          out.reply_retry_raw = rr.text || `(no reply: ${rr.stopped})`;
          impl = { edits: again.edits.filter(e => !isTestFile(e.file)), test: null, needs: (extractJson(rr.text || '') || reply).needs || [] };
          wall = impl.edits.length ? await gate() : null;
          out.safety_retry = { tries: 1, first_why: first, usd: +rr.usd.toFixed(3), steps: rr.steps, passed: !!wall?.safe };
        }
      }
    } finally {
      wb.close();
    }
  }
  if (!impl || (noTests && !impl.edits.length)) return { ...out, state: 'not written', usd: +usd.toFixed(3) };
  out.impl = impl;
  // No tests to run: the same checks as a pull-request patch, and nothing claimed beyond them.
  if (noTests) {
    // judged above, while the working copy was open (a handed-in change is judged here); the wall's
    // rules include tracking that already exists, so a held change got its retry there
    if (!wall) wall = await safetyWall({ edits: impl.edits, readFile, allowServer, key, model: jm, price: jp, ...ep, maxUsd: Math.min(GATE_USD, Math.max(0, cap - usd)) }).then(w => ((usd += w.usd), w));
    const why = wall.why;
    return { ...out, impl, patch: wall.patch, safety: wall.verdict, state: why ? 'written, not usable' : 'written, not run', why: why || 'checked without running: matches the code, brackets balance, only tracking lines change, existing tracking left as it was, no migration, schema, route or model. Not checked: building or running it.', usd: +usd.toFixed(3) };
  }
  // 3. independent judgement
  const fin = await finishImpl({ card, impl, readFile, runTest, runChecks, harden, allowServer, tools, key, model: jm, price: jp, ...ep, maxUsd: Math.min(0.3, Math.max(0.05, cap - usd)), onStep: s => s.step === 'judged' && onLog({ judged: s.judged }) });
  usd += fin.usd;
  const v = verdictOf({ card, result: fin.result, bare: fin.bare, checked: fin.checked, failing: fin.failing, wrongVersions: fin.wrongVersions, checksRan: !!runChecks, edits: fin.impl.edits });
  return { ...out, impl: fin.impl, generated: fin.checked?.generated || [], state: v.state, why: v.why, with_the_change: fin.result.examples, without_it: fin.bare.examples, wrong_versions_first: fin.hardened?.first, wrong_versions: fin.wrongVersions, test_changed: !!fin.hardened?.changed, checks: (fin.checked || []).map(c => ({ name: c.name, ok: c.ok, ran: c.ran, not_judged: c.not_judged, output: c.ok ? '' : String(c.output || '').slice(0, 1500) })), usd: +usd.toFixed(3) };
}
