// Every route of the factory, run on the real engine with the stand-in
// stages, and a person on the desk played by the test. What is asserted is
// the route each task took (the `route` its payload carries) and its outcome.
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, FACTORY, QA, ROOT, runFactory, runQa, tasks } from '../lib/engine.mjs';

const dir = () => mkdtempSync(join(tmpdir(), 'factory-'));

/** A person who answers each desk item by its neuron, from a script of choices per neuron (used in order). */
function person(script) {
  const left = Object.fromEntries(Object.entries(script).map(([k, v]) => [k, [...v]]));
  return (item) => left[item.neuron]?.shift() ?? null;
}

test('every network file passes the engine check', () => {
  for (const f of [FACTORY, QA, join(ROOT, 'factory', 'implement.network.json')]) {
    const r = check(f);
    assert.ok(r.ok, r.out);
  }
});

test('start routes without a person: research, a low-risk change, a sensitive one sent back by review', async () => {
  const { code, result } = await runFactory(
    [
      { id: 'T-1', ask: 'Where is the session cookie set?' },
      { id: 'T-2', ask: 'Fix the typo in the footer copy' },
      { id: 'T-3', ask: 'Bump the login config timeout [flaw]' },
      { id: 'T-4', ask: 'Review pull request 12' },
    ],
    { dir: dir() },
  );
  assert.equal(code, 0);
  const t = tasks(result);
  assert.deepEqual(t['T-1'].route, ['start', 'research']);
  assert.ok(t['T-1'].report);
  // Low risk: review skipped, and the log says so.
  assert.deepEqual(t['T-2'].route, ['start', 'build', 'verify', 'after-implement', 'finish']);
  assert.ok(t['T-2'].log.some((l) => l.startsWith('review skipped')), t['T-2'].log.join('; '));
  // Sensitive: security first; review finds a flaw once; the rebuild is reviewed again.
  assert.deepEqual(t['T-3'].route, ['start', 'build', 'verify', 'after-implement', 'security', 'review', 'build', 'verify', 'after-implement', 'review', 'finish']);
  assert.deepEqual(t['T-4'].route, ['start', 'review', 'finish']);
  assert.equal(t['T-4'].outcome, 'review written');
  assert.equal(result.totals.errors, 0);
});

test('triage asks a person; a spec is sent back once, then approved and built', async () => {
  const { code, result } = await runFactory([{ id: 'T-5', ask: 'Make onboarding better for new teams' }], {
    dir: dir(),
    person: person({ 'ask-triage': ['spec'], 'ask-spec': ['revise', 'approve'] }),
  });
  assert.equal(code, 0);
  const t = tasks(result)['T-5'];
  assert.deepEqual(t.route, [
    'start', 'triage', 'gate-triage:spec',
    'spec', 'gate-spec:revise',
    'spec', 'gate-spec:approve',
    'build', 'verify', 'after-implement', 'review', 'finish',
  ]);
  assert.equal(t.outcome, 'pull request opened from feat/factory-t-5');
});

test('a mock-up the person stops ends without a pull request', async () => {
  const { result } = await runFactory([{ id: 'T-6', ask: 'Mock up a settings page' }], {
    dir: dir(),
    person: person({ 'ask-design': ['stop'] }),
  });
  const t = tasks(result)['T-6'];
  assert.deepEqual(t.route, ['start', 'design', 'gate-design:stop', 'finish']);
  assert.equal(t.outcome, 'stopped');
});

test('security escalates to a person, whose choice applies the proposed change', async () => {
  const { result } = await runFactory([{ id: 'T-7', ask: 'Bump the session config [escalate]' }], {
    dir: dir(),
    person: person({ 'ask-security': ['apply'] }),
  });
  const t = tasks(result)['T-7'];
  assert.deepEqual(t.route, [
    'start', 'build', 'verify', 'after-implement', 'security', 'gate-security:apply',
    'build', 'verify', 'after-implement', 'review', 'finish',
  ]);
  assert.deepEqual(t.proposed, ['rotate the session token on login']);
});

test('a QA sweep checks every page and files one issue per bug, the same bug with the same fingerprint', async () => {
  const pages = ['/', '/broken', '/pricing', '/broken-cart'];
  const one = await runQa([{ id: 'Q-1', url: 'http://127.0.0.1:1', pages }], { dir: dir() });
  const two = await runQa([{ id: 'Q-2', url: 'http://127.0.0.1:1', pages }], { dir: dir() });
  assert.equal(one.code, 0);
  const filed = (r) => r.result.traces.flatMap((t) => t.answers.map((a) => a.payload)).sort((a, b) => a.page.localeCompare(b.page));
  assert.deepEqual(filed(one).map((f) => f.page), ['/broken', '/broken-cart']);
  assert.ok(filed(one).every((f) => f.filed === false && /^[0-9a-f]{12}$/.test(f.fingerprint)));
  // A later sweep that finds the same bugs names them the same way, which is what keeps an open issue from being filed twice.
  assert.deepEqual(filed(two).map((f) => f.fingerprint), filed(one).map((f) => f.fingerprint));
  assert.equal(one.result.totals.errors, 0);
});
