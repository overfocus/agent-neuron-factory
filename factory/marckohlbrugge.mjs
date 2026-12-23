#!/usr/bin/env node
// One stage of marckohlbrugge.network.json as a level 1 neuron (agent-neuron
// SPEC 3.2): `node marckohlbrugge.mjs <stage>`. Unrelated to the factory's
// stage.mjs: this network is the layout of a different public post (a software
// factory whose work comes from an issue tracker and runs as Claude Code
// sessions picked up every minute).
//
// Five stages judge, and the rest is plumbing. A judgement comes from one of two
// places, with the same shape either way, so a route never depends on which ran:
//
//   stand-in (default)     rules over markers in the issue's text, free and the
//                          same every run; what the tests use
//   FACTORY_AGENT=claude   Claude Code (`claude -p`, claude.mjs) with the stage's
//                          prompt (prompts/marckohlbrugge/<stage>.md), its tools
//                          and its model (marckohlbrugge.models.json)
//
// The stand-ins' markers:
//
//   duplicate, [decline]   triage declines it            -> canceled
//   [stale]                untouched in the backlog      -> canceled
//   assign: false          accepted, nobody assigned it  -> stays in the backlog
//   [blocked]              the session needs an answer   -> an ask for you
//   [correction]           the session corrects a lesson -> lessons, as well
//   [changes]              the review pass wants changes -> an ask for you
//   billing, auth, email to users, data loss
//                          the ship policy needs your yes -> an ask for you
//   due: <hours>           when a deploy's follow-up check is due; 0 (the
//                          stand-in default) hands it straight back
//
// With real stages, effects stay off until switched on: FACTORY_OPEN_PR=1 lets
// pull-request push the branch and open a draft PR, and FACTORY_SHIP=1 lets
// production merge it (a merge to main is a production deploy).
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claude, live } from './claude.mjs';
import { head, uncommitted } from './lock.mjs';
import { serve } from './serve.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WORK = resolve(HERE, '..', 'work');
const LESSONS = process.env.FACTORY_LESSONS || resolve(HERE, '..', 'runs', 'lessons.md');

const text = (t) => `${t.title ?? ''} ${t.ask ?? ''}`.toLowerCase();
const has = (t, re) => re.test(text(t));

// -- Judgements ----------------------------------------------------------------

const str = { type: 'string' };
const bool = { type: 'boolean' };
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

const JUDGE = {
  triage: {
    schema: obj({ decision: { enum: ['accept', 'decline'] }, duplicateOf: str, labels: { type: 'array', items: str }, why: str }),
    stub: (t) => ({ decision: has(t, /duplicate|\[decline\]/) ? 'decline' : 'accept', duplicateOf: '', labels: [t.from ?? 'you'], why: 'stand-in rules' }),
    tools: 'issues',
    cwd: (t) => t.repo,
  },
  session: {
    schema: obj({ status: { enum: ['done', 'blocked'] }, changed: bool, handoff: str, question: str, correction: str }),
    stub: (t) => {
      if (has(t, /\[blocked\]/) && !t.answered) return { status: 'blocked', changed: false, handoff: '', question: `What should ${t.id} do?`, correction: '' };
      if (t.followUp) return { status: 'done', changed: false, handoff: 'the logs are clean', question: '', correction: '' };
      return { status: 'done', changed: true, handoff: `did the work for ${t.id}`, question: '', correction: has(t, /\[correction\]/) && !t.corrected ? `a correction from ${t.id}` : '' };
    },
    tools: 'write',
    cwd: (t) => t.worktree,
    // Work that resumes after your answer goes on in the session that asked.
    resume: (t) => t.sessions?.session,
  },
  review: {
    schema: obj({ verdict: { enum: ['green', 'changes'] }, findings: { type: 'array', items: str } }),
    stub: (t) => (has(t, /\[changes\]/) ? { verdict: 'changes', findings: ['the stand-in review wants changes'] } : { verdict: 'green', findings: [] }),
    tools: 'check',
    cwd: (t) => t.worktree,
  },
  'ship-policy': {
    schema: obj({ inScope: bool, sensitive: { type: 'array', items: { enum: ['billing', 'auth', 'email to users', 'data loss'] } }, why: str }),
    stub: (t) => ({ inScope: true, sensitive: ['billing', 'auth', 'email to users', 'data loss'].filter((w) => text(t).includes(w)), why: 'stand-in rules' }),
    tools: 'read',
    cwd: (t) => t.worktree,
  },
  'check-issue': {
    schema: obj({ check: str, dueInHours: { type: 'number' } }),
    stub: (t) => ({ check: `Look at the logs after ${t.id} shipped`, dueInHours: t.due ?? 0 }),
    tools: 'read',
    cwd: (t) => t.worktree ?? t.repo,
  },
};

function settings(name) {
  const m = JSON.parse(readFileSync(join(HERE, 'marckohlbrugge.models.json'), 'utf8'));
  return { ...m.default, ...(m.stages?.[name] ?? {}) };
}

