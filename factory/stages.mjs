// What each stage does with a task: ask for the stage's judgement (judge.mjs:
// a stand-in, or Claude Code with FACTORY_AGENT=claude) and turn it into a
// route. Every route is here, so the routes are the same whichever judged.
//
// The task rides in the payload from stage to stage:
//   { id, ask, repo?, route: [stage, ...], log: [line, ...], sessions: {stage: id}, totals: {id: what claude says the session cost}, costUsd, ...what stages add }
// `route` is the path so far, so the result says how the task went.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { judge, live } from './judge.mjs';
import { broken, changedSince, edited, git, head, install, lock, problemWith, rewrote, run, uncommitted, untracked } from './lock.mjs';

const WORK = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'work');
const MAX_BUILDS = 3;
const MAX_TESTS = 2;
const MAX_WAYS = 4;

/** The task as it leaves a stage: its route extended, the desk fields dropped. */
function on(task, stage, add = {}) {
  const { title, notes, options, proposal, ...rest } = task;
  return { ...rest, ...add, route: [...(task.route ?? []), stage] };
}

/** A judgement's session and cost, and why a try was lost if one was, kept on the task. */
function spent(task, stage, j) {
  if (!j._session) return {};
  return {
    sessions: { ...task.sessions, [stage]: j._session },
    totals: { ...task.totals, [j._session]: j._total },
    costUsd: Math.round(((task.costUsd ?? 0) + j._cost) * 1e4) / 1e4,
    ...(j._retried && { retried: { ...task.retried, [stage]: j._retried } }),
  };
}

/** A checkpoint: the task goes to the person and, held, to the gate that joins their choice. */
function checkpoint(task, name, title, notes, options, recommended) {
  return {
    payload: { ...task, title, notes, options: options.map(([id, label]) => ({ id, label, text: id })), proposal: recommended },
    to: [`ask-${name}`, `gate-${name}`],
  };
}

/** The ways a judgement names, fit for buttons: each with a short label of its own, four at most. */
function waysIn(list) {
  const seen = new Set();
  return list
    .map((w) => ({ label: w.label.trim().replace(/\s+/g, ' ').slice(0, 60), what: w.what.trim() }))
    .filter((w) => w.label && !seen.has(w.label.toLowerCase()) && seen.add(w.label.toLowerCase()))
    .slice(0, MAX_WAYS);
}

/** Where each gate sends a choice; a choice it does not know (an edited reply) is a revise, with the text kept in the log. */
const GATES = {
  'gate-triage': { design: 'design', spec: 'spec', implement: 'implement', stop: 'finish' },
  'gate-design': { approve: 'spec', revise: 'design', stop: 'finish' },
  'gate-spec': { approve: 'implement', revise: 'spec', stop: 'finish' },
  'gate-security': { apply: 'implement', accept: 'review', stop: 'finish' },
};
const REVISE = { 'gate-triage': 'spec', 'gate-design': 'design', 'gate-spec': 'spec', 'gate-security': 'implement' };

/**
 * The task's own worktree and branch, made by the first stage that writes (real
 * stages only), with its dependencies installed. `unready` is why they are not:
 * nothing can be checked there, so the task stops before a model is paid for.
 */
