// marckohlbrugge.network.json, a second factory unrelated to the first, run on
// the real engine with its stand-in stages and a person on the desk played by
// the test. Every issue's route is asserted from the answers its trace ends in.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, ROOT, runNetwork } from '../lib/engine.mjs';

const FILE = join(ROOT, 'factory', 'marckohlbrugge.network.json');
const dir = () => mkdtempSync(join(tmpdir(), 'marc-'));
const issue = (source, payload) => ({ source, payload: { from: source, ...payload }, replaces: payload.id });

/** Runs issues, each with its own source; the desk is answered from a script of choices by issue id. */
async function run(issues, answers = {}) {
  const at = dir();
  // Each issue names its own source (an input's `source` wins over runNetwork's).
  const r = await runNetwork(FILE, undefined, issues, {
    dir: at,
    person: (item) => answers[String(item.title).split(':')[0]]?.shift() ?? null,
  });
  const out = {};
  for (const t of r.result?.traces ?? []) for (const a of t.answers) out[a.payload.id] = a.payload;
  const events = readFileSync(join(at, 'stream.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  return { ...r, out, events };
}

test('the network passes the engine check', () => {
  const r = check(FILE);
  assert.ok(r.ok, r.out);
});

test('routes without a person: declined, stale, shipped with a follow-up check, a lesson', async () => {
  const { code, out, result, events } = await run([
    issue('customers', { id: 'M-1', ask: 'A duplicate of the export bug' }),
    issue('report-forms', { id: 'M-2', ask: 'Old idea for the sidebar [stale]' }),
    issue('sentry', { id: 'M-3', ask: 'Fix the crash on the invoice page' }),
    issue('you', { id: 'M-4', ask: 'Rename the dashboard tab [correction]' }),
  ]);
  assert.equal(code, 0);
  assert.equal(out['M-1'].outcome, 'declined');
  assert.deepEqual(out['M-1'].route, ['triage', 'canceled']);
  assert.deepEqual(out['M-2'].route, ['triage', 'backlog', 'canceled']);
  assert.deepEqual(out['M-3'].route, ['triage', 'backlog', 'handed-to-bridge', 'agent-pickup', 'claude-code-session', 'pull-request', 'ship-policy', 'production', 'bridge']);
  assert.equal(out['M-3'].outcome, 'shipped');
  // The deploy's dated check came due at once, went back to Bridge, and found nothing.
  const check = events.find((e) => e.type === 'answer' && e.from === 'claude-code-session' && e.payload?.data?.id === 'M-3-check');
  assert.equal(check?.payload.data.outcome, 'checked: nothing to fix');
  assert.deepEqual(check.payload.data.route, ['handed-to-bridge', 'agent-pickup', 'claude-code-session']);
  assert.equal(out['M-4'].outcome, 'shipped');
  assert.equal(out['M-4:lesson'].outcome, 'lesson written');
  assert.equal(result.totals.errors, 0);
});

test('your part: a blocked session resumes on your answer, a sensitive ship waits for your yes, and close cancels', async () => {
  const { code, out } = await run(
    [
      issue('you', { id: 'M-5', ask: 'Pick the chart library [blocked]' }),
      issue('agents', { id: 'M-6', ask: 'Change the billing retry window' }),
      issue('you', { id: 'M-7', ask: 'Move the auth cookie to a new domain' }),
      issue('report-forms', { id: 'M-8', ask: 'Tidy the footer links [changes]' }),
    ],
    { 'M-5': ['answer'], 'M-6': ['yes'], 'M-7': ['close'], 'M-8': ['yes'] },
  );
  assert.equal(code, 0);
  assert.deepEqual(out['M-5'].route.slice(0, 7), ['triage', 'backlog', 'handed-to-bridge', 'agent-pickup', 'claude-code-session', 'ask-for-you', 'waiting-on-you']);
  assert.equal(out['M-5'].answered, 'answer');
  assert.equal(out['M-5'].outcome, 'shipped');
  assert.equal(out['M-5'].pickups, 2);
  assert.ok(out['M-6'].route.includes('waiting-on-you'));
  assert.equal(out['M-6'].yes, true);
  assert.equal(out['M-6'].outcome, 'shipped');
  assert.deepEqual(out['M-7'].route.slice(-4), ['ship-policy', 'ask-for-you', 'waiting-on-you', 'canceled']);
  assert.equal(out['M-7'].outcome, 'closed by you');
  // The review pass wanted changes; your yes ships it anyway, and the findings stay on the issue.
  assert.deepEqual(out['M-8'].review.findings, ['the stand-in review wants changes']);
  assert.equal(out['M-8'].why, 'the review pass wants changes');
  assert.equal(out['M-8'].outcome, 'shipped');
});
