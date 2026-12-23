// marckohlbrugge.network.json merges only the commit its session made and its
// review read. The stage is the real program; `claude` and `gh` are made up.
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import readline from 'node:readline';
import { ROOT } from '../lib/engine.mjs';

function world(sh) {
  const at = mkdtempSync(join(tmpdir(), 'marc-commit-'));
  const repo = join(at, 'repo');
  const origin = join(at, 'origin');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'feat/marc-m-1', repo]);
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim();
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.com');
  git('remote', 'add', 'origin', origin);
  writeFileSync(join(repo, 'a.txt'), 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'start');
  const answer = { status: 'done', changed: true, handoff: 'did it', question: '', correction: '', verdict: 'green', findings: [] };
  const result = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 's', total_cost_usd: 1, structured_output: answer });
  writeFileSync(join(at, 'claude'), `#!/bin/sh\n${sh}\necho '${result}'\n`, { mode: 0o755 });
  writeFileSync(join(at, 'gh'), `#!/bin/sh\necho "$@" >> '${join(at, 'gh.log')}'\necho https://example.com/pr/1\n`, { mode: 0o755 });
  return {
    git,
    pushed: () => execFileSync('git', ['-C', origin, 'rev-parse', 'feat/marc-m-1'], { encoding: 'utf8' }).trim(),
    gh: () => (existsSync(join(at, 'gh.log')) ? readFileSync(join(at, 'gh.log'), 'utf8') : ''),
    async stage(name, payload = { id: 'M-1', ask: 'change a', repo, worktree: repo, branch: 'feat/marc-m-1' }) {
      const child = spawn(process.execPath, [join(ROOT, 'factory', 'marckohlbrugge.mjs'), name], {
        stdio: ['pipe', 'pipe', 'inherit'],
        env: { ...process.env, PATH: `${at}${delimiter}${process.env.PATH}`, CLAUDE_CONFIG_DIR: at, FACTORY_AGENT: 'claude', FACTORY_OPEN_PR: '1', FACTORY_SHIP: '1' },
      });
      child.stdin.write(`${JSON.stringify({ v: 1, type: 'hello', neuron: name })}\n${JSON.stringify({ type: 'signal', re: 1, payload })}\n`);
      // Closing stdin would cancel the call, so it stays open until the answer.
      for await (const line of readline.createInterface({ input: child.stdout })) {
        const m = JSON.parse(line);
        if (m.re !== 1) continue;
        child.stdin.end();
        assert.equal(m.type, 'answer', m.message);
        return m;
      }
    },
  };
}

test('a session that leaves work uncommitted is blocked on you, not reviewed', async () => {
  const w = world('echo b >> a.txt');
  const r = await w.stage('claude-code-session');
  assert.deepEqual(r.to, ['ask-for-you']);
  assert.match(r.payload.question, /a\.txt/);
});

test('the commit the session made is the one pushed and the only one merged', async () => {
  const w = world('test -n "$(git log --grep=work --oneline)" || { echo b >> a.txt; git commit -qam work; }');
  const done = (await w.stage('claude-code-session')).payload;
  assert.equal(done.commit, w.git('rev-parse', 'HEAD'));
  const pr = (await w.stage('pull-request', done)).payload;
  assert.equal(w.pushed(), done.commit);
  await w.stage('production', pr);
  assert.match(w.gh(), new RegExp(`pr merge .* --match-head-commit ${done.commit}`));
});
