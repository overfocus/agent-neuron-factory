// A Claude Code call that goes silent is stopped; one that keeps writing is not,
// however long it takes. A made-up `claude` on the PATH stands in for the real one.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { claude } from '../factory/claude.mjs';
import { ROOT } from '../lib/engine.mjs';

const PATH = process.env.PATH;
const RESULT = { type: 'result', subtype: 'success', is_error: false, session_id: 's-1', total_cost_usd: 0.5, structured_output: { report: 'done' } };

/** One call of a claude whose body is `script`; `say(o)` in it writes a line. */
async function call(script, stallMs) {
  const dir = mkdtempSync(join(tmpdir(), 'factory-stall-'));
  const bin = join(dir, 'claude');
  writeFileSync(bin, `#!${process.execPath}
if (process.env.WARM_UP) process.exit(0);
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid));
fs.writeFileSync(${JSON.stringify(join(dir, 'args'))}, JSON.stringify(process.argv));
const say = (o) => fs.writeSync(1, JSON.stringify(o) + '\\n');
const RESULT = ${JSON.stringify(RESULT)};
${script}
`);
  chmodSync(bin, 0o755);
  // macOS checks a new program at its first start, which can take longer than the
  // limits here on a busy machine: so it starts once, for nothing, before the clock runs.
  execFileSync(bin, { env: { ...process.env, WARM_UP: '1' } });
  process.env.PATH = `${dir}${delimiter}${PATH}`;
  const start = Date.now();
  const out = await claude('research', { prompt: 'p', schema: {}, tools: 'read', cwd: dir, settings: { model: 'm', effort: 'low', maxBudgetUsd: 1, stallMs, tries: 1 } }).then((value) => ({ value }), (error) => ({ error: error.message }));
  const pid = Number(readFileSync(join(dir, 'pid'), 'utf8'));
  let alive = true;
  try {
    process.kill(pid, 0);
  } catch {
    alive = false;
  }
  return { ...out, alive, ms: Date.now() - start, args: JSON.parse(readFileSync(join(dir, 'args'), 'utf8')) };
}

test('a silent claude is stopped', async () => {
  const r = await call("say({ type: 'system', subtype: 'init', session_id: 's-1' }); setInterval(() => {}, 1000);", 1000);
  assert.equal(r.error, 'research: stalled: no output for 1 s');
  assert.equal(r.alive, false);
});

test('a silent claude that ignores SIGTERM is killed', async () => {
  const r = await call("process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);", 1000);
  assert.match(r.error, /stalled/);
  assert.equal(r.alive, false);
});

test('a claude that keeps writing outlives the limit many times over', async () => {
  const r = await call("let n = 0; const t = setInterval(() => { say({ type: 'stream_event' }); if (++n === 15) { clearInterval(t); say(RESULT); } }, 200);", 1000);
  assert.equal(r.value?.report, 'done', r.error);
  assert.equal(r.value._cost, 0.5);
  assert.ok(r.ms > 2500, `${r.ms} ms`);
  for (const flag of ['stream-json', '--verbose', '--include-partial-messages']) assert.ok(r.args.includes(flag), flag);
});

test('a claude that hangs after its result still answers with it', async () => {
  const r = await call('say(RESULT); setInterval(() => {}, 1000);', 1000);
  assert.equal(r.value?.report, 'done', r.error);
  assert.equal(r.alive, false);
});

test('a result split across writes is read whole, and the last of two is the answer', async () => {
  const r = await call(`const l = JSON.stringify({ ...RESULT, structured_output: { report: 'é last' } }) + '\\n';
say({ ...RESULT, structured_output: { report: 'first' } });
const b = Buffer.from(l); const at = b.indexOf(0xc3) + 1;
fs.writeSync(1, b.subarray(0, at)); setTimeout(() => fs.writeSync(1, b.subarray(at)), 100);`, 5000);
  assert.equal(r.value?.report, 'é last', r.error);
});

test('a claude that fails says why', async () => {
  assert.match((await call("console.error('not signed in'); process.exit(1);", 5000)).error, /exited 1 with no result: not signed in/);
  assert.match((await call("say({ type: 'result', subtype: 'error_max_budget_usd', is_error: true, result: 'over budget' });", 5000)).error, /error_max_budget_usd: over budget/);
});

test("every real stage's stall limit is under its neuron's timeout, or it would never act", () => {
  const read = (f) => JSON.parse(readFileSync(join(ROOT, 'factory', f), 'utf8'));
  const limits = (file) => {
    const m = read(file);
    return (stage) => m.stages[stage]?.stallMs ?? m.default.stallMs;
  };
  const factory = limits('models.json');
  let checked = 0;
  const under = (n, stage, limit) => {
    assert.ok(limit(stage) + 10_000 < (n.timeout ?? 30_000), `${n.id}: stalls at ${limit(stage)} ms, times out at ${n.timeout}`);
    checked++;
  };
  const prompts = (stage, dir = '') => existsSync(join(ROOT, 'factory', 'prompts', dir, `${stage}.md`));
  for (const f of ['factory.network.json', 'implement.network.json']) for (const n of read(f).neurons) if (n.serve && prompts(n.id)) under(n, n.id, factory);
  for (const n of read('qa.network.json').neurons) if (prompts(`qa-${n.id}`)) under(n, `qa-${n.id}`, factory);
  for (const n of read('marckohlbrugge.network.json').neurons) if (n.serve && prompts(n.serve[2], 'marckohlbrugge')) under(n, n.serve[2], limits('marckohlbrugge.models.json'));
  assert.ok(checked >= 14, `${checked} stages checked`);
});
