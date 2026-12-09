// Writing a tracking fix the way an engineer does, in any language: a throwaway git worktree of the
// pull request's code, where the model opens and edits files directly (as many as the fix needs),
// with the code before the change readable beside it. There is no shell and nothing is run: the
// edits are read back as a diff and judged by the same checks as any patch (cli/patch.mjs).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { runAgent, extractJson, gitTools } from './agent.mjs';
import { openWorkbench, withoutShell } from './workbench.mjs';

// agent: the model loop (runAgent); a stand-in in the self-tests.
// git settings, through the environment, that let every command in the worktree run without git-lfs
const NO_LFS = { GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'filter.lfs.process', GIT_CONFIG_VALUE_0: '', GIT_CONFIG_KEY_1: 'filter.lfs.smudge', GIT_CONFIG_VALUE_1: 'cat', GIT_CONFIG_KEY_2: 'filter.lfs.required', GIT_CONFIG_VALUE_2: 'false' };

export async function rewriteLive({ repo, base, head, prompt, key, model, price, maxUsd, agent = runAgent }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-rewrite-'));
  fs.rmSync(dir, { recursive: true, force: true });
  // large binary files kept in Git LFS stay as pointer files: tracking code never lives there, and the
  // checkout must not depend on git-lfs being installed
  execFileSync('git', ['-C', repo, '-c', 'filter.lfs.process=', '-c', 'filter.lfs.smudge=cat', '-c', 'filter.lfs.required=false', 'worktree', 'add', '--detach', '-q', dir, head], { stdio: 'ignore' });
  try {
    const wb = openWorkbench({ local: dir, env: NO_LFS });
    const old = gitTools({ repo, sides: { before: base } });
    const str = { type: 'string' };
    // the working copy's tools without its shell, plus the code before the change, read-only
    const noShell = withoutShell(wb.tools);
    const impl = { ...noShell.impl, read_before: a => old.impl.read_file({ ...a, side: 'before' }), grep_before: a => old.impl.grep({ ...a, side: 'before' }) };
    const defs = [
      ...noShell.defs,
      { type: 'function', function: { name: 'read_before', description: 'Read a file as it was BEFORE the pull request, with line numbers.', parameters: { type: 'object', properties: { path: str, start_line: { type: 'number' }, end_line: { type: 'number' } }, required: ['path'] } } },
      { type: 'function', function: { name: 'grep_before', description: 'Search the code as it was BEFORE the pull request.', parameters: { type: 'object', properties: { pattern: str, path: str }, required: ['pattern'] } } },
    ];
    let r;
    let changed;
    try {
      r = await agent({ key, model, price, maxUsd, maxSteps: 80, tools: { impl, defs }, system: 'You are a careful engineer fixing tracking in a working copy through tools. Edit the files directly. When you are done, reply with only the JSON asked for and no tool call.', prompt });
      changed = wb.changes();
    } finally {
      wb.close();
    }
    return { j: extractJson(r.text || '') || {}, edits: changed.edits, usd: r.usd, stopped: r.stopped };
  } finally {
    try {
      execFileSync('git', ['-C', repo, 'worktree', 'remove', '--force', dir], { stdio: 'ignore' });
    } catch {}
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