async function worktree(task) {
  const branch = `feat/factory-${task.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  if (!live()) return { branch };
  if (task.worktree && existsSync(task.worktree)) return { branch, worktree: task.worktree };
  mkdirSync(WORK, { recursive: true });
  const dir = join(WORK, branch.replace(/\//g, '-'));
  git(task.repo, 'worktree', 'add', '-b', branch, dir);
  const unready = await install(dir);
  return { branch, worktree: dir, ...(unready && { unready }) };
}

/** An agent wrote the file that says what agents may run. Not sent back: the next one would run on what it says. */
const REWROTE = 'an agent changed factory.json, which only a person may';

/** A task that ends without a pull request, and why. */
const stop = (t, why) => ({ ...t, stopped: true, why, log: [...t.log, `stopped: ${why}`] });

const STAGES = {
  async start(input) {
    const task = on({ route: [], log: [], sessions: {}, ...input }, 'start');
    // The timer names the pull request itself: no model reads its author's words to choose the stage.
    if (task.pr) return { payload: { ...task, risk: 'normal', log: [...task.log, `start: a review of pull request ${task.pr}`] }, to: ['review'] };
    const j = await judge('start', task);
    const t = { ...task, ...spent(task, 'start', j), risk: j.risk, log: [...task.log, `start: ${j.why}`] };
    if (j.next === 'review') return { payload: { ...t, pr: j.pr || true }, to: ['review'] };
    return { payload: t, to: [j.next] };
  },

  async research(task) {
    const j = await judge('research', task);
    return { payload: on(task, 'research', { ...spent(task, 'research', j), report: j.report }) };
  },

  async triage(task) {
    const j = await judge('triage', task);
    // Several ways to build it: a button each, so that a press says which. A plain "Build it" would leave it to the builder.
    const found = waysIn(j.ways);
    const ways = found.length > 1 ? found : [];
    const t = on(task, 'triage', { ...spent(task, 'triage', j), ...(ways.length && { ways }), log: [...task.log, `triage: ${j.summary}`] });
    const said = ways.length && j.recommend === 'implement' ? ways[0].label : j.recommend;
    return checkpoint(t, 'triage', `What should happen to ${task.id}?`, [j.summary, ...j.questions, ...ways.map((w) => `${w.label}: ${w.what}`), `Recommended: ${said}`], [
      ...ways.map((w, i) => [`way-${i + 1}`, `Build it: ${w.label}`]),
      ['spec', 'Write a spec first'],
      ['design', 'Mock it up'],
      ...(ways.length ? [] : [['implement', 'Build it']]),
      ['stop', 'Stop'],
    ], ways.length && j.recommend === 'implement' ? 'way-1' : j.recommend);
  },

  async design(task) {
    const j = await judge('design', task);
    const t = on(task, 'design', { ...spent(task, 'design', j), mock: j.mock });
    return checkpoint(t, 'design', `Mock-up for ${task.id}`, [j.summary, j.mock], [['approve', 'Approve'], ['revise', 'Send it back'], ['stop', 'Stop']], 'approve');
  },

  async spec(task) {
    const j = await judge('spec', task);
    const t = on(task, 'spec', { ...spent(task, 'spec', j), spec: { text: j.spec, checks: j.checks } });
    return checkpoint(t, 'spec', `Spec for ${task.id}`, [j.summary, j.spec, ...j.checks.map((c) => `check: ${c}`)], [['approve', 'Approve'], ['revise', 'Send it back'], ['stop', 'Stop']], 'approve');
  },

  /** The tests, written before the code by a session of their own, seen to fail and locked (lock.mjs). */
  async tests(task) {
    // A rebuild is held to the tests of the first build.
    if (task.tests || task.builds) return { payload: task };
    if (task.risk === 'low') return { payload: { ...task, tests: { none: 'low risk' }, log: [...task.log, 'tests: none written, the change is low risk'] } };
    let t = { ...task, ...(await worktree(task)) };
    if (t.unready) return { payload: stop(on(t, 'tests'), `the dependencies could not be installed: ${t.unready}`) };
    if (!live()) {
      const j = await judge('tests', t);
      return { payload: on(t, 'tests', { tests: { files: j.files, command: j.command } }) };
    }
    const before = git(t.worktree, 'rev-parse', 'HEAD');
    let problem = '';
    for (let n = 1; n <= MAX_TESTS; n++) {
      const j = await judge('tests', problem ? { ...t, testsProblem: problem } : t);
      t = { ...t, ...spent(t, 'tests', j) };
      if (rewrote(t.worktree, before)) return { payload: stop(on(t, 'tests'), REWROTE) };
      if (!j.files.length && !git(t.worktree, 'status', '--porcelain') && !changedSince(t.worktree, before).length) {
        return { payload: on(t, 'tests', { tests: { none: j.summary }, log: [...t.log, `tests: none written: ${j.summary}`] }) };
      }
      problem = await problemWith(t.worktree, before, j);
      if (!problem) return { payload: on(t, 'tests', { tests: lock(t.worktree, before, j), leftovers: untracked(t.worktree), log: [...t.log, `tests: ${j.summary}`] }) };
    }
    return { payload: stop(on(t, 'tests'), `the tests could not be locked: ${problem}`) };
  },

  async build(task) {
    if (task.stopped) return { payload: task };
    const { verified, ...rest } = { ...task, ...(await worktree(task)) };
    if (rest.unready) return { payload: stop(on(rest, 'build'), `the dependencies could not be installed: ${rest.unready}`) };
    const before = live() && head(rest.worktree);
    const j = await judge('build', { ...rest, ...(verified?.passed === false && { verified }) });
    const built = on(rest, 'build', { ...spent(rest, 'build', j), builds: (rest.builds ?? 0) + 1, built: { summary: j.summary, files: j.files, tests: j.tests } });
    if (!live()) return { payload: built };
    // From here on the task is about this commit: it is what the tests run on, verify and review read, and finish ships.
    const t = { ...built, commit: head(built.worktree) };
    const failed = (why) => ({ payload: { ...t, verified: { passed: false, checks: [why] } } });
    if (rewrote(t.worktree, before)) return { payload: stop(t, REWROTE) };
    const touched = t.tests?.at ? broken(t.worktree, t.tests) : [];
    if (touched.length) return { payload: stop(t, `the builder changed locked tests: ${touched.join(', ')}`) };
    const loose = uncommitted(t.worktree, t.leftovers);
    if (loose.length) return failed(`not committed: ${loose.join(', ')}. Commit it, delete it or have git ignore it`);
    if (t.builds === 1 && t.commit === before) return failed('nothing was committed');
    if (!t.tests?.at) return { payload: t };
    const r = await run(t.worktree, t.tests.command);
    // What a test run leaves behind is not the next builder's doing.
    t.leftovers = untracked(t.worktree);
    return r.ok ? { payload: t } : failed(`the locked tests fail: ${r.why}`);
  },

  async verify(task) {
    // Stopped, or the locked tests already said no: no need to pay for a judgement.
    if (task.stopped || task.verified) return { payload: task };
    const j = await judge('verify', task);
    const t = on(task, 'verify', spent(task, 'verify', j));
    if (!live()) return { payload: { ...t, verified: { passed: j.passed, checks: j.checks } } };
    // Its tools can write. If it did, its verdict is about something else than the commit.
    const moved = head(t.worktree) === t.commit ? edited(t.worktree) : ['the commit'];
    const verified = moved.length
      ? { passed: false, checks: [...j.checks, `verify changed ${moved.join(', ')}, so it did not check the commit`] }
      : { passed: j.passed && !j.setup, checks: j.checks, commit: t.commit };
    // Building the same change again would not mend the checkout.
    if (!moved.length && j.setup) return { payload: { ...stop(t, `the change could not be checked, because of the setup and not the change: ${j.setup}`), verified } };
    return { payload: { ...t, verified, leftovers: untracked(t.worktree) } };
  },

  async 'after-implement'(task) {
    const t = on(task, 'after-implement');
    if (task.stopped) return { payload: t, to: ['finish'] };
    if (task.verified && !task.verified.passed) {
      if (t.builds < MAX_BUILDS) return { payload: { ...t, log: [...t.log, 'verify failed: built again'] }, to: ['implement'] };
      return { payload: { ...t, stopped: true, log: [...t.log, `verify failed ${t.builds} times: stopped`] }, to: ['finish'] };
    }
    // A rebuild after review, or after a security finding, is always reviewed; security runs once.
    if (t.reviews || t.security) return { payload: t, to: ['review'] };
    const j = await judge('after-implement', t);
    const u = { ...t, ...spent(t, 'after-implement', j) };
    if (j.security && !t.security) return { payload: u, to: ['security'] };
    if (!j.review) return { payload: { ...u, log: [...u.log, `review skipped: ${j.why}`] }, to: ['finish'] };
    return { payload: u, to: ['review'] };
  },

  async security(task) {
    const j = await judge('security', task);
    if (j.verdict === 'escalate') {
      const t = on(task, 'security', { ...spent(task, 'security', j), security: 'escalated', proposed: j.proposed });
      return checkpoint(t, 'security', `Security finding on ${task.id}`, [j.why, ...j.proposed.map((p) => `Proposed: ${p}`)], [
        ['apply', 'Apply the proposed changes'],
        ['accept', 'Accept as it is'],
        ['stop', 'Stop'],
      ], 'apply');
    }
    return { payload: on(task, 'security', { ...spent(task, 'security', j), security: 'passed' }), to: ['review'] };
  },

  async review(task) {
    const j = await judge('review', task);
    const reviews = (task.reviews ?? 0) + 1;
    const t = on(task, 'review', { ...spent(task, 'review', j), reviews, findings: j.findings, ...(task.commit && { reviewed: task.commit }) });
    if (task.pr) return { payload: t, to: ['finish'] };
    if (j.verdict === 'fix' && (task.builds ?? 0) < MAX_BUILDS) {
      return { payload: { ...t, log: [...t.log, `review: ${j.findings.length} finding(s), sent back`] }, to: ['implement'] };
    }
    // No build is left to answer it: the branch is handed over as one the review objects to, not as ready.
    if (j.verdict === 'fix') return { payload: { ...t, unresolved: true, log: [...t.log, `review: ${j.findings.length} finding(s) left after ${t.builds} builds: not built again`] }, to: ['finish'] };
    return { payload: t, to: ['finish'] };
  },

  async finish(task) {
    const t = on(task, 'finish');
    if (task.pr) return { payload: { ...t, outcome: 'review written' } };
    if (task.stopped) return { payload: { ...t, outcome: 'stopped' } };
    const objects = { payload: { ...t, outcome: `not ready: the review still objects to ${task.branch}, not pushed` } };
    if (!live()) return task.unresolved ? objects : { payload: { ...t, outcome: `pull request opened from ${task.branch}` } };
    // Only the commit that was checked is ready, and only that one is pushed.
    const now = git(task.worktree, 'rev-parse', `refs/heads/${task.branch}`);
    if (now !== task.commit) return { payload: { ...stop(t, `${task.branch} moved after it was checked: ${task.commit?.slice(0, 7)} -> ${now.slice(0, 7)}`), outcome: 'stopped' } };
    if (task.unresolved) return objects;
    // The branch is ready. Pushing it and opening a draft pull request is opt-in;
    // merging is never the factory's.
    if (process.env.FACTORY_OPEN_PR !== '1') return { payload: { ...t, outcome: `branch ready, not pushed: ${task.branch}` } };
    git(task.worktree, 'push', 'origin', `${task.commit}:refs/heads/${task.branch}`);
    const r = spawnSync('gh', ['pr', 'create', '--draft', '--fill', '--head', task.branch], { cwd: task.worktree, encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`gh pr create: ${r.stderr.trim()}`);
    return { payload: { ...t, outcome: `draft pull request: ${r.stdout.trim()}` } };
  },
};

function gate(name, inputs) {
  const task = inputs.find((v) => v && typeof v === 'object');
  const said = inputs.find((v) => typeof v === 'string');
  if (!task || said === undefined) throw new Error(`${name} needs the task and a person's choice, got ${JSON.stringify(inputs).slice(0, 200)}`);
  const choice = said.trim();
  const way = name === 'gate-triage' && task.ways?.[Number(/^way-(\d+)$/.exec(choice)?.[1]) - 1];
  if (way) {
    const { ways, ...rest } = task;
    return { payload: on(rest, `${name}:${choice}`, { way, log: [...task.log, `${name}: a person chose: ${way.label}`] }), to: ['implement'] };
  }
  const known = GATES[name][choice];
  const out = on(task, `${name}:${known ? choice : 'revise'}`, known ? {} : { log: [...task.log, `${name}: a person wrote: ${choice}`] });
  return { payload: known === 'finish' ? { ...out, stopped: true } : out, to: [known ?? REVISE[name]] };
}

export { waysIn };

export async function decide(stage, payload, inputs) {
  if (stage in GATES) return gate(stage, inputs ?? [payload]);
  const fn = STAGES[stage];
  if (!fn) throw new Error(`no stage named ${stage}`);
  return fn(payload);
}
