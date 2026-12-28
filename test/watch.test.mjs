// The timer and the decision list, on the real engine with the stand-in
// stages. A made-up `gh` on the PATH answers from a file the test writes.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { after, test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { decisions, decisionsPage, printDecisions } from '../lib/decisions.mjs';
import { runFactory, runQa, tasks } from '../lib/engine.mjs';
import { alive, listRuns, readJson, writeJson } from '../lib/runs.mjs';
import { watch } from '../lib/watch.mjs';

const LABELLED = '2026-01-02T00:00:00Z';
const PATH = process.env.PATH;
const all = [];
after(async () => {
  process.env.PATH = PATH;
  // Runs left waiting for a person are stopped, each once it has said which process it is.
  const working = () => all.flatMap(listRuns).filter((r) => r.status === 'working');
  await until('no run left', () => {
    for (const r of working()) if (r.engine) process.kill(r.pid, 'SIGTERM');
    return !working().length;
  });
});

const issue = (number, title, { edited = null, renamed, by = 'you' } = {}) => ({
  number, title, body: 'Made-up text.', lastEditedAt: edited,
  timelineItems: { nodes: [{ __typename: 'LabeledEvent', createdAt: LABELLED, actor: { login: by }, label: { name: 'factory' } }, ...(renamed ? [{ __typename: 'RenamedTitleEvent', createdAt: renamed }] : [])] },
});

/** A repository called `shop`, a runs folder, and what GitHub says about it. */
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'factory-watch-'));
  const repo = join(home, 'shop');
  const runs = join(home, 'runs');
  mkdirSync(join(repo, '.git'), { recursive: true });
  all.push(runs);
  const says = join(home, 'github.json');
  writeFileSync(join(home, 'gh'), `#!${process.execPath}
const { existsSync, readFileSync } = require('node:fs');
if (process.argv[2] === 'repo') console.log(JSON.stringify({ nameWithOwner: 'example/shop' }));
else if (!existsSync(${JSON.stringify(says)})) { console.error('no network'); process.exit(1); }
else {
  const all = JSON.parse(readFileSync(${JSON.stringify(says)}, 'utf8'))[process.argv.join(' ').includes('pullRequests(') ? 'prs' : 'issues'];
  // One item a page, so every test also turns pages.
  const at = Number((process.argv.find((a) => a.startsWith('after=')) ?? 'after=0').slice(6));
  console.log(JSON.stringify({ data: { viewer: { login: 'you' }, repository: { found: { pageInfo: { hasNextPage: at + 1 < all.length, endCursor: String(at + 1) }, nodes: all.slice(at, at + 1) } } } }));
}
`);
  chmodSync(join(home, 'gh'), 0o755);
  process.env.PATH = `${home}${delimiter}${PATH}`;
  const lines = [];
  return {
    runs, lines, repo,
    github: (issues, prs = []) => writeFileSync(says, JSON.stringify({ issues, prs })),
    look: (opts) => watch({ repos: [repo], once: true, runs, say: (l) => lines.push(l), ...opts }),
  };
}

async function until(what, ok, ms = 15000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) {
    const v = await ok();
    if (v) return v;
  }
  assert.fail(`${what}: not within ${ms} ms`);
}
const by = (runs, id) => listRuns(runs).find((r) => r.id === id);

test('a labelled issue and pull request are each started once, and their endings are listed', async () => {
  const s = setup();
  s.github([issue(1, 'Fix the typo in the footer copy')], [issue(7, 'Mock up a page?')]);
  await s.look();
  await until('both done', () => ['shop-i1', 'shop-p7'].every((id) => by(s.runs, id)?.status === 'done'));
  await s.look();
  assert.equal(listRuns(s.runs).length, 2);
  assert.match(by(s.runs, 'shop-i1').outcome, /feat\/factory-shop-i1/);
  // To review, whatever its title says.
  assert.equal(by(s.runs, 'shop-p7').outcome, 'review written');
  assert.deepEqual(tasks(readJson(join(by(s.runs, 'shop-p7').dir, 'result.json')))['shop-p7'].route, ['start', 'review', 'finish']);
  assert.equal(statSync(join(by(s.runs, 'shop-i1').dir, 'run.json')).mode & 0o077, 0);
});

