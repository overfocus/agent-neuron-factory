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

const WORK = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'work');
const MAX_BUILDS = 3;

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

/** Where each gate sends a choice; a choice it does not know (an edited reply) is a revise, with the text kept in the log. */
const GATES = {
  'gate-triage': { design: 'design', spec: 'spec', implement: 'implement', stop: 'finish' },
  'gate-design': { approve: 'spec', revise: 'design', stop: 'finish' },
  'gate-spec': { approve: 'implement', revise: 'spec', stop: 'finish' },
  'gate-security': { apply: 'implement', accept: 'review', stop: 'finish' },
};
const REVISE = { 'gate-triage': 'spec', 'gate-design': 'design', 'gate-spec': 'spec', 'gate-security': 'implement' };

function git(cwd, ...args) {
  const r = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** The task's own worktree and branch, made on its first build (real stages only). */
function worktree(task) {
  const branch = `feat/factory-${task.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  if (!live()) return { branch };
  if (task.worktree && existsSync(task.worktree)) return { branch, worktree: task.worktree };
  mkdirSync(WORK, { recursive: true });
  const dir = join(WORK, branch.replace(/\//g, '-'));
  git(task.repo, 'worktree', 'add', '-b', branch, dir);
  return { branch, worktree: dir };
}

const STAGES = {
  async start(input) {
    const task = on({ route: [], log: [], sessions: {}, ...input }, 'start');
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
    const t = on(task, 'triage', { ...spent(task, 'triage', j), log: [...task.log, `triage: ${j.summary}`] });
    return checkpoint(t, 'triage', `What should happen to ${task.id}?`, [j.summary, ...j.questions, `Recommended: ${j.recommend}`], [
      ['spec', 'Write a spec first'],
      ['design', 'Mock it up'],
      ['implement', 'Build it'],
      ['stop', 'Stop'],
    ], j.recommend);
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

  async build(task) {
    const t = { ...task, ...worktree(task) };
    const j = await judge('build', t);
    return { payload: on(t, 'build', { ...spent(t, 'build', j), builds: (t.builds ?? 0) + 1, built: { summary: j.summary, files: j.files, tests: j.tests } }) };
  },

  async verify(task) {
    const j = await judge('verify', task);
    return { payload: on(task, 'verify', { ...spent(task, 'verify', j), verified: { passed: j.passed, checks: j.checks } }) };
  },

  async 'after-implement'(task) {
    const t = on(task, 'after-implement');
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
    const t = on(task, 'review', { ...spent(task, 'review', j), reviews, findings: j.findings });
    if (task.pr) return { payload: t, to: ['finish'] };
    if (j.verdict === 'fix' && (task.builds ?? 0) < MAX_BUILDS) {
      return { payload: { ...t, log: [...t.log, `review: ${j.findings.length} finding(s), sent back`] }, to: ['implement'] };
    }
    return { payload: t, to: ['finish'] };
  },

  async finish(task) {
    const t = on(task, 'finish');
    if (task.pr) return { payload: { ...t, outcome: 'review written' } };
    if (task.stopped) return { payload: { ...t, outcome: 'stopped' } };
    if (!live()) return { payload: { ...t, outcome: `pull request opened from ${task.branch}` } };
    // The branch is ready. Pushing it and opening a draft pull request is opt-in;
    // merging is never the factory's.
    if (process.env.FACTORY_OPEN_PR !== '1') return { payload: { ...t, outcome: `branch ready, not pushed: ${task.branch}` } };
    git(task.worktree, 'push', '-u', 'origin', task.branch);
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
  const known = GATES[name][choice];
  const out = on(task, `${name}:${known ? choice : 'revise'}`, known ? {} : { log: [...task.log, `${name}: a person wrote: ${choice}`] });
  return { payload: known === 'finish' ? { ...out, stopped: true } : out, to: [known ?? REVISE[name]] };
}

export async function decide(stage, payload, inputs) {
  if (stage in GATES) return gate(stage, inputs ?? [payload]);
  const fn = STAGES[stage];
  if (!fn) throw new Error(`no stage named ${stage}`);
  return fn(payload);
}
