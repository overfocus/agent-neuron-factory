// A lost try is resumed in the session chosen before it. The made-up `claude`
// keeps a transcript per session as the real one does (checked against 2.1.357):
// `--session-id` refuses a session that exists, `--resume` one that does not, and
// the cost it reports is the whole session's, with the one it was forked from.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { beforeEach, test } from 'node:test';
import { claude } from '../factory/claude.mjs';
import { decide } from '../factory/stages.mjs';

const PATH = process.env.PATH;
let dir;
const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const value = (args, flag) => args[args.indexOf(flag) + 1];

/** What each try does, in order: answer, die, die-early (no transcript yet), stall, over-cap, signed-out. */
const plan = (...tries) => writeFileSync(join(dir, 'plan'), JSON.stringify(tries));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'factory-session-'));
  mkdirSync(join(dir, 'projects', 'p'), { recursive: true });
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
if (process.env.WARM_UP) process.exit(0);
const fs = require('node:fs');
const D = ${JSON.stringify(dir)};
const args = process.argv.slice(2);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : undefined);
const file = (id) => D + '/projects/p/' + id + '.jsonl';
const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
const refuse = (why) => { console.error(why); process.exit(1); };
fs.appendFileSync(D + '/calls', JSON.stringify(args) + '\\n');
const n = fs.readFileSync(D + '/calls', 'utf8').trim().split('\\n').length;
const act = JSON.parse(fs.readFileSync(D + '/plan', 'utf8'))[n - 1] ?? 'answer';
const from = opt('--resume');
const id = opt('--session-id') ?? from;
if (act === 'signed-out') refuse('not signed in');
if (from && !fs.existsSync(file(from))) refuse('No conversation found');
if (opt('--session-id') && fs.existsSync(file(id))) refuse('already in use');
say({ type: 'system', subtype: 'init', session_id: id });
if (act === 'die-early') process.exit(3);
const total = (from ? Number(fs.readFileSync(file(from), 'utf8')) : 0) + 1;
fs.writeFileSync(file(id), String(total));
if (act === 'die') process.exit(3);
const result = { type: 'result', subtype: 'success', is_error: false, session_id: id, total_cost_usd: total };
if (act === 'over-cap') say({ ...result, subtype: 'error_max_budget_usd', is_error: true });
else if (act === 'stall') setInterval(() => {}, 1000);
else say({ ...result, structured_output: { report: 'done', summary: 's', spec: 'x', checks: [], files: [], tests: 't' } });
`);
  chmodSync(bin, 0o755);
  // macOS checks a new program at its first start, which can take longer than the
  // limits here on a busy machine: so it starts once, for nothing, before the clock runs.
  execFileSync(bin, { env: { ...process.env, WARM_UP: '1' } });
  Object.assign(process.env, { PATH: `${dir}${delimiter}${PATH}`, CLAUDE_CONFIG_DIR: dir, FACTORY_AGENT: 'claude' });
});

const call = (o = {}) => claude('research', { prompt: 'the task', schema: {}, tools: 'read', cwd: dir, settings: { model: 'm', effort: 'low', maxBudgetUsd: 1, stallMs: 1500 }, ...o });

for (const how of ['die', 'stall']) {
  test(`a try that is lost (${how}) is resumed in its own session`, async () => {
    plan(how, 'answer');
    const r = await call();
    const [first, second] = calls();
    assert.equal(value(first, '--session-id'), r._session);
    assert.equal(value(first, '-p'), 'the task');
    assert.equal(value(second, '--resume'), r._session);
    assert.ok(!second.includes('--fork-session'));
    assert.match(value(second, '-p'), /interrupted[\s\S]*the task$/);
    assert.match(r._retried, how === 'die' ? /exited 3/ : /stalled/);
    assert.equal(r._cost, 2); // the lost try's part is in it
  });
}

test('a try lost before claude kept anything starts the same session again', async () => {
  plan('die-early', 'answer');
  const r = await call();
  const [first, second] = calls();
  assert.equal(value(second, '--session-id'), value(first, '--session-id'));
  assert.equal(value(second, '-p'), 'the task');
  assert.equal(r.report, 'done');
});

test('two lost tries are the end, and the error names the session', async () => {
  plan('die', 'die', 'answer');
  await assert.rejects(call(), (e) => e.message.includes(`(session ${value(calls()[0], '--session-id')})`));
  assert.equal(calls().length, 2);
});

test('an answer that is an error, or a claude that never began, is not tried again', async () => {
  plan('over-cap');
  await assert.rejects(call(), /error_max_budget_usd/);
  assert.equal(calls().length, 1);
  plan('', 'signed-out');
  await assert.rejects(call(), /not signed in/);
  assert.equal(calls().length, 2);
});

test('build forks the spec session under its own id, resumes its own when lost, and each stage counts only its own cost', async () => {
  plan('answer', 'die', 'answer', 'answer');
  for (const args of [['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'start']]) execFileSync('git', ['-C', dir, ...args]);
  const task = { id: 'T-1', ask: 'a', repo: dir, worktree: dir, route: [], log: [], sessions: {}, costUsd: 0 };
  const spec = (await decide('spec', task)).payload;
  assert.equal(spec.costUsd, 1);
  const built = (await decide('build', spec)).payload;
  const [, fork, again] = calls();
  assert.equal(value(fork, '--resume'), spec.sessions.spec);
  assert.ok(fork.includes('--fork-session'));
  assert.equal(value(fork, '--session-id'), built.sessions.build);
  assert.equal(value(again, '--resume'), built.sessions.build);
  assert.match(built.retried.build, /exited 3/);
  assert.equal(built.costUsd, 3); // the spec 1, build's two tries 2; claude's own total for the build says 3 with the spec in it
  // A second build forks the first, and still adds only its own.
  const rebuilt = (await decide('build', built)).payload;
  assert.equal(value(calls()[3], '--resume'), built.sessions.build);
  assert.equal(rebuilt.costUsd, 4);
});