test('an issue edited or renamed after it was labelled, or labelled by someone else, is not started', async () => {
  const s = setup();
  s.github([issue(1, 'Fix a typo', { edited: '2026-01-03T00:00:00Z' }), issue(2, 'Fix a typo', { renamed: '2026-01-03T00:00:00Z' }), issue(3, 'Fix a typo', { edited: '2026-01-01T00:00:00Z' }), issue(4, 'Fix a typo', { by: 'a-bot' })], [issue(5, 'A page', { by: 'its-author' })]);
  await s.look();
  assert.deepEqual(listRuns(s.runs).map((r) => r.id), ['shop-i3']);
  assert.equal(s.lines.filter((l) => l.includes('edited after it was labelled')).length, 2);
  assert.equal(s.lines.filter((l) => l.includes('was not labelled by you')).length, 2);
});

test('the limits hold; a run that waits for a person outlives the timer and takes no place', async () => {
  const s = setup();
  s.github([issue(1, 'Make onboarding better'), issue(2, 'Make search better'), issue(3, 'Make billing better')]);
  await s.look({ atOnce: 1, perDay: 2 });
  assert.equal(listRuns(s.runs).length, 1);
  assert.ok(s.lines.some((l) => l.startsWith('2 waiting for a place')));
  // The timer is gone (`once`); the question is not.
  await until('the first question', async () => (await decisions(s.runs)).decisions.length === 1);
  await s.look({ atOnce: 1, perDay: 2 });
  assert.equal(listRuns(s.runs).length, 2);
  await until('the second question', async () => (await decisions(s.runs)).decisions.length === 2);
  await s.look({ atOnce: 1, perDay: 2 });
  assert.equal(listRuns(s.runs).length, 2, 'no more than perDay');
});

test('GitHub out of reach is said, and nothing is lost', async () => {
  const s = setup();
  await s.look();
  assert.ok(s.lines.some((l) => l.includes('example/shop: gh: no network')));
  s.github([issue(1, 'Fix a typo')]);
  await s.look();
  assert.equal(listRuns(s.runs).length, 1);
});

test('two timers are refused; a lock left by a dead one is not in the way', async () => {
  const s = setup();
  s.github([]);
  mkdirSync(join(s.runs, 'watch'), { recursive: true });
  const other = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  writeFileSync(join(s.runs, 'watch', 'lock'), String(other.pid));
  await assert.rejects(s.look(), /already running/);
  other.kill();
  await until('the other is gone', () => !alive(other.pid));
  await s.look();
  assert.ok(!existsSync(join(s.runs, 'watch', 'lock')));
});

