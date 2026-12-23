// A cancelled stage stops its Claude Code call. A made-up `claude` on the PATH
// stands in for the real one: it writes its pid, then runs until it is stopped.
// The stage is spoken to as the engine speaks to it (SPEC 3.2).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import readline from 'node:readline';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { ROOT } from '../lib/engine.mjs';

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until(what, ok, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (ok()) return;
  assert.fail(`${what}: not within ${ms} ms`);
}

/** A stage with one call running in the made-up claude. */
async function running(t, file, stage, { stubborn = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-cancel-'));
  const pidFile = join(dir, 'pid');
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
${stubborn ? "process.on('SIGTERM', () => {});" : ''}
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`);
  chmodSync(bin, 0o755);
  const child = spawn(process.execPath, [join(ROOT, 'factory', file), stage], {
    env: { ...process.env, FACTORY_AGENT: 'claude', PATH: `${dir}${delimiter}${process.env.PATH}` },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let pid = 0;
  t.after(() => {
    child.kill('SIGKILL');
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  });
  const said = [];
  readline.createInterface({ input: child.stdout }).on('line', (l) => said.push({ ...JSON.parse(l), claudeAlive: pid ? alive(pid) : null }));
  const say = (m) => child.stdin.write(`${JSON.stringify(m)}\n`);
  say({ v: 1, type: 'hello', neuron: stage });
  say({ type: 'signal', re: 1, payload: { id: 'T-1', ask: 'Where is the cookie set?', repo: dir, route: [], log: [], sessions: {} } });
  await until('claude started', () => existsSync(pidFile) && readFileSync(pidFile, 'utf8'));
  pid = Number(readFileSync(pidFile, 'utf8'));
  return { child, said, say, pid, replies: () => said.filter((m) => m.re === 1) };
}

for (const [file, stage] of [['stage.mjs', 'research'], ['marckohlbrugge.mjs', 'triage']]) {
  test(`${file}: a cancel stops claude, then frees the slot with one quiet`, async (t) => {
    const s = await running(t, file, stage);
    s.say({ type: 'cancel', re: 1 });
    await until('a reply', () => s.replies().length);
    assert.equal(s.replies()[0].type, 'quiet');
    assert.equal(s.replies()[0].claudeAlive, false, 'claude was still running when the slot was freed');
    s.say({ type: 'ping', n: 7 });
    await until('a pong', () => s.said.some((m) => m.type === 'pong'));
    assert.equal(s.replies().length, 1);
  });
}

test('a claude that ignores SIGTERM is killed', async (t) => {
  const s = await running(t, 'stage.mjs', 'research', { stubborn: true });
  s.say({ type: 'cancel', re: 1 });
  await until('a reply', () => s.replies().length);
  assert.equal(s.replies()[0].claudeAlive, false);
});

test('a stage whose engine is gone stops claude before it exits', async (t) => {
  const s = await running(t, 'stage.mjs', 'research');
  s.child.stdin.end();
  await until('the stage exited', () => s.child.exitCode !== null);
  assert.equal(s.child.exitCode, 0);
  assert.equal(alive(s.pid), false);
});
