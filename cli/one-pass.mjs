// The find step of the pull-request check: ONE model session per pull request, with the change,
// read-only tools on both sides, and a submit tool. It replaced the six-stage reading (triage, first read,
// closer look, second look, gap buckets, reader-count demotion and their sub-budgets) after a single Terra
// pass caught 11 of 14 known bugs against 8 of 14, at about a third of the cost.
// Its alerts go on to the fix writer and the safety gate (pr-check.mjs); its questions are only shown.
import { execFileSync } from 'node:child_process';
import { gitTools, runAgent, extractJson } from './agent.mjs';
import { withGuide } from './guide.mjs';

// a change bigger than this is not pasted whole: the model gets the file list and a preview, and reads
// each file's diff with the show_diff tool
export const BIG_DIFF_CHARS = 40000;
export const BIG_DIFF_FILES = 40;
const PREVIEW_CHARS = 12000;
const FILE_DIFF_CHARS = 40000;

// What counts as tracking, in one place: the pull-request check below and `tc audit`'s first read
// (memory.mjs LEARN_PROMPT, map.mjs) use these same words, so the guide an audit drafts never puts in
// scope what the check leaves out.
export const TRACKING_SCOPE = "Tracking here means, on the front end and the back end: product and conversion analytics (events about what people do, sent to an analytics tool or the team's own wrapper; records of sign-ups, purchases and other conversions, and of which link, campaign or click they are credited to); who is put in which group of an A/B test, and how seeing it and its metrics are recorded; and the app's error and crash reports (Sentry, Bugsnag, Crashlytics or the team's own reporter). Leave out infrastructure and server performance metrics, traces and spans, plain debug logs, and billing meters, unless one directly records a product action or a conversion.";

