#!/usr/bin/env node
// One stage of marckohlbrugge.network.json as a level 1 neuron (agent-neuron
// SPEC 3.2): `node marckohlbrugge.mjs <stage>`. Unrelated to the factory's
// stage.mjs: this network is the layout of a different public post (a software
// factory whose work comes from an issue tracker and runs as Claude Code
// sessions picked up every minute). The rules are stand-ins, driven by markers
// in the issue's text, so every route runs without a model:
//
//   duplicate, [decline]   triage declines it            -> canceled
//   [stale]                untouched in the backlog      -> canceled
//   assign: false          accepted, nobody assigned it  -> stays in the backlog
//   [blocked]              the session needs an answer   -> an ask for you
//   [correction]           the session corrects a lesson -> lessons, as well
//   billing, auth, email to users, data loss
//                          the ship policy needs your yes -> an ask for you
//   due: <ms>              how long after a deploy its follow-up check is due;
//                          0 (the default in a run) hands it straight back
import readline from 'node:readline';

const stage = process.argv[2];
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

const text = (t) => `${t.title ?? ''} ${t.ask ?? ''}`.toLowerCase();
const SENSITIVE = /\b(billing|auth|email to users|data loss)\b/;
const on = (t, name) => {
  const { options, proposal, notes, ...rest } = t;
  return { ...rest, route: [...(t.route ?? []), name] };
};
/** Blocked on you, or needing your yes: the work goes to ask-for-you, which writes the ask. */
const blocked = (t, kind, why) => ({ payload: { ...t, kind, why }, to: ['ask-for-you'] });
const CHOICES = {
  blocked: [['answer', 'Answer: comment on the ask'], ['close', 'Close it']],
  yes: [['yes', 'Yes, merge it'], ['close', 'Close it']],
};

const STAGES = {
  triage(t) {
    if (/duplicate|\[decline\]/.test(text(t))) return { payload: { ...t, outcome: 'declined' }, to: ['canceled'] };
    return { payload: { ...t, labels: [t.from ?? 'you'] }, to: ['backlog'] };
  },
  backlog(t) {
    if (/\[stale\]/.test(text(t))) return { payload: { ...t, outcome: 'six months untouched' }, to: ['canceled'] };
    if (t.assign === false) return { payload: { ...t, outcome: 'in the backlog' }, to: [] };
    return { payload: t, to: ['handed-to-bridge'] };
  },
  'handed-to-bridge': (t) => ({ payload: { ...t, queued: true }, to: ['agent-pickup'] }),
  'agent-pickup': (t) => ({ payload: { ...t, pickups: (t.pickups ?? 0) + 1, worktree: `work/${t.id}` }, to: ['claude-code-session'] }),
  'claude-code-session'(t) {
    if (/\[blocked\]/.test(text(t)) && !t.answered) {
      return blocked(t, 'blocked', 'the session is blocked on you');
    }
    if (t.followUp) return { payload: { ...t, outcome: 'checked: nothing to fix', handoff: 'the logs are clean' }, to: [] };
    const to = ['pull-request'];
    if (/\[correction\]/.test(text(t)) && !t.corrected) to.push('lessons');
    return { payload: { ...t, corrected: t.corrected || to.includes('lessons'), handoff: `did the work for ${t.id}` }, to };
  },
  lessons: (t) => ({ payload: { id: `${t.id}:lesson`, lesson: `a correction from ${t.id}`, outcome: 'lesson written' } }),
  'pull-request': (t) => ({ payload: { ...t, pr: t.pr ?? 100 + t.id.length, ci: 'green', reviewed: true }, to: ['ship-policy'] }),
  'ship-policy'(t) {
    if (SENSITIVE.test(text(t)) && !t.yes) return blocked(t, 'yes', 'the ship policy needs your yes');
    return { payload: { ...t, merged: true }, to: ['production'] };
  },
  production(t) {
    const to = ['bridge'];
    if (!t.followUp) to.push('check-issue');
    return { payload: { ...t, deployed: true }, to };
  },
  'check-issue'(t) {
    const due = t.due ?? 0;
    const check = { id: `${t.id}-check`, ask: `Look at the logs after ${t.id} shipped`, from: 'agents', followUp: true, due, route: [] };
    // The engine has no clock to wait on: a check not yet due is written down
    // and forwards nothing; one that is due goes back to Bridge.
    return { payload: { ...t, ...(due > 0 ? { outcome: `check due in ${due} ms` } : {}), followUp: true, check }, to: due > 0 ? [] : ['handed-to-bridge'] };
  },
  // An ask for you: its own small issue that blocks the work, sent to you and held at the gate.
  'ask-for-you': (t) => ({
    payload: { ...t, title: `${t.id}: ${t.why}`, notes: t.ask, options: CHOICES[t.kind].map(([id, label]) => ({ id, label, text: id })), proposal: CHOICES[t.kind][0][0] },
    to: ['you-answer', 'waiting-on-you'],
  }),
  bridge: (t) => ({ payload: { ...t, outcome: 'shipped' } }),
  canceled: (t) => ({ payload: { ...t, outcome: t.outcome ?? 'closed' } }),
};

/** The gate: the held task and the person's choice, joined. */
function waitingOnYou(inputs) {
  const t = inputs.find((v) => v && typeof v === 'object');
  const said = inputs.find((v) => typeof v === 'string');
  if (!t || said === undefined) throw new Error(`waiting-on-you needs the task and an answer, got ${JSON.stringify(inputs).slice(0, 200)}`);
  if (said.trim() === 'close') return { payload: { ...on(t, 'waiting-on-you'), outcome: 'closed by you' }, to: ['canceled'] };
  const flag = t.kind === 'yes' ? { yes: true } : { answered: said.trim() };
  return { payload: { ...on(t, 'waiting-on-you'), ...flag }, to: ['agent-pickup'] };
}

function decide(name, payload, inputs) {
  if (name === 'waiting-on-you') return waitingOnYou(inputs ?? [payload]);
  const rule = STAGES[name];
  if (!rule) throw new Error(`no stage named ${name}`);
  // A follow-up check rides inside its deploy's payload; Bridge starts it as its own task.
  const t = name === 'handed-to-bridge' && payload.check ? payload.check : payload;
  return rule(on(t, name));
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.type === 'hello') return send({ v: 1, type: 'ready', maxInflight: 8 });
  if (m.type === 'ping') return send({ type: 'pong', n: m.n });
  if (m.type === 'cancel') return send({ type: 'quiet', re: m.re });
  if (m.type !== 'signal') return;
  Promise.resolve()
    .then(() => decide(stage, m.payload, m.inputs))
    .then((out) => send({ type: 'answer', re: m.re, payload: out.payload, ...(out.to && { to: out.to }) }))
    .catch((e) => send({ type: 'error', re: m.re, message: String(e?.message ?? e) }));
}).on('close', () => process.exit(0));
