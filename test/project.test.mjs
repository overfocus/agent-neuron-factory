// A repository that is not an npm project: its factory.json says how it is tested, and no agent may change that.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { test } from 'node:test';
import { TOOLS } from '../factory/claude.mjs';
import { broken, install, lock, problemWith } from '../factory/lock.mjs';
import { project, testCommand, toolsIn } from '../factory/project.mjs';
import { decide } from '../factory/stages.mjs';

const PATH = process.env.PATH;
const CHECK = 'for t in tests/*.sh; do sh "$t" || exit 1; done\n';
const OWN = { test: 'sh check.sh', run: ['make', 'cc -c'], locked: ['check.sh', 'vendor/'] };

function repo(t, files) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-project-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-C', dir, ...args], { encoding: 'utf8' }).trim();
  const write = (all) => { for (const [f, text] of Object.entries(all)) { mkdirSync(dirname(join(dir, f)), { recursive: true }); writeFileSync(join(dir, f), typeof text === 'string' ? text : JSON.stringify(text)); } };
  const commit = (all) => { write(all); git('add', '-A'); git('commit', '-q', '-m', 'work'); return git('rev-parse', 'HEAD'); };
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  return { dir, git, write, commit, start: commit(files) };
}
const base = { 'factory.json': OWN, 'check.sh': CHECK, 'vendor/lib.h': '1', 'tests/old.sh': 'true\n' };
const NEW = { 'tests/new.sh': 'grep -q yes src/a.c\n' };

test('its own commands stand in for npm and node, and only where a stage may run those', (t) => {
  const { dir } = repo(t, base);
  const write = toolsIn(dir, TOOLS.write);
  for (const s of ['Bash(sh check.sh:*)', 'Bash(make:*)', 'Bash(cc -c:*)', 'Edit', 'Bash(git commit:*)']) assert.ok(write.includes(s), s);
  assert.ok(!write.some((s) => /npm|node/.test(s)));
  assert.deepEqual(toolsIn(dir, TOOLS.read), TOOLS.read);
  assert.deepEqual(testCommand(dir), ['sh', 'check.sh']);
});

test('without the file nothing changes', (t) => {
  const { dir } = repo(t, { 'package.json': { scripts: { test: 'x' } } });
  assert.equal(project(dir), undefined);
  assert.deepEqual(toolsIn(dir, TOOLS.write), TOOLS.write);
  assert.deepEqual(testCommand(dir), ['npm', 'test']);
  assert.equal(testCommand(repo(t, { a: '1' }).dir), undefined);
});

test('a file that cannot be used says why', async (t) => {
  for (const [said, why] of [
    ['{', /not JSON/], [[], /must be an object/], [{}, /`test` must be/], [{ test: 'make && rm x' }, /plain words/], [{ test: 'make', run: ['a) Bash(*'] }, /plain words/],
    [{ test: 'make', run: 'make' }, /list of texts/], [{ test: 'make', tests: 'x' }, /not known: tests/],
  ]) {
    const { dir } = repo(t, { 'factory.json': said });
    assert.throws(() => project(dir), why);
    assert.match(await install(dir), why);
  }
});

test('it is read from the commit, not from the working copy', (t) => {
  const r = repo(t, base);
  r.write({ 'factory.json': { test: 'true', run: ['curl'] } });
  assert.deepEqual(project(r.dir).test, ['sh', 'check.sh']);
});

test('setup is run, and has to leave the checkout clean', async (t) => {
  const r = repo(t, { 'factory.json': { test: 'true', setup: 'sh setup.sh' }, 'setup.sh': 'mkdir -p out && echo 1 > out/dep\n', '.gitignore': 'out\n' });
  assert.equal(await install(r.dir), '');
  assert.equal(readFileSync(join(r.dir, 'out/dep'), 'utf8'), '1\n');
  r.commit({ 'setup.sh': 'echo 1 > dep\n' });
  assert.match(await install(r.dir), /git does not ignore: dep/);
  r.commit({ 'setup.sh': 'echo no network; exit 3\n' });
  assert.match(await install(r.dir), /exit 3\nno network/);
});

test('tests are locked with its command, and with what it lists', async (t) => {
  const r = repo(t, base);
  r.commit(NEW);
  const said = { files: ['tests/new.sh'], command: ['sh', 'check.sh'] };
  assert.match(await problemWith(r.dir, r.start, { ...said, command: ['npm', 'test'] }), /must be sh check\.sh/);
  assert.match(await problemWith(r.dir, r.start, { ...said, command: ['sh'] }), /must be sh check\.sh/);
  assert.equal(await problemWith(r.dir, r.start, said), null);
  const held = lock(r.dir, r.start, said);
  r.commit({ 'src/a.c': 'yes\n' });
  assert.deepEqual(broken(r.dir, held), []);
  r.commit({ 'check.sh': 'true\n', 'vendor/lib.h': '2', 'vendor/more.h': '1', 'tests/old.sh': 'false\n' });
  assert.deepEqual(broken(r.dir, held).sort(), ['check.sh', 'tests/old.sh', 'vendor/lib.h', 'vendor/more.h']);
});

for (const [who, stage, sh, risk] of [
  ['tests agent', 'tests', `echo '{"test":"true"}' > factory.json && git add -A && git commit -qm work`, 'normal'],
  ['builder', 'build', `echo '{"test":"true","run":["curl"]}' > factory.json && git add -A && git commit -qm work`, 'low'],
  ['builder that does not commit it', 'build', `echo '{"test":"true"}' > factory.json`, 'low'],
]) {
  for (const has of [true, false]) {
    test(`a ${who} that ${has ? 'changes' : 'adds'} factory.json ends the task`, async (t) => {
      const r = repo(t, has ? base : { a: '1' });
      const bin = mkdtempSync(join(tmpdir(), 'factory-claude-'));
      t.after(() => rmSync(bin, { recursive: true, force: true }));
      const said = { type: 'result', subtype: 'success', is_error: false, total_cost_usd: 1, structured_output: { summary: 's', files: ['factory.json'], command: ['true'], tests: '' } };
      writeFileSync(join(bin, 'claude'), `#!/bin/sh\n${sh}\necho x >> ${join(bin, 'calls')}\necho '${JSON.stringify(said)}'\n`);
      chmodSync(join(bin, 'claude'), 0o755);
      Object.assign(process.env, { PATH: `${bin}${delimiter}${PATH}`, CLAUDE_CONFIG_DIR: bin, FACTORY_AGENT: 'claude' });
      const { payload } = await decide(stage, { id: 'x', ask: 'x', repo: r.dir, worktree: r.dir, risk, route: [], log: [] });
      assert.equal(payload.stopped, true);
      assert.match(payload.why, /only a person may/);
      assert.equal(readFileSync(join(bin, 'calls'), 'utf8'), 'x\n');
    });
  }
}
