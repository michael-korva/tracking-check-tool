#!/usr/bin/env node
// Post a review made by pr-check.mjs onto a GitHub pull request.
//
//   node post-review.mjs --review=<review.json> [--repo=owner/name] [--pr=<number>] [--dry-run]
//
// In GitHub Actions the repository, pull request number and token come from the environment
// (GITHUB_REPOSITORY, GITHUB_EVENT_PATH, GITHUB_TOKEN). The token needs "pull-requests: write".
//
// One summary comment is kept up to date (edited in place on every push, never repeated), and each
// suggested fix is a line comment the author can accept with one click. A line comment that is
// already on the pull request is not posted twice. Posting never fails the build.
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { MARKER } from './pr-check.mjs';

// ---------- did our findings get fixed? (the product's own scorecard) ----------
// The summary comment carries a hidden record of what was found on the last push. On the next push
// that record is compared with the code and with the new result, so each earlier finding gets one of:
//   fixed_with_suggestion  the suggested lines are now in the file (certain: it is a text match)
//   still_open             the new check reports it again: the same event, the same sentence, or a
//                          finding that cites one of the same file:line places (a model rewords its sentence
//                          from run to run, and an event with no analytics tool connected has no reader list)
//   no_longer_reported     the new check does not report it (fixed another way, or the code moved)
// Nothing is sent anywhere: the record lives in the pull request and the tally is printed in the job log.
const STATE = /<!-- tracking-check-state ([A-Za-z0-9+/=]+) -->/;
export const encodeState = findings => `<!-- tracking-check-state ${Buffer.from(JSON.stringify(findings)).toString('base64')} -->`;
export function decodeState(body) {
  const m = STATE.exec(body || '');
  if (!m) return null;
  try {
    return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8'));
  } catch {
    return null;
  }
}
const squash = t => String(t || '').split('\n').map(l => l.trim()).filter(Boolean).join('\n');
export function outcomes({ previous, current, readFile }) {
  return (previous || []).map(p => {
    const applied = (p.fixes || []).length > 0 && p.fixes.every(f => {
      const text = readFile(f.path);
      return text != null && squash(text).includes(squash(f.replacement));
    });
    if (applied) return { key: p.key, plain: p.plain, outcome: 'fixed_with_suggestion' };
    const again = (current || []).some(c => (p.events || []).some(e => (c.events || []).includes(e)) || (c.plain && c.plain === p.plain) || (p.places || []).some(x => (c.places || []).includes(x)));
    return { key: p.key, plain: p.plain, outcome: again ? 'still_open' : 'no_longer_reported' };
  });
}
export function outcomeLine(rows) {
  if (!rows.length) return '';
  const n = k => rows.filter(r => r.outcome === k).length;
  const parts = [];
  if (n('fixed_with_suggestion')) parts.push(`${n('fixed_with_suggestion')} fixed by accepting the suggested change`);
  if (n('still_open')) parts.push(`${n('still_open')} still open`);
  if (n('no_longer_reported')) parts.push(`${n('no_longer_reported')} no longer reported`);
  return `Since the last push, of ${rows.length} earlier finding${rows.length === 1 ? '' : 's'}: ${parts.join(', ')}.`;
}