function prompt(name, t) {
  const read = (f) => readFileSync(join(HERE, 'prompts', 'marckohlbrugge', f), 'utf8').trim();
  const { title, notes, options, proposal, check, ...shown } = t;
  return `${read('_factory.md')}\n\n${read(`${name}.md`)}\n\nThe issue, as it reaches you:\n\n${JSON.stringify(shown, null, 2)}\n`;
}

/** A stage's judgement, and with a real one the session it ran in and what it cost, kept on the issue. */
async function judge(name, t) {
  const j = JUDGE[name];
  if (!live()) return { j: j.stub(t), kept: {} };
  const cwd = j.cwd(t);
  if (!cwd) throw new Error(`${name}: the issue names no repo (a real run needs { repo })`);
  const id = j.resume?.(t);
  const out = await claude(name, { prompt: prompt(name, t), schema: j.schema, tools: j.tools, settings: settings(name), cwd, resume: id && { id, total: t.totals?.[id] ?? 0 } });
  const { _session, _cost, _total, _retried, ...j2 } = out;
  const costUsd = Math.round(((t.costUsd ?? 0) + _cost) * 1e4) / 1e4;
  return { j: j2, kept: { sessions: { ...t.sessions, [name]: _session }, totals: { ...t.totals, [_session]: _total }, costUsd, ...(_retried && { retried: { ...t.retried, [name]: _retried } }) } };
}

// -- Plumbing ------------------------------------------------------------------

