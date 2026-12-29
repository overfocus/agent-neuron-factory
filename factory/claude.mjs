// One Claude Code call (`claude -p`), shared by both factories' real stages:
// a prompt, a JSON schema the answer must fit, the tools it may use, and the
// model, effort and spending cap. It runs in `cwd` and answers the schema's
// object, plus the session it ran in (`_session`) and what it cost (`_cost`).
// claude writes its events as they happen. One that writes nothing for `stallMs`
// is stopped, long before the neuron's timeout.
//
// The session's id is chosen here, before the first try. So when claude stalls
// or dies, the next try resumes that session and keeps the work done so far. An
// answer that is an error (over its cap, an API failure) is not tried again:
// claude has retried what can be retried, and a cap is a cap.
// When the engine cancels the stage's call (serve.mjs), claude is stopped and
// the call fails once it is gone.
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { toolsIn } from './project.mjs';
import { stopping } from './serve.mjs';

const TRIES = 2;
const CONTINUE = 'An earlier try of this task was interrupted. This session holds what it did, so go on from there and do not redo finished work. The task again:\n\n';

/** How long a stopped claude has to exit before it is killed. */
const STOP_MS = 1500;

export const live = () => process.env.FACTORY_AGENT === 'claude';

export const TOOLS = {
  read: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(gh pr diff:*)', 'Bash(gh pr view:*)', 'Bash(ls:*)'],
  check: ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(node:*)', 'Bash(ls:*)'],
  web: ['Read', 'Grep', 'Glob', 'Bash(curl:*)', 'Bash(git log:*)', 'Bash(ls:*)'],
  write: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npm install:*)', 'Bash(npm ci:*)', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(mkdir:*)'],
  issues: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(ls:*)', 'Bash(gh issue list:*)', 'Bash(gh issue view:*)'],
};

/** The sets that only read. A review of somebody else's pull request runs on one of these. */
const READ_ONLY = ['read', 'issues'];
const GUARD = fileURLToPath(new URL('./read-only.mjs', import.meta.url));
const quote = (s) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * What holds a read-only stage to reading, whatever the repository's or the
 * user's own settings allow: no other built-in tool, no MCP server, and every
 * shell command checked by read-only.mjs first.
 */
export function readOnly(tools) {
  if (!READ_ONLY.includes(tools)) return [];
  const starts = TOOLS[tools].flatMap((t) => t.match(/^Bash\((.+):\*\)$/)?.[1] ?? []);
  const command = [process.execPath, GUARD, JSON.stringify(starts)].map(quote).join(' ');
  return [
    '--tools', 'Read,Grep,Glob,Bash',
    '--strict-mcp-config',
    '--settings', JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command, onFailure: 'block' }] }] } }),
  ];
}

/** Whether claude has a transcript of the session: `--session-id` refuses one that exists, `--resume` one that does not. */
function started(id) {
  const projects = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
  return existsSync(projects) && readdirSync(projects).some((dir) => existsSync(join(projects, dir, `${id}.jsonl`)));
}

/**
 * Answers the schema's object with `_session`, `_cost`, `_total` and, when a try
 * was lost, `_retried`: why. claude reports a session's whole cost, with that of
 * the session it was forked from and of a try it resumed: that is `_total`. `_cost`
 * is this call's own part.
 *
 * @param {string} name   the stage, for errors
 * @param {object} o
 * @param {string} o.prompt
 * @param {object} o.schema
 * @param {string} o.tools     a key of TOOLS
 * @param {{model: string, effort: string, maxBudgetUsd: number, stallMs: number, tries?: number}} o.settings
 * @param {string} o.cwd
 * @param {{id: string, total: number}} [o.resume]  a session to resume, as a fork, and its `_total`
 */
export async function claude(name, { prompt, schema, tools, settings, cwd, resume }) {
  const id = randomUUID();
  const lost = [];
  for (;;) {
    const again = lost.length > 0 && started(id);
    const session = again ? ['--resume', id] : [...(resume ? ['--resume', resume.id, '--fork-session'] : []), '--session-id', id];
    try {
      const answer = await once(name, { prompt: again ? CONTINUE + prompt : prompt, schema, tools, settings, cwd, session });
      return { ...answer, _cost: Math.max(0, answer._total - (resume?.total ?? 0)), _session: id, ...(lost.length && { _retried: lost.join('; ') }) };
    } catch (e) {
      // `lost`: it stalled or died on the way, with no answer.
      if (!e.lost || lost.length + 1 >= (settings.tries ?? TRIES)) {
        if (e.lost && started(id)) e.message += ` (session ${id})`;
        throw e;
      }
      lost.push(e.message);
      console.error(`${e.message}: trying again in session ${id}`);
    }
  }
}

/** One claude process, to its answer or its failure. */
function once(name, { prompt, schema, tools, settings, cwd, session }) {
  const args = [
    '-p', prompt,
    '--model', settings.model, '--effort', settings.effort,
    // Partial messages too, so a long answer or thought is not taken for silence.
    '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--json-schema', JSON.stringify(schema),
    '--permission-mode', 'dontAsk',
    '--allowedTools', ...toolsIn(cwd, TOOLS[tools]),
    ...readOnly(tools),
    '--max-budget-usd', String(settings.maxBudgetUsd),
  ];
  args.push(...session);
  const signal = stopping();
  if (signal?.aborted) return Promise.reject(new Error(`${name}: stopped`));
  return new Promise((done, fail) => {
    // Not detached: claude stays in the stage's process group, so whatever the
    // engine kills with the stage, claude is killed with it.
    const child = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let err = '';
    let begun = false; // it wrote an event, so it got as far as a session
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
    const quiet = setTimeout(() => stop(`stalled: no output for ${settings.stallMs / 1000} s`), settings.stallMs);
    const over = () => {
      clearTimeout(kill);
      clearTimeout(quiet);
      signal?.removeEventListener('abort', cancelled);
    };
    const finish = (code) => {
      // One that never began (not signed in, a bad flag) would only fail the same way again.
      if (!result) return fail(Object.assign(new Error(`${name}: ${why || `claude exited ${code} with no result: ${err.slice(0, 300)}`}`), { lost: begun || Boolean(why) }));
      if (result.is_error || !result.structured_output) return fail(new Error(`${name}: ${result.subtype ?? 'error'}: ${String(result.result ?? err).slice(0, 300)}`));
      done({ ...result.structured_output, _total: result.total_cost_usd ?? 0 });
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
        begun = true;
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
