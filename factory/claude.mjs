// One Claude Code call (`claude -p`), shared by both factories' real stages:
// a prompt, a JSON schema the answer must fit, the tools it may use, and the
// model, effort and spending cap. It runs in `cwd` and answers the schema's
// object, plus the session it ran in (`_session`) and what it cost (`_cost`).
// claude writes its events as they happen. One that writes nothing for `stallMs`
// is stopped and the call fails, long before the neuron's timeout.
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
 * @param {{model: string, effort: string, maxBudgetUsd: number, stallMs: number}} o.settings
 * @param {string} o.cwd
 * @param {string} [o.resume]  a session to resume, as a fork
 */
export function claude(name, { prompt, schema, tools, settings, cwd, resume }) {
  const args = [
    '-p', prompt,
    '--model', settings.model, '--effort', settings.effort,
    // Partial messages too, so a long answer or thought is not taken for silence.
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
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
    let err = '';
    let session = '';
    let result; // the last `result` line: a late message can start another turn after one
    let why = ''; // why it was stopped
    let kill;
    const stop = (reason) => {
      if (why) return;
      why = reason;
      child.kill('SIGTERM');
      kill = setTimeout(() => child.kill('SIGKILL'), STOP_MS);
    };
    const cancelled = () => stop('stopped');
    signal?.addEventListener('abort', cancelled, { once: true });
    const quiet = setTimeout(() => stop(`stalled: no output for ${settings.stallMs / 1000} s${session && ` (session ${session})`}`), settings.stallMs);
    const over = () => {
      clearTimeout(kill);
      clearTimeout(quiet);
      signal?.removeEventListener('abort', cancelled);
    };
    const finish = (code) => {
      if (!result) return fail(new Error(`${name}: ${why || `claude exited ${code} with no result: ${err.slice(0, 300)}`}`));
      if (result.is_error || !result.structured_output) return fail(new Error(`${name}: ${result.subtype ?? 'error'}: ${String(result.result ?? err).slice(0, 300)}`));
      done({ ...result.structured_output, _session: result.session_id, _cost: result.total_cost_usd ?? 0 });
    };
    let rest = '';
    child.stdout.setEncoding('utf8').on('data', (d) => {
      if (!why) quiet.refresh();
      const lines = (rest + d).split('\n');
      rest = lines.pop();
      for (const line of lines) {
        let m;
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        session = m.session_id ?? session;
        if (m.type === 'result') result = m;
      }
    });
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      over();
      fail(e);
    });
    // A stopped call settles on `exit`, not `close`: a grandchild may hold the pipes open.
    child.on('exit', (code) => {
      over();
      if (signal?.aborted) fail(new Error(`${name}: stopped`));
      else if (why) finish(code);
    });
    child.on('close', finish);
  });
}
