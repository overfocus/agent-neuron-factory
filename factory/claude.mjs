// One Claude Code call (`claude -p`), shared by both factories' real stages:
// a prompt, a JSON schema the answer must fit, the tools it may use, and the
// model, effort and spending cap. It runs in `cwd` and answers the schema's
// object, plus the session it ran in (`_session`) and what it cost (`_cost`).
// When the engine cancels the stage's call (serve.mjs), claude is stopped and
// the call fails once it is gone.
import { spawn } from 'node:child_process';
import { stopping } from './serve.mjs';

/** How long a stopped claude has to exit before it is killed. */
const STOP_MS = 1500;

export const live = () => process.env.FACTORY_AGENT === 'claude';

export const TOOLS = {
  read: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(gh pr diff:*)', 'Bash(gh pr view:*)', 'Bash(ls:*)'],
  check: ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(node:*)', 'Bash(ls:*)'],
  web: ['Read', 'Grep', 'Glob', 'Bash(curl:*)', 'Bash(git log:*)', 'Bash(ls:*)'],
  write: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npm install:*)', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(mkdir:*)'],
  issues: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(ls:*)', 'Bash(gh issue list:*)', 'Bash(gh issue view:*)'],
};

/**
 * @param {string} name   the stage, for errors
 * @param {object} o
 * @param {string} o.prompt
 * @param {object} o.schema
 * @param {string} o.tools     a key of TOOLS
 * @param {{model: string, effort: string, maxBudgetUsd: number}} o.settings
 * @param {string} o.cwd
 * @param {string} [o.resume]  a session to resume, as a fork
 */
export function claude(name, { prompt, schema, tools, settings, cwd, resume }) {
  const args = [
    '-p', prompt,
    '--model', settings.model, '--effort', settings.effort,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(schema),
    '--permission-mode', 'dontAsk',
    '--allowedTools', ...TOOLS[tools],
    '--max-budget-usd', String(settings.maxBudgetUsd),
  ];
  if (resume) args.push('--resume', resume, '--fork-session');
  const signal = stopping();
  if (signal?.aborted) return Promise.reject(new Error(`${name}: stopped`));
  return new Promise((done, fail) => {
    // Not detached: claude stays in the stage's process group, so whatever the
    // engine kills with the stage, claude is killed with it.
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    let kill;
    const stop = () => {
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    };
    signal?.addEventListener('abort', stop, { once: true });
    child.on('error', fail);
    // `exit`, not `close`: a grandchild may hold the pipes open after a stop.
    child.on('exit', () => {
      clearTimeout(kill);
      signal?.removeEventListener('abort', stop);
      if (signal?.aborted) fail(new Error(`${name}: stopped`));
    });
    child.on('close', (code) => {
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return fail(new Error(`${name}: claude exited ${code} with no JSON: ${err.slice(0, 300)}`));
      }
      if (j.is_error || !j.structured_output) return fail(new Error(`${name}: ${j.subtype ?? 'error'}: ${String(j.result ?? err).slice(0, 300)}`));
      done({ ...j.structured_output, _session: j.session_id, _cost: j.total_cost_usd ?? 0 });
    });
  });
}
