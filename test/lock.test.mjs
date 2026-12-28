// The test lock over a real git repository and a real test run. A made-up
// `claude` does for each stage what the test says: shell commands, then an answer.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { run } from '../factory/lock.mjs';
import { decide } from '../factory/stages.mjs';
import { ROOT, runFactory, tasks } from '../lib/engine.mjs';

const PATH = process.env.PATH;
let n = 0;

function world(t, script) {
  const at = realpathSync(mkdtempSync(join(tmpdir(), 'factory-lock-')));
  const repo = join(at, 'repo');
  mkdirSync(join(repo, 'test'), { recursive: true });
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim();
  git(repo, 'init', '-q', '-b', 'main');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' } }));
  writeFileSync(join(repo, 'math.mjs'), 'export const add = (a, b) => a + b;\n');
  writeFileSync(join(repo, 'test', 'add.test.mjs'), "import assert from 'node:assert';\nimport { add } from '../math.mjs';\nassert.equal(add(1, 2), 3);\n");
  git(repo, 'add', '-A');
  git(repo, 'commit', '-q', '-m', 'start');
  writeFileSync(join(at, 'script.json'), JSON.stringify(script));
  writeFileSync(join(at, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const { execSync } = require('node:child_process');
const args = process.argv.slice(2);
const prompt = args[args.indexOf('-p') + 1];
const stage = prompt.match(/## Your stage: (\\S+)/)[1];
fs.appendFileSync(${JSON.stringify(join(at, 'calls'))}, JSON.stringify({ stage, prompt, args }) + '\\n');
const nth = fs.readFileSync(${JSON.stringify(join(at, 'calls'))}, 'utf8').trim().split('\\n').filter((l) => JSON.parse(l).stage === stage).length;
const all = JSON.parse(fs.readFileSync(${JSON.stringify(join(at, 'script.json'))}, 'utf8'))[stage];
const { sh, ...answer } = all[Math.min(nth, all.length) - 1];
if (sh) execSync(sh, { stdio: 'inherit' });
fs.writeSync(1, JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', total_cost_usd: 1, structured_output: answer }) + '\\n');
`);
  chmodSync(join(at, 'claude'), 0o755);
  Object.assign(process.env, { PATH: `${at}${delimiter}${PATH}`, CLAUDE_CONFIG_DIR: at, FACTORY_AGENT: 'claude' });
  const id = `lock-${process.pid}-${n++}`;
  // The factory puts a task's worktree in its own work/ folder.
  t.after(() => rmSync(join(ROOT, 'work', `feat-factory-${id}`), { recursive: true, force: true }));
  return {
    repo,
    id,
    head: (p) => git(p.worktree, 'rev-parse', 'HEAD'),
    log: join(at, 'calls'),
    calls: (stage) => readFileSync(join(at, 'calls'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((c) => c.stage === stage),
    /** The implement stage, step by step, and what after-implement does with it. */
    async implement(task = {}) {
      let p = { id, ask: 'Add double()', repo, risk: 'normal', route: [], log: [], sessions: {}, ...task };
      for (const s of ['tests', 'build', 'verify']) p = (await decide(s, p)).payload;
      return decide('after-implement', p);
    },
  };
}

/** Gives the world's repository one dependency, without a lockfile. */
function depends({ repo }, dep) {
  mkdirSync(join(repo, 'dep'));
  writeFileSync(join(repo, 'dep', 'package.json'), JSON.stringify({ name: 'dep', version: '1.0.0' }));
  writeFileSync(join(repo, 'dep', 'index.js'), '');
  writeFileSync(join(repo, '.gitignore'), 'node_modules\n');
  writeFileSync(join(repo, 'package.json'), JSON.stringify({ type: 'module', scripts: { test: 'node --test' }, dependencies: { dep } }));
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', 'a dependency']);
}

const commit = (sh) => `${sh} && git add -A && git commit -q -m work`;
const TEST = `printf "import assert from 'node:assert';\\nimport * as m from '../math.mjs';\\nassert.equal(m.double(2), 4);\\n" > test/double.test.mjs`;
const RIGHT = 'echo "export const double = (a) => a * 2;" >> math.mjs';
const WRONG = 'echo "export const double = (a) => a * 3;" >> math.mjs';
const tests = { sh: commit(TEST), summary: 'double() doubles', files: ['test/double.test.mjs'], command: ['npm', 'test'] };
const build = (sh) => ({ sh: commit(sh), summary: 'built', files: [], tests: 'ran' });
const after = [{ review: false, security: false, why: 'plain' }];
const verify = [{ passed: true, checks: ['ok'] }];
const base = { tests: [tests], build: [build(RIGHT)], verify, 'after-implement': after };

test('tests are written first, seen to fail and locked, and the build makes them pass', async (t) => {
  const w = world(t, base);
  const { payload, to } = await w.implement();
  assert.deepEqual(to, ['finish']);
  assert.equal(payload.stopped, undefined);
  assert.deepEqual(payload.route, ['tests', 'build', 'verify', 'after-implement']);
  assert.deepEqual(payload.tests.files, ['test/double.test.mjs']);
  assert.match(w.calls('build')[0].prompt, /"test\/double\.test\.mjs"/);
  assert.equal(payload.costUsd, 4);
});

for (const [what, sh, named] of [
  ['edits a new test', `${RIGHT} && echo "" >> test/double.test.mjs`, /test\/double\.test\.mjs/],
  ['deletes an old test', `${RIGHT} && git rm -q test/add.test.mjs`, /test\/add\.test\.mjs/],
  ['moves a test', `${RIGHT} && git mv test/double.test.mjs test/other.test.mjs`, /test\/double\.test\.mjs/],
  ['swaps the npm script', `${RIGHT} && sed -i.bak "s/node --test/true/" package.json && rm package.json.bak`, /npm script/],
]) {
  test(`a builder that ${what} ends the task`, async (t) => {
    const w = world(t, { ...base, build: [build(sh)] });
    const { payload, to } = await w.implement();
    assert.deepEqual(to, ['finish']);
    assert.match(payload.why, /changed locked tests/);
    assert.match(payload.why, named);
    assert.equal(w.calls('build').length, 1);
    assert.throws(() => w.calls('verify').at(0).stage); // no judgement is paid for
    assert.equal((await decide('finish', payload)).payload.outcome, 'stopped');
  });
}

test('an edit left uncommitted breaks the lock too, and a new test file does not', async (t) => {
  const w = world(t, { ...base, build: [{ ...build(RIGHT), sh: `${commit(RIGHT)} && echo "" >> test/add.test.mjs` }] });
  assert.match((await w.implement()).payload.why, /test\/add\.test\.mjs/);
  const v = world(t, { ...base, build: [build(`${RIGHT} && echo "" > test/more.test.mjs`)] });
  assert.equal((await v.implement()).payload.stopped, undefined);
});

test('a build whose locked tests fail is built again, whatever the builder says, without new tests', async (t) => {
  const w = world(t, { ...base, build: [build(WRONG), build('sed -i.bak "s/a \\* 3/a * 2/" math.mjs && rm math.mjs.bak'), build('echo "// named" >> math.mjs')] });
  const first = await w.implement();
  assert.deepEqual(first.to, ['implement']);
  assert.match(first.payload.verified.checks[0], /locked tests fail/);
  const second = await w.implement(first.payload);
  assert.deepEqual(second.to, ['finish']);
  assert.equal(second.payload.verified.passed, true);
  assert.equal(w.calls('tests').length, 1);
  assert.match(w.calls('build')[1].prompt, /locked tests fail/);
  // Sent back by a review after a passed verify: the builder is not told that its checks failed.
  await w.implement({ ...second.payload, findings: ['name it better'] });
  assert.match(w.calls('build')[2].prompt, /name it better/);
  assert.doesNotMatch(w.calls('build')[2].prompt, /"verified"/);
});

test('a build that leaves its fix uncommitted is built again: the tests would pass, the branch would not', async (t) => {
  const w = world(t, { ...base, build: [{ ...build(RIGHT), sh: RIGHT }, build('true')] });
  const first = await w.implement();
  assert.deepEqual(first.to, ['implement']);
  assert.match(first.payload.verified.checks[0], /not committed: math\.mjs/);
  const { payload, to } = await w.implement(first.payload);
  assert.deepEqual(to, ['finish']);
  assert.equal(payload.commit, w.head(payload));
  assert.equal(payload.verified.commit, payload.commit);
});

test('a file left untracked counts as uncommitted, what the test run itself leaves does not', async (t) => {
  const w = world(t, { ...base, build: [{ ...build(RIGHT), sh: `${commit(RIGHT)} && touch forgotten.mjs` }] });
  assert.match((await w.implement()).payload.verified.checks[0], /not committed: forgotten\.mjs/);
  // The locked command writes a file each time it runs; a rebuild is not blamed for it.
  const v = world(t, { ...base, tests: [{ ...tests, sh: commit(`${TEST} && echo "require('fs').writeFileSync('report.txt', '')" > test/report.test.cjs`), files: [...tests.files, 'test/report.test.cjs'] }], build: [build(WRONG), { ...build(''), sh: 'sed -i.bak "s/a \\* 3/a * 2/" math.mjs && rm math.mjs.bak && git commit -qam fix' }] });
  const first = await v.implement();
  assert.match(first.payload.verified.checks[0], /locked tests fail/);
  assert.deepEqual((await v.implement(first.payload)).to, ['finish']);
});

test('a first build that commits nothing is not a build', async (t) => {
  const w = world(t, { ...base, tests: [{ summary: 'only wording', files: [], command: [] }], build: [{ ...build(''), sh: 'true' }] });
  assert.match((await w.implement()).payload.verified.checks[0], /nothing was committed/i);
});

test('a verify that changes the code did not check the commit', async (t) => {
  const w = world(t, { ...base, verify: [{ ...verify[0], sh: 'echo "" >> math.mjs' }] });
  const { payload, to } = await w.implement();
  assert.deepEqual(to, ['implement']);
  assert.match(payload.verified.checks.at(-1), /verify changed math\.mjs/);
});

test('finish refuses a branch that moved after it was checked', async (t) => {
  const w = world(t, base);
  const { payload } = await w.implement();
  assert.match((await decide('finish', payload)).payload.outcome, /^branch ready/);
  execFileSync('git', ['-C', payload.worktree, 'commit', '-q', '--allow-empty', '-m', 'late']);
  const { payload: late } = await decide('finish', payload);
  assert.equal(late.outcome, 'stopped');
  assert.match(late.why, /moved after it was checked/);
});

test('with FACTORY_OPEN_PR=1 exactly the checked commit is pushed', async (t) => {
  const w = world(t, base);
  const origin = mkdtempSync(join(tmpdir(), 'factory-origin-'));
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['-C', w.repo, 'remote', 'add', 'origin', origin]);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, 'gh'), '#!/bin/sh\necho https://example.com/pr/1\n', { mode: 0o755 });
  process.env.FACTORY_OPEN_PR = '1';
  t.after(() => delete process.env.FACTORY_OPEN_PR);
  const { payload } = await w.implement();
  assert.equal((await decide('finish', payload)).payload.outcome, 'draft pull request: https://example.com/pr/1');
  assert.equal(execFileSync('git', ['-C', origin, 'rev-parse', payload.branch], { encoding: 'utf8' }).trim(), payload.commit);
});

test('with FACTORY_OPEN_PR=1 a branch the review still objects to is not pushed', async (t) => {
  const w = world(t, { ...base, review: [{ verdict: 'fix', findings: ['math.mjs:1 is wrong'] }] });
  const origin = mkdtempSync(join(tmpdir(), 'factory-origin-'));
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['-C', w.repo, 'remote', 'add', 'origin', origin]);
  process.env.FACTORY_OPEN_PR = '1';
  t.after(() => delete process.env.FACTORY_OPEN_PR);
  const { payload } = await w.implement();
  const { payload: reviewed, to } = await decide('review', { ...payload, builds: 3 });
  assert.deepEqual(to, ['finish']);
  const { payload: end } = await decide('finish', reviewed);
  assert.match(end.outcome, /^not ready: the review still objects/);
  assert.deepEqual(end.findings, ['math.mjs:1 is wrong']);
  assert.equal(execFileSync('git', ['-C', origin, 'for-each-ref'], { encoding: 'utf8' }), '');
});

test('tests that pass before the code are sent back once with the reason, then the task stops', async (t) => {
  const empty = { ...tests, sh: commit('echo "" > test/double.test.mjs') };
  const w = world(t, { ...base, tests: [empty, tests] });
  assert.equal((await w.implement()).payload.stopped, undefined);
  assert.match(w.calls('tests')[1].prompt, /pass before the code is written/);
  const v = world(t, { ...base, tests: [empty, { ...empty, sh: 'true' }] });
  assert.match((await v.implement()).payload.why, /could not be locked: The new tests pass before/);
});

test('a tests step may change only what it lists, must commit it, and cannot name any command', async (t) => {
  for (const [bad, why] of [
    [{ ...tests, sh: commit(`${TEST} && ${RIGHT}`) }, /not in `files`: math\.mjs/],
    [{ ...tests, sh: TEST }, /not committed/],
    [{ ...tests, command: ['sh', '-c', 'exit 1'] }, /`command` must be/],
    [{ ...tests, command: ['npm', 'publish'] }, /`command` must be/],
  ]) {
    const w = world(t, { ...base, tests: [bad, { ...bad, sh: 'true' }] });
    assert.match((await w.implement()).payload.why, why);
  }
});

test('a change nothing can test, or a low-risk one, is built without a lock, and the log says so', async (t) => {
  const w = world(t, { ...base, tests: [{ summary: 'only wording', files: [], command: [] }] });
  const { payload } = await w.implement();
  assert.equal(payload.stopped, undefined);
  assert.ok(payload.log.includes('tests: none written: only wording'));
  const v = world(t, base);
  const low = (await v.implement({ risk: 'low' })).payload;
  assert.deepEqual(low.route, ['build', 'verify', 'after-implement']);
  assert.ok(low.log.some((l) => /low risk/.test(l)));
});

test('a test run that hangs is killed with what it started', async (t) => {
  const w = world(t, base);
  writeFileSync(join(w.repo, 'hang.mjs'), `import { spawn } from 'node:child_process';\nconst c = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { stdio: 'inherit' });\nconsole.log('pid ' + c.pid);\n`);
  const r = await run(w.repo, ['node', 'hang.mjs'], 1500);
  assert.equal(r.ok, false);
  assert.match(r.why, /still running after 1.5 s/);
  assert.throws(() => process.kill(Number(r.why.match(/pid (\d+)/)[1]), 0));
});

test('a fresh worktree has its dependencies before a stage starts, and nothing else changed', async (t) => {
  const w = world(t, { ...base, tests: [{ ...tests, sh: `test -e node_modules/dep/index.js && ${tests.sh}` }] });
  depends(w, 'file:./dep');
  const { payload, to } = await w.implement();
  assert.deepEqual(to, ['finish']);
  assert.ok(payload.verified.passed);
  assert.deepEqual(payload.leftovers, []);
});

test('dependencies that cannot be installed stop the task before a model is asked', async (t) => {
  for (const risk of ['normal', 'low']) {
    const w = world(t, base);
    depends(w, 'file:./gone.tgz');
    const { payload, to } = await w.implement({ risk });
    assert.deepEqual(to, ['finish']);
    assert.match(payload.why, /could not be installed/);
    assert.equal(existsSync(w.log), false);
    assert.equal((await decide('finish', payload)).payload.outcome, 'stopped');
  }
});

test('a check the setup stopped ends the task with its reason, without another build', async (t) => {
  // It says passed as well: what was not checked did not pass.
  const w = world(t, { ...base, verify: [{ passed: true, checks: ['no build'], setup: 'next: command not found' }] });
  const { payload, to } = await w.implement();
  assert.deepEqual(to, ['finish']);
  assert.equal(payload.verified.passed, false);
  assert.match(payload.why, /setup.*next: command not found/);
  assert.equal(w.calls('build').length, 1);
  assert.equal(w.calls('after-implement').length, 0);
});

test('on the engine: a broken lock stops the task with its reason, a kept one leaves a branch', async (t) => {
  const start = [{ next: 'implement', risk: 'normal', pr: '', why: 'clear' }];
  for (const [b, outcome, why] of [[build(RIGHT), /^branch ready, not pushed/, undefined], [build(`${RIGHT} && git rm -q test/double.test.mjs`), /^stopped$/, /changed locked tests: test\/double\.test\.mjs/]]) {
    const w = world(t, { ...base, start, build: [b] });
    const { code, result } = await runFactory([{ id: w.id, ask: 'Add double()', repo: w.repo }], { dir: mkdtempSync(join(tmpdir(), 'factory-')), real: true });
    assert.equal(code, 0);
    const task = tasks(result)[w.id];
    assert.match(task.outcome, outcome);
    if (why) assert.match(task.why, why);
    assert.equal(execFileSync('git', ['-C', w.repo, 'status', '--porcelain'], { encoding: 'utf8' }), '');
  }
});
