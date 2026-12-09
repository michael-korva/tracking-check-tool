// Small model loop for the tracking check. Talks to any OpenAI-style chat endpoint
// (Vercel AI Gateway by default) and gives the model read-only tools over a git repository.
// Nothing here writes to the repository. No dependencies.
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

const MAX_CHARS = 40000;
const clip = s => (s.length > MAX_CHARS ? s.slice(0, MAX_CHARS) + `\n[cut at ${MAX_CHARS} characters; ask for a narrower range]` : s);

function cleanPath(p) {
  const s = String(p ?? '').replace(/^\.\//, '');
  if (s.startsWith('/') || s.startsWith('-') || s.split('/').includes('..')) throw new Error(`bad path: ${p}`);
  return s;
}

function git(repo, args, max = 64 * 1024 * 1024) {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', maxBuffer: max, stdio: ['ignore', 'pipe', 'pipe'] });
}

// sides: { before: '<rev>', after: '<rev>', head: '<rev>' }.
// installed (optional): { read(path), list(path), grep(pattern, path) } over the packages the project
// has installed, for looking up what a constant from a dependency really holds. Offered as side
// "installed"; paths are relative to the packages folder (for example "@scope/name/dist/index.js").
// A partial clone downloads old files one at a time, on demand: a model searching an old commit then
// waits on the network for hours. Every commit a model will read must be fully present first; on a
// partial clone that is missing files, this refuses to start and says how to fix it. A normal clone
// (a customer's CI) passes at once. Each commit is checked once per process.
const prefetched = new Set();
export function assertPrefetched(repo, revs) {
  let partial = '';
  try {
    partial = git(repo, ['config', '--get', 'remote.origin.promisor']).trim() || git(repo, ['config', '--get', 'extensions.partialclone']).trim();
  } catch {}
  if (!partial || process.env.TC_ALLOW_LAZY_FETCH === '1') return;
  for (const r of revs.filter(Boolean)) {
    const key = `${repo}@${r}`;
    if (prefetched.has(key)) continue;
    const missing = execFileSync('sh', ['-c', 'git -C "$0" rev-list --objects --missing=print "$1^{tree}" | grep -c "^?" || true', repo, r], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_NO_LAZY_FETCH: '1' } }).trim();
    if (+missing > 0) throw new Error(`${missing} files of ${r} are not downloaded in ${repo}; run: sh eval/prefetch.sh ${repo} ${r}`);
    prefetched.add(key);
  }
}

export function gitTools({ repo, sides, installed = null }) {
  assertPrefetched(repo, Object.values(sides || {}));
  const rev = side => {
    if (!sides[side]) throw new Error(`unknown side "${side}"; use one of: ${Object.keys(sides).join(', ')}`);
    return sides[side];
  };
  const impl = {
    read_file({ side, path: p, start_line = 1, end_line }) {
      let text;
      if (side === 'installed' && installed) text = installed.read(cleanPath(p));
      else text = git(repo, ['show', `${rev(side)}:${cleanPath(p)}`]);
      const lines = text.split('\n');
      const end = Math.min(end_line ?? start_line + 399, lines.length);
      const body = lines.slice(start_line - 1, end).map((l, i) => `${start_line + i}\t${l}`).join('\n');
      return clip(`${side}:${p} lines ${start_line}-${end} of ${lines.length}\n${body}`);
    },
    list_dir({ side, path: p = '' }) {
      if (side === 'installed' && installed) return clip(installed.list(cleanPath(p || '.')) || '(empty)');
      const dir = cleanPath(p).replace(/\/$/, '');
      const out = git(repo, ['ls-tree', '--name-only', rev(side), dir ? dir + '/' : '.']);
      return clip(out.trim() || '(empty)');
    },
    grep({ side, pattern, path: p = '', max_results = 60 }) {
      if (side === 'installed' && installed) return cleanPath(p) ? clip(installed.grep(String(pattern), cleanPath(p)) || 'no matches') : 'give the package to search, for example path "@scope/name"';
      const args = ['grep', '-n', '-I', '-E', '-e', String(pattern), rev(side)];
      const scope = cleanPath(p);
      if (scope) args.push('--', scope);
      let out;
      try {
        out = git(repo, args);
      } catch (e) {
        return e.status === 1 ? 'no matches' : `grep failed: ${String(e.stderr || e.message).slice(0, 200)}`;
      }
      const prefix = rev(side) + ':';
      const lines = out.split('\n').filter(Boolean).map(l => (l.startsWith(prefix) ? l.slice(prefix.length) : l));
      const shown = lines.slice(0, max_results).map(l => (l.length > 300 ? l.slice(0, 300) + '…' : l));
      return clip(shown.join('\n') + (lines.length > max_results ? `\n[${lines.length - max_results} more matches not shown; narrow the path or pattern]` : ''));
    },
  };
  const sideNames = [...Object.keys(sides), ...(installed ? ['installed'] : [])];
  const sideProp = { type: 'string', enum: sideNames, description: `which copy of the code to read${installed ? '; "installed" is the packages this project has installed, with paths relative to the packages folder (for example "@scope/name/dist/index.js"): use it to see what a constant from a package really holds' : ''}` };
  const defs = [
    { type: 'function', function: { name: 'read_file', description: 'Read a text file with line numbers. Up to 400 lines from start_line unless end_line is given. Paths are relative to the repository root.', parameters: { type: 'object', properties: { side: sideProp, path: { type: 'string' }, start_line: { type: 'integer' }, end_line: { type: 'integer' } }, required: ['side', 'path'] } } },
    { type: 'function', function: { name: 'list_dir', description: 'List a directory. Empty path lists the repository root.', parameters: { type: 'object', properties: { side: sideProp, path: { type: 'string' } }, required: ['side'] } } },
    { type: 'function', function: { name: 'grep', description: 'Search tracked files with an extended regular expression. Returns path:line:text. Give a path to narrow the search.', parameters: { type: 'object', properties: { side: sideProp, pattern: { type: 'string' }, path: { type: 'string' }, max_results: { type: 'integer' } }, required: ['side', 'pattern'] } } },
  ];
  return { impl, defs };
}

