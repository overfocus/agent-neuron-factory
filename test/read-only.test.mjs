// A read-only stage can't write, whatever it is talked into running.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { readOnly } from '../factory/claude.mjs';
import { refusal } from '../factory/read-only.mjs';

const STARTS = ['git log', 'git diff', 'git show', 'gh pr diff', 'ls'];

test('reading passes', () => {
  for (const c of ['git diff main...HEAD', 'git diff HEAD~1 -- "src/*.ts"', "git log --oneline --grep='a|b'", 'git show HEAD^', 'git diff --output-indicator-new=+', 'gh pr diff 12', 'ls -la src'])
    assert.equal(refusal(c, STARTS), '', c);
});

test('writing, chaining and dodging are refused', () => {
  for (const c of [
    'git diff --output=x', 'git diff --output x', 'git log -p --output=x', 'git show --out=x',
    `git diff --out"put=x"`, `git diff '--output=x'`, 'git diff --out\\put=x', 'git diff {--output=x,HEAD}', 'git diff *', "git diff $'--output=x'",
    'git diff > x', 'git diff | tee x', 'git diff; rm x', 'git diff && rm x', 'git diff\nrm x', 'git diff "$(rm x)"', 'git diff "`rm x`"',
    'rm x', 'git push', 'git diffx', 'git -c a=b diff', 'A=b git diff', "git diff 'x", '', undefined,
  ])
    assert.notEqual(refusal(c, STARTS), '', String(c));
});

test('the hook claude is given refuses with exit 2, and lets reading through', () => {
  const args = readOnly('read');
  const { command } = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].hooks[0];
  const hook = (input) => spawnSync('sh', ['-c', command], { input, encoding: 'utf8' });
  const run = (c) => hook(JSON.stringify({ tool_input: { command: c } }));
  assert.equal(run('git diff main...HEAD').status, 0);
  const no = run('git diff --output=x');
  assert.equal(no.status, 2);
  assert.match(no.stderr, /writes a file/);
  assert.equal(hook('not json').status, 2);
  assert.deepEqual(readOnly('write'), []);
});
