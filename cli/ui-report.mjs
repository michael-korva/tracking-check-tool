#!/usr/bin/env node
// One stable, plain-English summary of a finished run, for a web page to read: run.json in the run's
// folder. It only reads what the run already wrote (pr-check.mjs, tc track, tc audit) and changes none of it.
// No model.
//
//   node cli/ui-report.mjs --kind=pr|track|audit --out=<run folder> [--repo=owner/name] [--pr=<n>]
//        [--pr-title=<text>] [--branch=<name>] [--trigger=<label>] [--guide=<path to tracking/guide.md>]
//
// run.json: { schema_version: 1, kind, repo, pr, pr_title, branch, trigger, finished_at, status, summary,
// items[], held[], guide_present, internal: { model, usd, steps } }. pr_title is the pull request's own
// title, or null when none was given (a reader of older files treats a missing one as null,
// so the schema version stays 1). status is one of:
//   no_tracking_issues    nothing wrong (a clean pull request, or an audit with no problems)
//   issues_found          tracking problems found, no fix asked for yet (pr-check --no-fix)
//   tracking_fix_ready    a safe, tracking-only change is ready to apply
//   needs_manual_fix      a tracking problem whose fix means editing the app's own code; held[] says how and where
//   needs_check           questions only a person can settle, or a request that stopped for a human check
//   already_tracked, no_experiment_system (tc track), error (the run did not finish)
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { isWritable } from './track.mjs';
import { one, fileLine } from './definitions.mjs';

export const SCHEMA_VERSION = 1;
export const STATUSES = ['no_tracking_issues', 'issues_found', 'tracking_fix_ready', 'needs_manual_fix', 'needs_check', 'already_tracked', 'no_experiment_system', 'error'];

const where = proof => (proof || []).filter(p => p?.file).map(p => fileLine(p.file, p.line));
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

// #3: a pull-request check (backtest.json, plus review.json, fixes.json and safety.json when written)
function prRun({ review, backtest, fixes, safety }) {
  const change = backtest?.changes?.[0];
  if (!review && !change) return { status: 'error', summary: { text: 'The check did not finish, so there is nothing to show.' } };
  const findings = change?.findings || [];
  // review.json's withheld list is the fixes left to the developer; a review written before it carried
  // how and where falls back on safety.json
  const byHand = new Map((review?.withheld || []).map(w => [w.key, w]));
  const fixOf = f => {
    const k = f.id || f.key;
    if (byHand.has(k) || safety?.[k]?.safe === false) return 'needs_manual_fix';
    if (fixes?.[k]) return (fixes[k].edits || []).length && review?.patch ? 'tracking_fix_ready' : 'needs_manual_fix';
    return 'not_requested';
  };
  const items = findings.map(f => ({
    type: f.final === 'accidental' ? 'issue' : 'question',
    plain: one(f.plain || f.question || f.number),
    event: one(f.number),
    locations: where(f.proof),
    fix_status: f.final === 'accidental' ? fixOf(f) : 'not_applicable',
  }));
  const issues = items.filter(i => i.type === 'issue').length;
  const questions = items.length - issues;
  const findingOf = k => findings.find(f => (f.id || f.key) === k) || {};
  const held = review?.withheld
    ? review.withheld.map(w => ({ plain: one(w.plain), reason: one(w.why), how: one(w.how), locations: Array.isArray(w.locations) ? w.locations : where(findingOf(w.key).proof) }))
    : Object.entries(safety || {}).filter(([, v]) => v && v.safe === false).map(([k, v]) => ({ plain: one(findingOf(k).plain || k), reason: one(v.reason), how: '', locations: where(findingOf(k).proof) }));
  const ready = items.filter(i => i.fix_status === 'tracking_fix_ready').length;
  const manual = items.filter(i => i.fix_status === 'needs_manual_fix').length;
  const status = issues ? (manual ? 'needs_manual_fix' : ready ? 'tracking_fix_ready' : 'issues_found') : questions ? 'needs_check' : 'no_tracking_issues';
  const text = status === 'no_tracking_issues' ? 'No tracking issues found in this pull request.'
    : `${issues ? `${plural(issues, 'tracking problem')} found` : 'No tracking problems found'}${questions ? `, and ${plural(questions, 'question')} for the team` : ''}.${ready ? ` A safe tracking-only fix is ready for ${ready === 1 ? 'it' : `${ready} of them`}.` : ''}${manual ? ` ${manual} need${manual === 1 ? 's' : ''} a manual fix in the app's code: see how and where.` : ''}${status === 'issues_found' ? ' Reply /fix on the pull request to generate a safe fix.' : ''}`;
  return {
    status,
    summary: { text, issues, questions, fixes_ready: ready, needs_manual_fix: manual },
    items,
    held,
    finished_at: backtest?.finished_at || null,
    internal: { model: backtest?.model || null, usd: typeof backtest?.usd === 'number' ? backtest.usd : null, usd_covers: 'the find step; fix writing is not recorded in the run files', steps: change?.one_pass?.steps ?? null },
  };
}