// The model key: AI_GATEWAY_API_KEY from the environment, else from the given .env file (never printed).
export function gatewayKey(envFile) {
  if (process.env.AI_GATEWAY_API_KEY) return process.env.AI_GATEWAY_API_KEY;
  if (!envFile) return undefined;
  return (fs.readFileSync(envFile, 'utf8').match(/^AI_GATEWAY_API_KEY=["']?([^"'\n]+)/m) || [])[1];
}

// One model conversation. Returns { text, usd, steps, inputTokens, cachedTokens, outputTokens, stopped }.
// nudge(text, out): called when the model gives its final answer; a string sends the model back to
// work once more with that message, in the same conversation. Used at most once.
// finishOnCap: when only one more step fits under maxUsd, the model is asked for its final answer
// from what it has already read (no more tool calls), instead of being cut off with nothing.
export async function runAgent({ endpoint = 'https://ai-gateway.vercel.sh/v1/chat/completions', key, model, system, prompt, tools, price, maxUsd = 1, maxSteps = 80, effort, nudge = null, finishOnCap = false }) {
  let nudged = false;
  let finishing = false;
  let lastStepUsd = 0;
  // one session id per conversation, so every turn goes to the same provider and its cache
  const session = `tc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const messages = [];
  if (system) messages.push({ role: 'system', content: system });
  messages.push({ role: 'user', content: prompt });
  const out = { text: '', usd: 0, steps: 0, inputTokens: 0, cachedTokens: 0, outputTokens: 0, stopped: null };
  for (let step = 1; step <= maxSteps; step++) {
    // A step is never started when the budget left cannot pay for it. The first step is estimated
    // from the size of what is sent; a later one from the step before it, with room for growth.
    const nextUsd = step === 1 ? firstStepUsd(messages, tools, price) : lastStepUsd * 1.25;
    if (out.usd + nextUsd > maxUsd) {
      out.stopped = step === 1 ? `spend cap of $${maxUsd} is less than one step (about $${nextUsd.toFixed(3)})` : `spend cap of $${maxUsd} reached after ${step - 1} steps`;
      return out;
    }
    if (finishOnCap && !finishing && step > 1 && tools && out.usd + 2 * nextUsd > maxUsd) {
      finishing = true;
      out.finished_on_cap = true;
      messages.push({ role: 'user', content: 'The spend limit for this task is nearly used up. Do not open anything else. Reply now with your final answer, in exactly the format asked for, from what you have already read. Say plainly what you did not get to check.' });
    }
    // caching, as measured on the gateway: Anthropic models cache only with this option (top-level
    // "caching" did nothing); Google models cache on their own. Harmless for the others.
    const body = { model, messages, providerOptions: { gateway: { caching: 'auto' } } };
    if (effort) body.reasoning_effort = effort; // how hard the model is asked to think; left to the provider's default when not given
    if (tools) Object.assign(body, { tools: tools.defs, tool_choice: finishing ? 'none' : 'auto' });
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetch(endpoint, { method: 'POST', signal: AbortSignal.timeout(300000), headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'x-session-affinity': session }, body: JSON.stringify(body) });
      } catch (e) {
        // a call that hangs or drops is tried again, then given up on, never waited for
        if (attempt >= 3) {
          out.stopped = `model call failed: ${String(e.message).slice(0, 120)}`;
          return out;
        }
        continue;
      }
      if (res.ok) break;
      const text = (await res.text()).slice(0, 300);
      if (![429, 500, 502, 503, 504].includes(res.status) || attempt === 5) {
        out.stopped = `model endpoint ${res.status}: ${text}`;
        return out;
      }
      await new Promise(r => setTimeout(r, attempt * 15000));
    }
    const data = await res.json();
    const u = data.usage || {};
    const cached = u.prompt_tokens_details?.cached_tokens || 0;
    out.inputTokens += u.prompt_tokens || 0;
    out.cachedTokens += cached;
    out.outputTokens += u.completion_tokens || 0;
    lastStepUsd = (((u.prompt_tokens || 0) - cached) / 1e6) * (price.write ?? price.in) + (cached / 1e6) * price.cached + ((u.completion_tokens || 0) / 1e6) * price.out;
    out.usd += lastStepUsd;
    out.cacheHit = out.inputTokens ? +(out.cachedTokens / out.inputTokens).toFixed(3) : 0;
    out.steps = step;
    const msg = data.choices?.[0]?.message;
    if (!msg) {
      out.stopped = 'empty reply from the model';
      return out;
    }
    messages.push(msg);
    if (finishing && msg.tool_calls?.length) {
      out.text = msg.content || '';
      out.stopped = `spend cap of $${maxUsd} reached after ${step} steps (asked for a final answer, got another tool call)`;
      return out;
    }
    if (!msg.tool_calls?.length) {
      out.text = msg.content || '';
      const again = !nudged && nudge ? nudge(out.text, out) : null;
      if (again) {
        nudged = true;
        out.nudged = true;
        messages.push({ role: 'user', content: again });
        continue;
      }
      return out;
    }
    for (const c of msg.tool_calls) {
      let result;
      try {
        result = tools.impl[c.function.name](JSON.parse(c.function.arguments || '{}'));
      } catch (e) {
        result = `error: ${String(e.stderr || e.message).slice(0, 300)}`;
      }
      messages.push({ role: 'tool', tool_call_id: c.id, content: String(result) });
    }
    if (out.usd > maxUsd) {
      out.stopped = `spend cap of $${maxUsd} reached after ${step} steps`;
      return out;
    }
  }
  out.stopped = `${maxSteps} steps without a final answer`;
  return out;
}

// What the first step of a conversation will cost at most: every character sent counted as a
// token at about 3.5 characters each, uncached, plus 2,000 tokens of reply.
export function firstStepUsd(messages, tools, price) {
  const chars = JSON.stringify(messages).length + (tools ? JSON.stringify(tools.defs).length : 0);
  return (chars / 3.5 / 1e6) * (price.write ?? price.in) + (2000 / 1e6) * price.out;
}

// Pull the first ```json block (or a bare object) out of a model reply.
export function extractJson(text) {
  const fenced = text.match(/```json\s*([\s\S]*?)```/);
  const candidates = [];
  if (fenced) candidates.push(fenced[1]);
  const first = text.indexOf('{');
  const last = text.lastIndexOf('}');
  if (first !== -1 && last > first) candidates.push(text.slice(first, last + 1));
  for (const c of candidates) {
    try {
      return JSON.parse(c);
    } catch {
      /* try the next one */
    }
  }
  return null;
}

// Event names a piece of code READS back out of the analytics store: names compared with an
// "event" column in a query (event = 'x', event IN ('x', 'y')) or given as an "event" key.
export function eventNamesRead(text) {
  const out = new Set();
  const inQuery = /\bevent\b\s*(?:=|==|!=|<>|\bIN\b|\bin\b)\s*\(?\s*((?:['"][^'"\n]{1,80}['"]\s*,?\s*)+)/g;
  let m;
  while ((m = inQuery.exec(text))) for (const q of m[1].matchAll(/['"]([^'"\n]{1,80})['"]/g)) out.add(q[1]);
  for (const q of text.matchAll(/["']event["']\s*:\s*["']([^"'\n]{1,80})["']/g)) out.add(q[1]);
  return [...out];
}