function run(cmd, args, cwd) {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`${cmd} ${args.slice(0, 2).join(' ')}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

/** The issue's own worktree and branch (real stages only); reused when the work resumes. */
function worktree(t) {
  const branch = `feat/marc-${t.id.toLowerCase().replace(/[^a-z0-9-]/g, '-')}`;
  if (!live()) return { branch, worktree: `work/${branch.replace(/\//g, '-')}` };
  if (t.worktree && existsSync(t.worktree)) return { branch: t.branch ?? branch, worktree: t.worktree };
  mkdirSync(WORK, { recursive: true });
  const dir = join(WORK, branch.replace(/\//g, '-'));
  run('git', ['-C', t.repo, 'worktree', 'add', '-b', branch, dir]);
  return { branch, worktree: dir };
}

const on = (t, name) => {
  const { options, proposal, notes, ...rest } = t;
  return { ...rest, route: [...(t.route ?? []), name] };
};

/** Blocked on you, or needing your yes: the work goes to ask-for-you, which writes the ask. */
const blocked = (t, kind, why, question) => ({ payload: { ...t, kind, why, question: question || t.ask }, to: ['ask-for-you'] });
const CHOICES = {
  blocked: [['answer', 'Answer: comment on the ask'], ['close', 'Close it']],
  yes: [['yes', 'Yes, merge it'], ['close', 'Close it']],
};

const STAGES = {
  async triage(t) {
    const { j, kept } = await judge('triage', t);
    const why = j.duplicateOf ? `${j.why} (a duplicate of ${j.duplicateOf})` : j.why;
    if (j.decision === 'decline') return { payload: { ...t, ...kept, outcome: 'declined', why }, to: ['canceled'] };
    return { payload: { ...t, ...kept, labels: j.labels }, to: ['backlog'] };
  },
  backlog(t) {
    if (has(t, /\[stale\]/)) return { payload: { ...t, outcome: 'six months untouched' }, to: ['canceled'] };
    if (t.assign === false) return { payload: { ...t, outcome: 'in the backlog' }, to: [] };
    return { payload: t, to: ['handed-to-bridge'] };
  },
  'handed-to-bridge': (t) => ({ payload: { ...t, queued: true }, to: ['agent-pickup'] }),
  'agent-pickup': (t) => ({ payload: { ...t, ...worktree(t), pickups: (t.pickups ?? 0) + 1 }, to: ['claude-code-session'] }),
  async 'claude-code-session'(t) {
    // Your yes is to ship the work as it is: the session hands it on unchanged.
    if (t.yes) return { payload: t, to: ['pull-request'] };
    const { j, kept } = await judge('session', t);
    const done = { ...t, ...kept, handoff: j.handoff };
    if (j.status === 'blocked') return blocked(done, 'blocked', 'the session is blocked on you', j.question);
    // Nothing changed (a follow-up check that found the logs clean): no pull request.
    if (!j.changed) return { payload: { ...done, outcome: t.followUp ? 'checked: nothing to fix' : 'nothing to change' }, to: [] };
    if (live()) {
      // What the session committed is what is reviewed, pushed and merged, so nothing may be left beside it.
      const loose = uncommitted(t.worktree);
      if (loose.length) return blocked(done, 'blocked', 'the session left work uncommitted', `Not committed: ${loose.join(', ')}. What should the session do with it?`);
      done.commit = head(t.worktree);
    }
    const to = ['pull-request'];
    if (j.correction) to.push('lessons');
    return { payload: { ...done, corrected: t.corrected || Boolean(j.correction), correction: j.correction }, to };
  },
  lessons(t) {
    if (live()) {
      mkdirSync(dirname(LESSONS), { recursive: true });
      appendFileSync(LESSONS, `- ${new Date().toISOString().slice(0, 10)} ${t.id}: ${t.correction}\n`);
    }
    return { payload: { id: `${t.id}:lesson`, lesson: t.correction, outcome: live() ? `lesson written to ${LESSONS}` : 'lesson written' } };
  },
  async 'pull-request'(t) {
    let pr = t.pr ?? (live() ? null : 100 + t.id.length);
    if (live() && !pr && process.env.FACTORY_OPEN_PR === '1') {
      run('git', ['push', 'origin', `${t.commit}:refs/heads/${t.branch}`], t.worktree);
      pr = run('gh', ['pr', 'create', '--draft', '--fill', '--head', t.branch], t.worktree);
    }
    // Reviewed already, and you said yes: the findings stay as they were.
    if (t.yes && t.review) return { payload: { ...t, pr: pr ?? '' }, to: ['ship-policy'] };
    const { j, kept } = await judge('review', t);
    return { payload: { ...t, ...kept, pr: pr ?? '', review: j }, to: ['ship-policy'] };
  },
  async 'ship-policy'(t) {
    if (t.yes) return { payload: { ...t, merge: true }, to: ['production'] };
    const { j, kept } = await judge('ship-policy', t);
    const p = { ...t, ...kept, policy: j };
    if (t.review?.verdict === 'changes') return blocked(p, 'yes', 'the review pass wants changes', t.review.findings.join('; '));
    if (!j.inScope) return blocked(p, 'yes', 'the change goes past what was asked', j.why);
    if (j.sensitive.length) return blocked(p, 'yes', `the ship policy needs your yes (${j.sensitive.join(', ')})`, j.why);
    return { payload: { ...p, merge: true }, to: ['production'] };
  },
  production(t) {
    if (live()) {
      if (process.env.FACTORY_SHIP !== '1' || !t.pr) {
        const why = t.pr ? 'FACTORY_SHIP=1 merges it' : 'no pull request (FACTORY_OPEN_PR=1 opens one)';
        return { payload: { ...t, deployed: false, outcome: `ready to merge, not merged: ${why}` }, to: ['bridge'] };
      }
      run('gh', ['pr', 'ready', t.pr], t.worktree);
      // GitHub refuses if the pull request is at any other commit than the reviewed one.
      run('gh', ['pr', 'merge', t.pr, '--merge', '--match-head-commit', t.commit], t.worktree);
    }
    const to = ['bridge'];
    if (!t.followUp) to.push('check-issue');
    return { payload: { ...t, deployed: true }, to };
  },
  async 'check-issue'(t) {
    const { j, kept } = await judge('check-issue', t);
    const check = { id: `${t.id}-check`, ask: j.check, from: 'agents', followUp: true, repo: t.repo, route: [] };
    // The engine has no clock to wait on: a check not yet due is written down
    // and forwards nothing; one that is due goes back to Bridge.
    const later = j.dueInHours > 0;
    return { payload: { ...t, ...kept, followUp: true, check, ...(later && { outcome: `check due in ${j.dueInHours} h: ${j.check}` }) }, to: later ? [] : ['handed-to-bridge'] };
  },
  // An ask for you: its own small issue that blocks the work, sent to you and held at the gate.
  'ask-for-you': (t) => ({
    payload: { ...t, title: `${t.id}: ${t.why}`, notes: t.question, options: CHOICES[t.kind].map(([id, label]) => ({ id, label, text: id })), proposal: CHOICES[t.kind][0][0] },
    to: ['you-answer', 'waiting-on-you'],
  }),
  bridge: (t) => ({ payload: { ...t, outcome: t.outcome ?? 'shipped' } }),
  canceled: (t) => ({ payload: { ...t, outcome: t.outcome ?? 'closed' } }),
};

/** The gate: the held work and your answer, joined. An edited reply is an answer, kept as written. */
function waitingOnYou(inputs) {
  const t = inputs.find((v) => v && typeof v === 'object');
  const said = inputs.find((v) => typeof v === 'string');
  if (!t || said === undefined) throw new Error(`waiting-on-you needs the work and an answer, got ${JSON.stringify(inputs).slice(0, 200)}`);
  if (said.trim() === 'close') return { payload: { ...on(t, 'waiting-on-you'), outcome: 'closed by you' }, to: ['canceled'] };
  const flag = t.kind === 'yes' ? { yes: true } : { answered: said.trim() };
  return { payload: { ...on(t, 'waiting-on-you'), ...flag }, to: ['agent-pickup'] };
}

function decide(name, payload, inputs) {
  if (name === 'waiting-on-you') return waitingOnYou(inputs ?? [payload]);
  const rule = STAGES[name];
  if (!rule) throw new Error(`no stage named ${name}`);
  // A follow-up check rides inside its deploy's payload; Bridge starts it as its own issue.
  const t = name === 'handed-to-bridge' && payload.check ? payload.check : payload;
  return rule(on(t, name));
}

const stage = process.argv[2];
serve((payload, inputs) => decide(stage, payload, inputs));