// #1 and #2: tc track (track-result.json, card.json)
function trackRun({ result, card }) {
  if (!result) return { status: 'error', summary: { text: 'The request did not finish, so there is nothing to show.' } };
  const c = card || result.card || null;
  const why = one(result.why);
  const files = [...new Set([...String(result.patch || '').matchAll(/^\+\+\+ b\/(.+)$/gm)].map(m => m[1]))];
  // written but held back by the safety checks: it can only be added by hand, in the app's own code
  const status = result.state === 'already counted' ? 'already_tracked'
    : result.state === 'no experiment system' ? 'no_experiment_system'
      : isWritable(result.state) ? 'tracking_fix_ready'
        : result.state === 'written, not usable' ? 'needs_manual_fix' : 'needs_check';
  const fixStatus = status === 'tracking_fix_ready' || status === 'needs_manual_fix' ? status : 'not_written';
  const items = (c?.events || []).map(e => ({ type: 'event', plain: one(e.counts), event: one(e.event), locations: files, fix_status: fixStatus }));
  if (!items.length && result.one_pass?.summary) items.push({ type: 'experiment', plain: one(result.one_pass.summary), event: '', locations: files, fix_status: fixStatus });
  const how = (c?.events || []).length ? `Add it by hand: ${c.events.map(e => `send \`${one(e.event)}\` for ${one(e.counts)}`).join('; ')}.` : 'Add it by hand, as the request asks.';
  const held = status === 'needs_manual_fix' ? [{ plain: one(result.ask), reason: why, how, locations: files }] : [];
  const text = {
    already_tracked: `This is already tracked${c?.already ? `: ${one(c.already)}` : '.'}`,
    no_experiment_system: 'No A/B test or feature-flag system was found in this repository, so nothing was set up.',
    tracking_fix_ready: `The tracking is written and passed the safety checks${files.length ? ` (${plural(files.length, 'file')})` : ''}.`,
    needs_manual_fix: `The tracking was written but changes more than tracking lines, so it was not applied: it needs a manual fix.${why ? ` ${why}` : ''}`,
    needs_check: `Nothing was written: this needs a quick human check.${why ? ` ${why}` : ''}`,
  }[status];
  return {
    status,
    summary: { text, ask: one(result.ask), events: items.length },
    items,
    held,
    finished_at: null,
    internal: { model: null, usd: typeof result.usd === 'number' ? result.usd : null, steps: result.work?.steps ?? result.one_pass?.steps ?? null },
  };
}

// Day 1: tc audit (map.json, tracking/inventory.json)
function auditRun({ map, inventory }) {
  if (!map && !inventory) return { status: 'error', summary: { text: 'The audit did not finish, so there is nothing to show.' } };
  const events = (inventory?.events || map?.events || []).length;
  const items = (map?.findings || []).filter(f => !f.second_look || f.second_look === 'stands').map(f => ({
    type: 'issue',
    plain: one(f.title),
    event: one((f.events || [])[0] || ''),
    locations: where(f.proof),
    fix_status: 'not_requested',
  }));
  return {
    status: items.length ? 'issues_found' : 'no_tracking_issues',
    summary: { text: `${plural(events, 'event')} found in the code${items.length ? `, and ${plural(items.length, 'problem')} worth a look` : ', and no problems'}.`, events, issues: items.length },
    items,
    held: [],
    finished_at: map?.finished_at || null,
    internal: { model: map?.model || null, usd: typeof map?.usd === 'number' ? map.usd : null, steps: null },
  };
}

// The run.json for a finished run, from what its folder holds. files: { name: parsed JSON or null }.
export function buildRun({ kind, files = {}, repo = null, pr = null, prTitle = null, branch = null, trigger = null, guidePresent = false, finishedAt = null }) {
  const body = kind === 'pr' ? prRun({ review: files['review.json'], backtest: files['backtest.json'], fixes: files['fixes.json'], safety: files['safety.json'] })
    : kind === 'track' ? trackRun({ result: files['track-result.json'], card: files['card.json'] })
      : kind === 'audit' ? auditRun({ map: files['map.json'], inventory: files['tracking/inventory.json'] })
        : { status: 'error', summary: { text: `Unknown kind "${kind}".` } };
  return {
    schema_version: SCHEMA_VERSION,
    kind,
    repo,
    pr: pr === null || pr === undefined || pr === '' ? null : Number(pr),
    pr_title: typeof prTitle === 'string' && prTitle.trim() ? prTitle.trim() : null,
    branch,
    trigger,
    finished_at: body.finished_at || finishedAt,
    status: body.status,
    summary: body.summary,
    items: body.items || [],
    held: body.held || [],
    guide_present: !!guidePresent,
    internal: body.internal || { model: null, usd: null, steps: null },
  };
}

const READS = ['review.json', 'backtest.json', 'fixes.json', 'safety.json', 'track-result.json', 'card.json', 'map.json', 'tracking/inventory.json'];

// Reads the run folder and writes <out>/run.json. Returns the run.
export function writeRun({ kind, out, repo = null, pr = null, prTitle = null, branch = null, trigger = null, guide = null }) {
  const files = {};
  let latest = 0;
  for (const name of READS) {
    const f = path.join(out, name);
    try {
      files[name] = JSON.parse(fs.readFileSync(f, 'utf8'));
      latest = Math.max(latest, fs.statSync(f).mtimeMs);
    } catch {
      files[name] = null;
    }
  }
  const guideFile = guide || path.join(out, 'tracking', 'guide.md');
  let guidePresent = false;
  try {
    guidePresent = fs.readFileSync(guideFile, 'utf8').trim().length > 0;
  } catch {}
  const run = buildRun({ kind, files, repo, pr, prTitle, branch, trigger, guidePresent, finishedAt: latest ? new Date(latest).toISOString() : null });
  fs.writeFileSync(path.join(out, 'run.json'), JSON.stringify(run, null, 1));
  return run;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const arg = k => (process.argv.find(a => a.startsWith(`--${k}=`)) || '').slice(k.length + 3) || null;
  const kind = arg('kind');
  const out = arg('out');
  if (!['pr', 'track', 'audit'].includes(kind) || !out) {
    console.error('give --kind=pr|track|audit and --out=<run folder>');
    process.exit(2);
  }
  const run = writeRun({ kind, out: path.resolve(out), repo: arg('repo'), pr: arg('pr'), prTitle: arg('pr-title'), branch: arg('branch'), trigger: arg('trigger'), guide: arg('guide') && path.resolve(arg('guide')) });
  console.log(JSON.stringify({ status: run.status, summary: run.summary.text, file: path.join(path.resolve(out), 'run.json') }));
}
