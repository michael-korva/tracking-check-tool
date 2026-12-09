#!/usr/bin/env node
// tc: the tracking check, as a team uses it. Three commands, one engine.
//
//   tc audit     Day 1 on an existing repository. Maps every event (plain code lists every call;
//                a model describes them in batches), writes tracking/inventory.json (complete,
//                never edited by hand), drafts tracking/definitions.md with only the numbers the
//                product relies on (if the team has none yet), and a short AUDIT.md: the ten
//                sharpest problems, never a hundred.
//                  tc audit [--repo=.] --model=<id> --price=<in,cached,out> --max-usd=<cap> [--env=<file>]
//                  tc audit --from=<folder with map.json> [--repo=.]   (no model: re-render a saved map)
//   tc track     Set up a new event from one sentence, in this checkout. Two steps with a person in
//                between. First the plan: a card saying what will be counted, written to --out (never
//                into the checkout), and nothing else. Then, from the card a person approved
//                (--plan-file), the model works in the checkout (edits files, and runs your tests if you
//                give --test-cmd), the change is judged without it, and what is left in the checkout is
//                the pull request: the tracking, its test, and the new entries in
//                tracking/definitions.md. A change that fails a check is never left in the checkout.
//                  tc track --ask="..." [--out=<folder>]                                    (the plan only)
//                  tc track --ask="..." --plan-file=<approved card.json> [--test-cmd="<runs one test file: {file}, writes Jest/Vitest JSON to {out}>"]
//                           [--allow-server] [--how-run="<plain command for one file>"] [--out=<folder>]
//                           --model=<id> --price=<..> --max-usd=<cap> [--env=<file>]
//                  --auto-approve: plan and write in one run, with no person in between (headless runs only)
//                An A/B test (--experiment) has no plan step: one session reads, edits and hands over,
//                then the safety wall checks it. It writes only with --auto-approve:
//                  tc track --ask="..." --experiment --auto-approve --model=<id> --price=<..> --max-usd=<cap> [--env=<file>] [--out=<folder>]
//   tc pr-check  Every pull request: tracking the change breaks, written meanings it contradicts,
//                and each accepted entry's test, run. Same options as cli/pr-check.mjs.
import { gatewayKey } from './agent.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync, execFileSync } from 'node:child_process';

const here = path.dirname(fileURLToPath(import.meta.url));
const [cmd, ...rest] = process.argv.slice(2);
const arg = (k, d) => (rest.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3) || d;
const repo = path.resolve(arg('repo', '.'));
const keyOf = () => gatewayKey(arg('env'));
const priceOf = () => {
  const [i, c, o] = String(arg('price', '')).split(',').map(Number);
  return { in: i, cached: c, out: o };
};
const passOn = script => spawnSync(process.execPath, [path.join(here, script), ...rest], { stdio: 'inherit' }).status ?? 1;

async function audit() {
  const { writeAudit } = await import('./audit.mjs');
  const work = path.resolve(arg('from', path.join(repo, '.tracking-check')));
  if (!arg('from')) {
    const status = spawnSync(process.execPath, [path.join(here, 'map.mjs'), `--repo=${repo}`, `--out=${work}`, ...rest.filter(a => !a.startsWith('--repo=') && !a.startsWith('--out='))], { stdio: 'inherit' }).status;
    if (status) return status;
  }
  const map = JSON.parse(fs.readFileSync(path.join(work, 'map.json'), 'utf8'));
  const summary = writeAudit(map, work);
  // into the repository: the inventory always (it is the code's own record); the definitions and the
  // guide only if the team has none, because each file is theirs once it exists
  fs.mkdirSync(path.join(repo, 'tracking'), { recursive: true });
  fs.copyFileSync(path.join(work, 'tracking', 'inventory.json'), path.join(repo, 'tracking', 'inventory.json'));
  const copyIfMissing = name => {
    const to = path.join(repo, 'tracking', name);
    if (fs.existsSync(to)) return false;
    fs.copyFileSync(path.join(work, 'tracking', name), to);
    return true;
  };
  const wroteDefs = copyIfMissing('definitions.md');
  const wroteGuide = copyIfMissing('guide.md');
  console.log(`${summary.events} events, all in tracking/inventory.json. ${wroteDefs ? `${summary.core} drafted in tracking/definitions.md.` : 'tracking/definitions.md already exists and was left as it is.'} ${wroteGuide ? 'A short guide drafted in tracking/guide.md: add your own preferences there.' : 'tracking/guide.md already exists and was left as it is.'} ${summary.shown + summary.unchecked} problems in ${path.join(work, 'AUDIT.md').startsWith(repo) ? path.relative(repo, path.join(work, 'AUDIT.md')) : path.join(work, 'AUDIT.md')}; ${summary.rest} more in map.json, ${summary.questions} of them questions about intent.`);
  return 0;
}

