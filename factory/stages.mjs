// What each stage decides. These are stand-ins: plain rules over the words of
// the ask, so a run is the same every time and the routing can be tested. A
// real stage (an agent with this stage's prompt) replaces one function here
// and keeps its contract: take the task, return { payload, to } or null.
//
// The task rides in the payload from stage to stage:
//   { id, ask, route: [stage, ...], log: [line, ...], ...what stages add }
// `route` is the path so far, so the result says how the task went.

const has = (task, re) => re.test(task.ask.toLowerCase());
const SENSITIVE = /\b(auth|login|password|token|secret|session|permission|payment)s?\b/;
const LOW_RISK = /\b(typo|copy|wording|flag|config|bump)\b/;

/** The task as it leaves a stage: its route extended, the desk fields dropped. */
function on(task, stage, add = {}) {
  const { title, notes, options, proposal, ...rest } = task;
  return { ...rest, ...add, route: [...(task.route ?? []), stage] };
}

/** A checkpoint: the task goes to the person and, held, to the gate that joins their choice. */
function checkpoint(task, name, title, notes, options, recommended) {
  return {
    payload: {
      ...task,
      title,
      notes,
      options: options.map(([id, label]) => ({ id, label, text: id })),
      proposal: recommended,
    },
    to: [`ask-${name}`, `gate-${name}`],
  };
}

/** Where each gate sends a choice; a choice it does not know (an edited reply) is a revise with the text as the note. */
const GATES = {
  'gate-triage': { design: 'design', spec: 'spec', implement: 'implement', stop: 'finish' },
  'gate-design': { approve: 'spec', revise: 'design', stop: 'finish' },
  'gate-spec': { approve: 'implement', revise: 'spec', stop: 'finish' },
  'gate-security': { apply: 'implement', accept: 'review', stop: 'finish' },
};
const REVISE = { 'gate-triage': 'spec', 'gate-design': 'design', 'gate-spec': 'spec', 'gate-security': 'implement' };

const STAGES = {
  start(input) {
    const task = on({ route: [], log: [], ...input }, 'start');
    if (/\b(review|look at)\b.*\b(pr|pull request)\b/.test(task.ask.toLowerCase())) return { payload: { ...task, pr: true }, to: ['review'] };
    if (/\?\s*$/.test(task.ask)) return { payload: task, to: ['research'] };
    if (has(task, /\b(mock|mock-up|mockup|sketch|prototype)\b/)) return { payload: task, to: ['design'] };
    if (has(task, /\b(plan|spec)\b/)) return { payload: task, to: ['spec'] };
    if (has(task, LOW_RISK)) return { payload: { ...task, risk: 'low' }, to: ['implement'] };
    return { payload: task, to: ['triage'] };
  },

  research(task) {
    return { payload: on(task, 'research', { report: `A short report answering: ${task.ask}` }) };
  },

  triage(task) {
    const t = on(task, 'triage', { log: [...task.log, 'scope unclear: asked a person'] });
    return checkpoint(t, 'triage', `What should happen to ${task.id}?`, [task.ask, 'Recommended: a spec before building.'], [
      ['spec', 'Write a spec first'],
      ['design', 'Mock it up'],
      ['implement', 'Build it'],
      ['stop', 'Stop'],
    ], 'spec');
  },

  design(task) {
    const t = on(task, 'design', { mock: `mock-up for ${task.id}` });
    return checkpoint(t, 'design', `Mock-up for ${task.id}`, [task.ask], [['approve', 'Approve'], ['revise', 'Send it back'], ['stop', 'Stop']], 'approve');
  },

  spec(task) {
    const t = on(task, 'spec', { spec: { checks: [`${task.id} does what was asked`] } });
    return checkpoint(t, 'spec', `Spec for ${task.id}`, [task.ask], [['approve', 'Approve'], ['revise', 'Send it back'], ['stop', 'Stop']], 'approve');
  },

  build(task) {
    return { payload: on(task, 'build', { builds: (task.builds ?? 0) + 1, branch: `feat/${task.id.toLowerCase()}` }) };
  },

  verify(task) {
    const ui = has(task, /\b(page|button|form|screen|ui)\b/);
    return { payload: on(task, 'verify', { verified: ui ? ['browser: clicked through the change'] : ['tests'] }) };
  },

  'after-implement'(task) {
    const t = on(task, 'after-implement');
    if (has(t, SENSITIVE) && !t.security) return { payload: t, to: ['security'] };
    if (t.risk === 'low' && !t.security && !t.reviews) return { payload: { ...t, log: [...t.log, 'review skipped: low risk'] }, to: ['finish'] };
    return { payload: t, to: ['review'] };
  },

  security(task) {
    if (task.ask.includes('[escalate]') && !task.security) {
      const t = on(task, 'security', { security: 'escalated', proposed: ['rotate the session token on login'] });
      return checkpoint(t, 'security', `Security finding on ${task.id}`, ['Proposed: rotate the session token on login'], [
        ['apply', 'Apply the proposed changes'],
        ['accept', 'Accept as it is'],
        ['stop', 'Stop'],
      ], 'apply');
    }
    return { payload: on(task, 'security', { security: 'passed' }), to: ['review'] };
  },

  review(task) {
    const reviews = (task.reviews ?? 0) + 1;
    if (task.pr) return { payload: on(task, 'review', { reviews, verdict: 'reviewed the pull request' }), to: ['finish'] };
    if (task.ask.includes('[flaw]') && reviews === 1) {
      return { payload: on(task, 'review', { reviews, log: [...task.log, 'review: one finding, sent back'] }), to: ['implement'] };
    }
    return { payload: on(task, 'review', { reviews }), to: ['finish'] };
  },

  finish(task) {
    const stopped = task.stopped === true;
    const outcome = task.pr ? 'review posted' : stopped ? 'stopped' : `pull request opened from ${task.branch}`;
    return { payload: on(task, 'finish', { outcome }) };
  },
};

function gate(name, inputs) {
  const task = inputs.find((v) => v && typeof v === 'object');
  const said = inputs.find((v) => typeof v === 'string');
  if (!task || said === undefined) throw new Error(`${name} needs the task and a person's choice, got ${JSON.stringify(inputs)}`);
  const choice = said.trim();
  const next = GATES[name][choice] ?? REVISE[name];
  const add = GATES[name][choice] ? {} : { log: [...task.log, `${name}: sent back: ${choice}`] };
  const out = on(task, `${name}:${GATES[name][choice] ? choice : 'revise'}`, add);
  return { payload: next === 'finish' && choice === 'stop' ? { ...out, stopped: true } : out, to: [next] };
}

export function decide(stage, payload, inputs) {
  if (stage in GATES) return gate(stage, inputs ?? [payload]);
  const fn = STAGES[stage];
  if (!fn) throw new Error(`no stage named ${stage}`);
  return fn(payload);
}
