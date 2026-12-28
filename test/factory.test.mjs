// Every route of the factory, run on the real engine with the stand-in
// stages, and a person on the desk played by the test. What is asserted is
// the route each task took (the `route` its payload carries) and its outcome.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { waysIn } from '../factory/stages.mjs';
import { decisions } from '../lib/decisions.mjs';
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
    'tests', 'build', 'verify', 'after-implement', 'review', 'finish',
  ]);
  assert.equal(t.outcome, 'pull request opened from feat/factory-t-5');
});

test('several ways to build it get a button each, and the one pressed is the one built', async () => {
  const seen = [];
  const choose = (option) => (item) => (seen.push(item), option);
  const ask = (id) => [{ id, ask: 'The results leave too early [choice]' }];
  const { result } = await runFactory(ask('T-10'), { dir: dir(), person: choose('way-2') });
  assert.deepEqual(seen[0].payload.options.map((o) => [o.id, o.label]), [
    ['way-1', 'Build it: Send it later'], ['way-2', 'Build it: Draw it faster'], ['spec', 'Write a spec first'], ['design', 'Mock it up'], ['stop', 'Stop'],
  ]);
  assert.equal(seen[0].payload.proposal, 'way-1');
  const t = tasks(result)['T-10'];
  assert.deepEqual(t.route.slice(0, 5), ['start', 'triage', 'gate-triage:way-2', 'tests', 'build']);
  assert.deepEqual(t.way, { label: 'Draw it faster', what: 'the look changes' });
  assert.equal(t.ways, undefined);
  assert.ok(t.log.includes('gate-triage: a person chose: Draw it faster'));
  // The other buttons still go where they say.
  const stopped = await runFactory(ask('T-11'), { dir: dir(), person: choose('stop') });
  assert.deepEqual(tasks(stopped.result)['T-11'].route, ['start', 'triage', 'gate-triage:stop', 'finish']);
});

test('the ways a model names are made fit for buttons', () => {
  const way = (label) => ({ label, what: 'x' });
  assert.deepEqual(waysIn([way(' Later '), way(''), way('later'), way('a\nb'), way('c'), way('d'), way('e')]).map((w) => w.label), ['Later', 'a b', 'c', 'd']);
  assert.equal(waysIn([way('z'.repeat(500))])[0].label.length, 60);
});

test('a review that still objects after the last build ends as not ready, and the decision list says so', async () => {
  const runs = dir();
  const { code, result } = await runFactory([{ id: 'T-13', ask: 'Bump the login config timeout [flaws]' }], { dir: join(runs, 'one'), runs });
  assert.equal(code, 0);
  const t = tasks(result)['T-13'];
  assert.equal(t.builds, 3);
  assert.equal(t.unresolved, true);
  assert.equal(t.outcome, 'not ready: the review still objects to feat/factory-t-13, not pushed');
  assert.match(t.log.at(-1), /1 finding\(s\) left after 3 builds/);
  const l = await decisions(runs);
  assert.deepEqual(l.done, []);
  assert.deepEqual(l.look.map((r) => [r.id, r.outcome, r.detail]), [['T-13', t.outcome, ['one finding']]]);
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

test('a run announced for the viewer writes its stream as it goes and names it in current.json', async () => {
  const runs = dir();
  const at = dir();
  const seen = [];
  const { code } = await runFactory([{ id: 'T-9', ask: 'Where is the session cookie set?' }], {
    dir: at,
    runs,
    announce: 'T-9: where is the session cookie set',
    onDesk: () => seen.push(JSON.parse(readFileSync(join(runs, 'current.json'), 'utf8'))),
  });
  assert.equal(code, 0);
  const m = JSON.parse(readFileSync(join(runs, 'current.json'), 'utf8'));
  assert.equal(m.network, FACTORY);
  assert.equal(m.stream, join(at, 'stream.jsonl'));
  assert.equal(m.trace, join(at, 'trace.json'));
  assert.equal(m.ended, true);
  assert.equal(m.code, 0);
  // The desk is linked while the run goes: the owner's address, once the engine prints it.
  assert.equal(seen[0]?.ended, false);
  assert.match(m.people[0].url, /^http:\/\/127\.0\.0\.1:\d+/);
  // The stream is the trace as JSON lines (SPEC 9.1): the research answer is in it.
  const events = readFileSync(m.stream, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(events.some((e) => e.type === 'answer' && e.from === 'research'));
  assert.equal(events.at(-1).type, 'finished');
});