export const PROMPT = ({ title, body = '', message, files, diff, big, guide = '' }) => withGuide(`You are reviewing one pull request for its effect on tracking. Side "before" is the repository just before the change; side "after" is just after it. Use read_file, list_dir and grep on either side${big ? ', and show_diff to see one file\'s change' : ''}.

${TRACKING_SCOPE}

For every piece of tracking the change adds, removes or affects, directly or through code it calls, compare before and after: when it fires (every condition, early return and screen or state that decides whether it runs, and every way a person can do the thing it names) and what it sends (each property, and where its value comes from). For an A/B test, also check that every group is recorded alike and that exposure is recorded only when the difference is in front of the person. Open the code on both sides yourself before you file anything.

A new A/B test with no tracking is also an alert: the change adds a split into two or more groups or screens, chosen by an experiment or flag check (any SDK or the team's own helper), that did not exist on side "before", and neither the change nor that helper records which group the person saw. Open the helper's definition first; leave it out when the SDK records exposure by itself when the flag is read. Never file a new screen, button or feature with no split, an on/off kill switch, maintenance or rollout toggle with no groups, or a billing, plan, entitlement or license gate.

Then call submit_findings once:
- "alerts": tracking the change breaks without meaning to, proven by code you read: something counted before that is now lost, doubled or wrong, or new tracking that does not record what its own name says. Leave out what the change clearly means to do, such as a feature removed together with its events, a refactor that keeps every event the same, or an ended experiment removed. Empty if nothing is broken.
- "questions": things only a person on the team can settle. Empty if none.
For each item: one plain sentence, the event or record affected, what happened before and after, and the file and line on each side that prove it.

Pull request: ${title}
${body ? `Description:
${body}

` : ''}Commit message:
${message}

${big ? `This change is large, so it is not pasted whole. Files changed (lines added, lines removed):
${files.join('\n')}

The start of the change (open any file's full change with show_diff):
${diff}` : `Files changed:
${files.join('\n')}

Diff:
${diff}`}`, guide);

const str = { type: 'string' };
const item = { type: 'object', properties: { plain: str, event: str, before: str, after: str, proof: { type: 'array', items: { type: 'object', properties: { side: { type: 'string', enum: ['before', 'after'] }, file: str, line: { type: 'integer' } }, required: ['side', 'file'] } } }, required: ['plain'] };
export const SUBMIT_FINDINGS = {
  type: 'function',
  function: {
    name: 'submit_findings',
    description: 'Hand over the result. Call it once; it says if anything is missing.',
    parameters: { type: 'object', properties: { alerts: { type: 'array', items: item }, questions: { type: 'array', items: item } }, required: ['alerts', 'questions'] },
  },
};
// what is wrong with a submission, or '' when it can be taken as is
export function findingsProblem(j) {
  if (!j || typeof j !== 'object') return 'send an object with "alerts" and "questions"';
  for (const k of ['alerts', 'questions']) {
    if (!Array.isArray(j[k])) return `"${k}" must be a list (empty if none)`;
    const bad = j[k].findIndex(x => !x || typeof x.plain !== 'string' || !x.plain.trim());
    if (bad >= 0) return `${k}[${bad}] needs a "plain" sentence`;
  }
  const noProof = j.alerts.findIndex(x => !Array.isArray(x.proof) || !x.proof.some(p => p?.file));
  if (noProof >= 0) return `alerts[${noProof}] needs at least one file and line in "proof"`;
  return '';
}

// Files that are not product code: lockfiles, images, fonts and other binary assets, test snapshots. They
// are named in the file list but kept out of the diff and its size, so a lockfile update never fills the
// window. show_diff and read_file still open them.
const NOISE_NAMES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lock', 'bun.lockb'];
const NOISE_EXTS = 'png jpg jpeg gif webp avif bmp ico icns svg heic tif tiff psd woff woff2 ttf otf eot mp3 mp4 mov webm wav ogg pdf zip gz jar snap ambr'.split(' ');
export const isNoise = f => NOISE_NAMES.includes(String(f).split('/').pop()) || NOISE_EXTS.includes(String(f).split('.').pop().toLowerCase());
const NOISE_SPECS = [...NOISE_NAMES, ...NOISE_EXTS.map(x => `*.${x}`)].map(x => `:(exclude,glob,icase)**/${x}`);
// What the model is shown of the change: the whole diff when it is small; for a large one, the file list
// with line counts and a capped preview, plus a show_diff tool for each file.
// At most this many files are named in the prompt: a change that adds thousands of vendored or
// generated files would otherwise send a list longer than the model's window. The team's own files come
// first, vendored and generated folders after them, lockfiles and assets last; the rest are counted.
export const FILE_LIST_MAX = 300;
const VENDORED = /(^|\/)(vendor|vendors|third[_-]party|node_modules|bower_components|Pods|Carthage|dist|build|generated|__generated__|gen)\//i;
export function changeView(repo, base, head, { maxBuffer = 256 * 1024 * 1024 } = {}) {
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer });
  const numstat = git(['diff', '--numstat', base, head]).split('\n').filter(Boolean).map(l => l.split('\t'));
  const noise = numstat.filter(n => isNoise(n[2]));
  const own = numstat.filter(n => !isNoise(n[2]));
  // only a list too long to show whole is reordered, so every smaller change reads exactly as before
  const code = numstat.length > FILE_LIST_MAX ? [...own.filter(n => !VENDORED.test(n[2])), ...own.filter(n => VENDORED.test(n[2]))] : own;
  // a diff too big to hold is read as a large change from what fit: a preview and the per-file tool
  let full = '';
  let overflow = false;
  try {
    full = code.length ? git(['diff', base, head, '--', '.', ...NOISE_SPECS]) : '';
  } catch (e) {
    if (e.code !== 'ENOBUFS') throw e;
    full = String(e.stdout || '');
    overflow = true;
  }
  const big = overflow || full.length > BIG_DIFF_CHARS || code.length > BIG_DIFF_FILES;
  const all = [...(big ? code.map(([a, d, f]) => `${f} (+${a === '-' ? 'binary' : a} -${d === '-' ? 'binary' : d})`) : code.map(n => n[2])), ...noise.map(n => `${n[2]} (lockfile, asset or snapshot: not in the diff below)`)];
  const files = all.length > FILE_LIST_MAX ? [...all.slice(0, FILE_LIST_MAX), `[and ${(all.length - FILE_LIST_MAX).toLocaleString('en')} more files not listed${big ? '; open any of them with show_diff' : ''}]`] : all;
  const diff = big ? full.slice(0, PREVIEW_CHARS) + `\n[preview cut at ${PREVIEW_CHARS.toLocaleString('en')} of ${overflow ? 'more than ' : ''}${full.length.toLocaleString('en')} characters]` : full;
  return { big, files, diff, chars: full.length };
}
const diffTool = (repo, base, head) => ({
  defs: [{ type: 'function', function: { name: 'show_diff', description: "One file's change in this pull request, as a unified diff.", parameters: { type: 'object', properties: { path: str }, required: ['path'] } } }],
  impl: {
    show_diff({ path: p }) {
      const s = String(p || '');
      if (!s || s.startsWith('-') || s.split('/').includes('..')) return 'give a path from the list of files changed';
      const d = execFileSync('git', ['-C', repo, 'diff', base, head, '--', s], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
      return !d ? 'no change in that file' : d.length > FILE_DIFF_CHARS ? d.slice(0, FILE_DIFF_CHARS) + `\n[cut at ${FILE_DIFF_CHARS} characters; read the file for the rest]` : d;
    },
  },
});

// one check: { alerts, questions, via, usd, steps, stopped, seconds, big }
// body: the pull request's description; it and the commit messages share 6,000 characters, description first
// guide: the team's tracking/guide.md text (cli/guide.mjs), '' when there is none
export async function onePass({ repo, base, head, title = '', body = '', guide = '', model, price, maxUsd, key, endpoint, agent = runAgent }) {
  const desc = String(body || '').trim().slice(0, 6000);
  const message = execFileSync('git', ['-C', repo, 'log', '--format=%B', `${base}..${head}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).trim().slice(0, 6000 - desc.length);
  const view = changeView(repo, base, head);
  const git = gitTools({ repo, sides: { before: base, after: head } });
  const extra = view.big ? diffTool(repo, base, head) : { defs: [], impl: {} };
  let submitted = null;
  const tools = {
    defs: [...git.defs, ...extra.defs, SUBMIT_FINDINGS],
    impl: {
      ...git.impl,
      ...extra.impl,
      submit_findings: j => {
        const why = findingsProblem(j);
        if (why) return `not accepted: ${why}. Correct it and call submit_findings again.`;
        submitted = j;
        return 'received. Reply with the word done and no tool call.';
      },
    },
  };
  const t0 = Date.now();
  const r = await agent({ key, model, price, maxUsd, ...(endpoint ? { endpoint } : {}), finishOnCap: true, tools, system: 'You are a careful code reviewer with read-only tools. Hand over your result with submit_findings.', prompt: PROMPT({ title, body: desc, message, files: view.files, diff: view.diff, big: view.big, guide }) });
  // the result as handed over; one typed as text (when the cap forced a final answer) is taken only if complete
  const typed = !submitted ? extractJson(r.text || '') : null;
  const result = submitted || (typed && !findingsProblem(typed) ? typed : null);
  return { alerts: result?.alerts || [], questions: result?.questions || [], via: submitted ? 'tool' : result ? 'text' : 'none', usd: +r.usd.toFixed(4), steps: r.steps, stopped: r.stopped || null, seconds: Math.round((Date.now() - t0) / 1000), big: view.big, diff_chars: view.chars };
}

// The result in the shape the review and the fix writer read (a backtest.json change). Alerts are bug
// calls the one pass checked against the code; questions are asked and never fixed.
export function asChange(res, { base, head, title }) {
  const one = (x, i, prefix, final) => ({ id: `${prefix}${i + 1}`, plain: x.plain, number: x.event || '', before: x.before || '', after: x.after || '', proof: x.proof || [], kind: 'meaning_changed', judgement: final, final, ...(final === 'accidental' ? { refute: 'stands', refute_why: '' } : { question: x.plain }) });
  const findings = [...res.alerts.map((x, i) => one(x, i, 'A', 'accidental')), ...res.questions.map((x, i) => one(x, i, 'Q', 'ask'))];
  return { sha: head, base, range: `${base}..${head}`, title, verdict: findings.length ? 'changes' : 'clean', findings, one_pass: { via: res.via, steps: res.steps, stopped: res.stopped, big: res.big, diff_chars: res.diff_chars, seconds: res.seconds } };
}