async function track() {
  const { gitTools } = await import('./agent.mjs');
  const { openWorkbench, localPatchRunner, localInstalled } = await import('./workbench.mjs');
  const { runTrack } = await import('./track-flow.mjs');
  const { applyEdits, isWritable } = await import('./track.mjs');
  const { DEFINITIONS_PATH, HEADER, entriesFromCard, addEntries } = await import('./definitions.mjs');
  const rev = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const readFile = f => {
    try {
      return execFileSync('git', ['-C', repo, 'show', `${rev}:${f}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      return null;
    }
  };
  if (!arg('ask') && !arg('plan-file')) {
    console.error('give --ask="what you want to know" for a plan, then --plan-file=<the approved card> to write it; add --test-cmd="<command that runs one test file {file} and writes JSON to {out}>" if the project has tests to run, or --no-tests to say plainly that nothing is run (a bare CI runner)');
    return 2;
  }
  // everything this run records goes to --out (or a fresh temporary folder), never into the checkout
  const work = arg('out') ? path.resolve(arg('out')) : fs.mkdtempSync(path.join(process.env.TMPDIR || '/tmp', 'tc-track-'));
  fs.mkdirSync(work, { recursive: true });
  const approvedCard = arg('plan-file') ? JSON.parse(fs.readFileSync(path.resolve(arg('plan-file')), 'utf8')) : null;
  const experiment = rest.includes('--experiment');
  // --no-tests, or no test command: the tracking is written and checked without running anything (a bare
  // CI runner with none of the project's dependencies, native, desktop, or a codebase with no unit tests).
  // --no-tests wins over --test-cmd, so a workflow that passes it never runs a command from the checkout.
  const noTests = rest.includes('--no-tests') || !arg('test-cmd');
  const defsText = readFile(DEFINITIONS_PATH) || '';
  const { entriesNear } = await import('./definitions.mjs');
  const { readGuide } = await import('./guide.mjs');
  const r = await runTrack({
    ask: arg('ask', approvedCard?.ask || ''), experiment, definitions: entriesNear(defsText, arg('ask', '')), guide: readGuide(readFile), howRun: arg('how-run', ''),
    card: approvedCard, endpoint: arg('endpoint') || null, planOnly: rest.includes('--plan-only'), autoApprove: rest.includes('--auto-approve'),
    bench: o => openWorkbench({ local: repo, ...o }),
    runTest: noTests ? null : localPatchRunner({ dir: repo, testCmd: arg('test-cmd') }), runChecks: null, readFile, noTests,
    tools: gitTools({ repo, sides: { now: rev }, installed: fs.existsSync(path.join(repo, 'node_modules')) ? localInstalled(repo) : null }),
    key: keyOf(), model: arg('model'), price: priceOf(), cap: +arg('max-usd', '2'), allowServer: rest.includes('--allow-server'),
  });
  fs.writeFileSync(path.join(work, 'track-result.json'), JSON.stringify({ ...r, impl: undefined, diff: undefined }, null, 1));
  if (r.card) fs.writeFileSync(path.join(work, 'card.json'), JSON.stringify({ ...r.card, ask: arg('ask', approvedCard?.ask || '') }, null, 1));
  if (r.state === 'card proposed') {
    console.log(`The plan, for you to approve. Nothing was written to your checkout.\n${planText(r.card)}\nCorrect ${path.join(work, 'card.json')} if anything is wrong, then run again with --plan-file=${path.join(work, 'card.json')} to write it.`);
    return 0;
  }
  if (!r.impl || !isWritable(r.state)) {
    console.log(`Not done: ${r.state}. ${r.why || r.reply?.notes || ''}\nNothing was written to your checkout. Details: ${path.join(work, 'track-result.json')}`);
    return 1;
  }
  // leave the pull request in the checkout: the change, its test, the generator's files, the entries
  const applied = applyEdits(r.impl.edits, readFile);
  for (const f of [...applied.files, ...(r.impl.test ? [r.impl.test] : []), ...(r.generated || [])]) {
    fs.mkdirSync(path.dirname(path.join(repo, f.file)), { recursive: true });
    fs.writeFileSync(path.join(repo, f.file), f.content);
  }
  // the card's entries; an A/B setup has no card, so tracking/definitions.md is left alone
  const d = r.card ? addEntries(defsText || HEADER, entriesFromCard(r.card, { test: r.impl.test?.file || '', ask: arg('ask'), sentFrom: r.impl.edits.map(e => e.file) })) : { text: '', added: [], conflicts: [] };
  if (d.added.length) {
    fs.mkdirSync(path.join(repo, 'tracking'), { recursive: true });
    fs.writeFileSync(path.join(repo, DEFINITIONS_PATH), d.text);
  }
  const shown = (r.with_the_change || []).map(x => `  ${x.result === 'right' ? 'right' : x.result}: ${x.name}`).join('\n');
  if (!r.impl.test) {
    console.log(`Written, not run. The change is in your checkout: ${applied.files.length} source file(s) and ${d.added.length} entr${d.added.length === 1 ? 'y' : 'ies'} in ${DEFINITIONS_PATH}.\n${r.why}\nRun your own build and CI on the pull request.`);
    return 0;
  }
  console.log(`${r.state}. The change is in your checkout, ready for a pull request:\n- ${applied.files.length} source file(s), the test ${r.impl.test.file}, and ${d.added.length} entr${d.added.length === 1 ? 'y' : 'ies'} in ${DEFINITIONS_PATH}${d.conflicts.length ? ` (${d.conflicts.length} not written: an accepted entry already says something else; see .tracking-check/track-result.json)` : ''}.\nWhat each example did:\n${shown}\n${r.card?.question ? `Left open, built as recommended: ${r.card.question}\n` : ''}${(r.impl.needs || []).length ? `Needs, outside this repository: ${r.impl.needs.join('; ')}\n` : ''}Run your own CI on the pull request: this run did not run your type-check, linter or other tests.`);
  return 0;
}

// The card in plain words, for the person approving it.
export function planText(card) {
  if (!card) return '';
  const lines = [];
  for (const e of card.events || []) {
    lines.push(`- ${e.event}: ${e.counts}${e.once_per ? ` Once per ${e.once_per}.` : ''}`);
    for (const [k, v] of Object.entries(e.fields || {})) lines.push(`    ${k}: ${v}`);
  }
  if (card.question) lines.push(`Open question: ${card.question}`);
  return lines.join('\n');
}

const run = { audit, track, 'pr-check': () => passOn('pr-check.mjs') }[cmd];
if (!run) {
  console.error('tc audit | tc track | tc pr-check   (see the top of cli/tc.mjs)');
  process.exit(2);
}
process.exitCode = await run();