// Decide what to send, given what is already on the pull request. Pure, so it can be tested offline.
export function plan({ review, issueComments = [], reviewComments = [], readFile = () => null }) {
  const mine = issueComments.find(c => (c.body || '').includes(MARKER));
  const scored = outcomes({ previous: mine ? decodeState(mine.body) : null, current: review.findings, readFile });
  const line = outcomeLine(scored);
  review = { ...review, body: `${review.body}${line ? `\n\n${line}` : ''}${(review.findings || []).length ? `\n\n${encodeState(review.findings)}` : ''}` };
  const summary = mine ? (mine.body === review.body ? { action: 'keep', id: mine.id } : { action: 'update', id: mine.id, body: review.body }) : review.counts?.bugs || review.counts?.questions || review.counts?.tests || review.counts?.written || review.counts?.new_tracking || review.counts?.not_read || review.counts?.guards_broken || review.counts?.guards_unrun ? { action: 'create', body: review.body } : { action: 'none' };
  // A clean result on a pull request that never had a comment stays silent. One that had findings before gets updated to say it is clean now.
  const seen = new Set(reviewComments.filter(c => (c.body || '').includes(MARKER)).map(c => `${c.path}\n${c.line ?? c.original_line}\n${c.body}`));
  const comments = review.comments.filter(c => !seen.has(`${c.path}\n${c.line}\n${c.body}`));
  return { summary, comments, skipped_as_already_posted: review.comments.length - comments.length, outcomes: scored };
}

async function main() {
  const arg = (k, d) => {
    const a = process.argv.find(x => x.startsWith(`--${k}=`));
    return a ? a.slice(k.length + 3) : d;
  };
  const review = JSON.parse(fs.readFileSync(arg('review', 'tracking-pr-check/review.json'), 'utf8'));
  const dry = process.argv.includes('--dry-run');
  const repo = arg('repo', process.env.GITHUB_REPOSITORY);
  let pr = arg('pr');
  if (!pr && process.env.GITHUB_EVENT_PATH) pr = JSON.parse(fs.readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')).pull_request?.number;
  const token = process.env.GITHUB_TOKEN;
  if (dry) {
    console.log(JSON.stringify(plan({ review }), null, 1));
    return;
  }
  if (!repo || !pr || !token) {
    console.error('need a repository, a pull request number and GITHUB_TOKEN (or use --dry-run)');
    return;
  }
  const api = process.env.GITHUB_API_URL || 'https://api.github.com';
  const call = async (method, url, body) => {
    const res = await fetch(`${api}/repos/${repo}/${url}`, { method, headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    const text = await res.text();
    return { ok: res.ok, status: res.status, data: text ? JSON.parse(text) : null };
  };
  const list = async url => {
    const rows = [];
    for (let page = 1; page <= 10; page++) {
      const r = await call('GET', `${url}?per_page=100&page=${page}`);
      if (!r.ok) break;
      rows.push(...r.data);
      if (r.data.length < 100) break;
    }
    return rows;
  };
  const root = arg('root', process.env.GITHUB_WORKSPACE || '.');
  const readFile = f => {
    try {
      return fs.readFileSync(`${root}/${f}`, 'utf8');
    } catch {
      return null;
    }
  };
  const p = plan({ review, issueComments: await list(`issues/${pr}/comments`), reviewComments: await list(`pulls/${pr}/comments`), readFile });
  const done = { summary: p.summary.action, line_comments: 0, refused: [], outcomes: p.outcomes };
  if (process.env.GITHUB_STEP_SUMMARY && p.outcomes.length) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${outcomeLine(p.outcomes)}\n`);
  if (p.summary.action === 'create') await call('POST', `issues/${pr}/comments`, { body: p.summary.body });
  if (p.summary.action === 'update') await call('PATCH', `issues/comments/${p.summary.id}`, { body: p.summary.body });
  if (p.comments.length) {
    const all = await call('POST', `pulls/${pr}/reviews`, { commit_id: review.head, event: 'COMMENT', comments: p.comments });
    if (all.ok) done.line_comments = p.comments.length;
    else {
      // One bad line refuses the whole review, so send them one at a time and say which were refused.
      for (const c of p.comments) {
        const one = await call('POST', `pulls/${pr}/comments`, { commit_id: review.head, ...c });
        if (one.ok) done.line_comments++;
        else done.refused.push({ path: c.path, line: c.line, status: one.status, message: one.data?.message });
      }
    }
  }
  console.log(JSON.stringify(done));
}
if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    await main();
  } catch (e) {
    console.error(`tracking check could not post: ${String(e.message).slice(0, 300)}`);
  }
}