test('one repository in two folders is refused, and so is a damaged record of what was taken', async () => {
  const s = setup();
  s.github([issue(1, 'Fix a typo')]);
  mkdirSync(join(s.repo, '..', 'shop2', '.git'), { recursive: true });
  await assert.rejects(s.look({ repos: [s.repo, join(s.repo, '..', 'shop2')] }), /there twice/);
  await s.look();
  writeFileSync(join(s.runs, 'watch', 'stand-in', 'taken.json'), '{');
  await assert.rejects(s.look(), /can't be read/);
  assert.equal(listRuns(s.runs).length, 1);
});

test('a kill of the listed process stops its engine too; an engine that lost its process still counts', async () => {
  const s = setup();
  s.github([issue(1, 'Make onboarding better'), issue(2, 'Make search better')]);
  await s.look();
  await until('two questions', async () => (await decisions(s.runs)).decisions.length === 2);
  const [one, two] = ['shop-i1', 'shop-i2'].map((id) => by(s.runs, id));
  process.kill(one.pid);
  await until('stopped', () => by(s.runs, 'shop-i1').status === 'failed');
  assert.ok(!alive(one.engine));
  process.kill(two.pid, 'SIGKILL');
  await until('the process is gone', () => !alive(two.pid));
  // Its question is still on the list, and can still be answered.
  const left = (await decisions(s.runs)).decisions;
  assert.deepEqual(left.map((d) => d.id), ['shop-i2']);
  assert.equal(by(s.runs, 'shop-i2').pid, two.engine);
});

test('a sweep that finds nothing is done, not failed', async () => {
  const s = setup();
  await runQa([{ id: 'Q-1', url: 'http://127.0.0.1:1', pages: ['/'] }], { dir: join(s.runs, 'sweep') });
  assert.equal(by(s.runs, 'Q-1').status, 'done');
});

/** One request to the page, with headers a browser would not let a page set. */
function ask(url, route, { method = 'GET', body, headers = {} } = {}) {
  const u = new URL(url);
  return new Promise((done, fail) => {
    const req = http.request({ host: '127.0.0.1', port: u.port, path: route, method, headers: { host: u.host, 'x-token': u.searchParams.get('token'), ...headers } }, (res) => {
      let raw = '';
      res.on('data', (c) => (raw += c)).on('end', () => done({ status: res.statusCode, raw, json: () => JSON.parse(raw) }));
    });
    req.on('error', fail).end(body && JSON.stringify(body));
  });
}

test('the page lists every run\'s questions and passes the answers on', async (t) => {
  const s = setup();
  const page = await decisionsPage({ port: 0, runs: s.runs });
  t.after(page.close);
  const state = async () => (await ask(page.url, '/state')).json();
  // One from the timer, one started by hand.
  s.github([issue(1, 'Make onboarding better')]);
  await s.look();
  const byHand = runFactory([{ id: 'T-1', ask: 'Mock up a settings page' }], { dir: join(s.runs, 'by-hand') });
  const two = await until('two questions', async () => ((await state()).decisions.length === 2 ? (await state()).decisions : null));
  const mock = two.find((d) => d.id === 'T-1');
  const scope = two.find((d) => d.id === 'shop-i1');
  assert.deepEqual(scope.options.map((o) => o.id), ['spec', 'design', 'implement', 'stop']);
  assert.equal(scope.proposal, 'spec');

  const post = (route, body) => ask(page.url, route, { method: 'POST', body });
  assert.equal((await post('/answer', { run: mock.run, item: mock.item, kind: 'choose', option: 'stop' })).status, 200);
  assert.equal((await byHand).result.traces[0].answers[0].payload.outcome, 'stopped');
  assert.equal((await post('/answer', { run: mock.run, item: mock.item, kind: 'choose', option: 'stop' })).status, 409);

  // Words of your own send it back with the words in the log.
  await post('/answer', { run: scope.run, item: scope.item, kind: 'edit', text: 'Only the first screen' });
  const spec = await until('the spec', async () => (await state()).decisions[0]);
  assert.match(spec.question, /Spec for shop-i1/);
  await post('/answer', { run: spec.run, item: spec.item, kind: 'choose', option: 'approve' });
  await until('done', async () => (await state()).done.some((d) => d.id === 'shop-i1'));
  const task = readJson(join(s.runs, spec.run, 'result.json')).traces[0].answers[0].payload;
  assert.ok(task.log.some((l) => l.includes('Only the first screen')));

  assert.equal((await post('/clear', { run: spec.run })).status, 200);
  assert.ok(!(await state()).done.some((d) => d.id === 'shop-i1'));
  assert.equal((await post('/clear', { run: '../shop' })).status, 404);
});

test('the page answers only its own address, with its key', async (t) => {
  const s = setup();
  const page = await decisionsPage({ port: 0, runs: s.runs });
  t.after(page.close);
  assert.equal((await ask(page.url, '/state', { headers: { 'x-token': 'guess' } })).status, 403);
  assert.equal((await ask(page.url, '/state', { headers: { host: 'example.com' } })).status, 403);
  assert.equal((await ask(page.url, '/', { headers: { host: 'example.com' } })).status, 403);
  const { raw } = await ask(page.url, '/');
  assert.ok(!raw.includes(new URL(page.url).searchParams.get('token')) && !raw.includes('{{nonce}}'));
});

test('a run that died is shown, and started again under a new name when asked', async (t) => {
  const s = setup();
  s.github([issue(1, 'Make onboarding better')]);
  await s.look();
  await until('the question', async () => (await decisions(s.runs)).decisions.length);
  const run = by(s.runs, 'shop-i1');
  process.kill(-run.pid, 'SIGKILL');
  await until('interrupted', () => by(s.runs, 'shop-i1').status === 'interrupted');
  const { look } = await decisions(s.runs);
  assert.deepEqual([look[0].id, look[0].again], ['shop-i1', true]);
  await s.look();
  assert.equal(readdirSync(s.runs).filter((d) => d.includes('shop-i1')).length, 1, 'not started again by itself');
  const page = await decisionsPage({ port: 0, runs: s.runs });
  t.after(page.close);
  assert.equal((await ask(page.url, '/again', { method: 'POST', body: { run: run.name } })).status, 200);
  await s.look();
  assert.deepEqual(listRuns(s.runs).map((r) => r.id), ['shop-i1-2']);
});

test('the list in the terminal shows no control characters from a text', async () => {
  const s = setup();
  mkdirSync(join(s.runs, 'one'), { recursive: true });
  writeJson(join(s.runs, 'one', 'run.json'), { id: 'T-1', title: 'a\u001b[2Jb', pid: process.pid, started: 1, ended: 2, ok: false, outcome: 'failed' });
  const lines = [];
  await printDecisions(s.runs, (l) => lines.push(l));
  assert.match(lines.at(-1), /! a \[2Jb: failed/);
  assert.ok(readFileSync(join(s.runs, 'one', 'run.json')).length);
});
