// A stage's judgement: what the stage concludes about a task. stages.mjs turns
// a judgement into a route; this file only produces it, in one of two ways:
//
//   stand-in (default)       plain rules over the words of the ask: free, the
//                            same every run, what the tests use
//   FACTORY_AGENT=claude     Claude Code (`claude -p`) with the stage's prompt
//                            (prompts/<stage>.md), its tools and its model
//                            (models.json), answering in the stage's schema
//
// Both return the same shape, so a route never depends on which one ran.
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claude, live } from './claude.mjs';

export { live };

const HERE = dirname(fileURLToPath(import.meta.url));
const SENSITIVE = /\b(auth|login|password|token|secret|session|permission|payment)s?\b/;
const LOW_RISK = /\b(typo|copy|wording|flag|config|bump)\b/;
const text = (t) => t.ask.toLowerCase();

const str = { type: 'string' };
const strs = { type: 'array', items: str };
const obj = (properties) => ({ type: 'object', properties, required: Object.keys(properties), additionalProperties: false });

/** Per stage: the schema of its judgement, the stand-in that produces one, and the tools Claude Code may use. */
const STAGES = {
  start: {
    schema: obj({ next: { enum: ['research', 'triage', 'design', 'spec', 'implement', 'review'] }, risk: { enum: ['low', 'normal'] }, pr: str, why: str }),
    stub(t) {
      const pr = /\b(review|look at)\b.*\b(pr|pull request)\b/.test(text(t));
      const next = pr ? 'review' : /\?\s*$/.test(t.ask) ? 'research'
        : /\b(mock|mock-up|mockup|sketch|prototype)\b/.test(text(t)) ? 'design'
        : /\b(plan|spec)\b/.test(text(t)) ? 'spec'
        : LOW_RISK.test(text(t)) ? 'implement' : 'triage';
      return { next, risk: LOW_RISK.test(text(t)) ? 'low' : 'normal', pr: pr ? (t.ask.match(/\d+/)?.[0] ?? '') : '', why: 'stand-in rules' };
    },
    tools: 'read',
  },
  research: {
    schema: obj({ report: str }),
    stub: (t) => ({ report: `A short report answering: ${t.ask}` }),
    tools: 'read',
  },
  triage: {
    schema: obj({ summary: str, questions: strs, ways: { type: 'array', items: obj({ label: str, what: str }) }, recommend: { enum: ['spec', 'design', 'implement', 'stop'] } }),
    stub: (t) => (t.ask.includes('[choice]')
      ? { summary: `${t.id} can be done in two ways`, questions: [], ways: [{ label: 'Send it later', what: 'the timing changes' }, { label: 'Draw it faster', what: 'the look changes' }], recommend: 'implement' }
      : { summary: `scope of ${t.id} is unclear`, questions: [t.ask], ways: [], recommend: 'spec' }),
    tools: 'read',
  },
  design: {
    schema: obj({ summary: str, mock: str }),
    stub: (t) => ({ summary: `mock-up for ${t.id}`, mock: `mock-up for ${t.id}` }),
    tools: 'read',
  },
  spec: {
    schema: obj({ summary: str, spec: str, checks: strs }),
    stub: (t) => ({ summary: `spec for ${t.id}`, spec: t.ask, checks: [`${t.id} does what was asked`] }),
    tools: 'read',
  },
  tests: {
    schema: obj({ summary: str, files: strs, command: strs }),
    stub: () => ({ summary: 'written (stand-in)', files: ['stand-in.test.mjs'], command: ['node', '--test'] }),
    tools: 'write',
    resume: ['tests'],
  },
  build: {
    schema: obj({ summary: str, files: strs, tests: str }),
    stub: () => ({ summary: 'built', files: [], tests: 'none run (stand-in)' }),
    tools: 'write',
    resume: ['build', 'spec'],
  },
  verify: {
    schema: obj({ passed: { type: 'boolean' }, checks: strs, setup: str }),
    stub: (t) => ({ passed: true, setup: '', checks: /\b(page|button|form|screen|ui)\b/.test(text(t)) ? ['browser: clicked through the change'] : ['tests'] }),
    tools: 'check',
  },
  'after-implement': {
    schema: obj({ review: { type: 'boolean' }, security: { type: 'boolean' }, why: str }),
    stub: (t) => ({ review: t.risk !== 'low', security: SENSITIVE.test(text(t)), why: 'stand-in rules' }),
    tools: 'read',
  },
  security: {
    schema: obj({ verdict: { enum: ['pass', 'escalate'] }, proposed: strs, why: str }),
    stub: (t) => (t.ask.includes('[escalate]') ? { verdict: 'escalate', proposed: ['rotate the session token on login'], why: 'stand-in' } : { verdict: 'pass', proposed: [], why: 'stand-in' }),
    tools: 'read',
  },
  review: {
    schema: obj({ verdict: { enum: ['pass', 'fix'] }, findings: strs }),
    stub: (t) => (t.ask.includes('[flaws]') || (t.ask.includes('[flaw]') && !t.reviews) ? { verdict: 'fix', findings: ['one finding'] } : { verdict: 'pass', findings: [] }),
    tools: 'read',
  },
  // The QA graph (qa.network.json).
  'qa-plan': {
    schema: obj({ pages: { type: 'array', items: obj({ path: str, what: str }) } }),
    stub: (t) => ({ pages: (t.pages ?? ['/', '/about']).map((path) => ({ path, what: `the page at ${path}` })) }),
    tools: 'read',
  },
  'qa-check': {
    schema: obj({ bugs: { type: 'array', items: obj({ title: str, body: str, cause: str, severity: { enum: ['high', 'normal', 'low'] } }) } }),
    stub: (t) => ({ bugs: t.page.path.includes('broken') ? [{ title: `${t.page.path} is broken`, body: `The stand-in check found ${t.page.path} broken.`, cause: `routes.mjs:${t.page.path.length}`, severity: 'normal' }] : [] }),
    tools: 'web',
  },
};

/** The model, effort and spending cap for a stage (models.json: a default and per-stage changes). */
function settings(stage) {
  const m = JSON.parse(readFileSync(join(HERE, 'models.json'), 'utf8'));
  return { ...m.default, ...(m.stages?.[stage] ?? {}) };
}

function prompt(stage, task) {
  const read = (f) => readFileSync(join(HERE, 'prompts', f), 'utf8').trim();
  // The desk fields are for the person, not the agent.
  const { title, notes, options, proposal, ...shown } = task;
  return `${read('_factory.md')}\n\n${read(`${stage}.md`)}\n\nThe task, as it reaches you:\n\n${JSON.stringify(shown, null, 2)}\n`;
}

function run(stage, task) {
  // Before build, a stage reads the repo; from build on, the task's worktree.
  const cwd = task.worktree ?? task.repo;
  if (!cwd) throw new Error(`${stage}: the task names no repo (an ask for a real stage needs { repo })`);
  // Build carries the context of the stage before it (the spec, or its own last
  // attempt), and tests only its own last attempt; review and security start fresh on purpose: fresh eyes.
  const id = STAGES[stage].resume?.map((s) => task.sessions?.[s]).find(Boolean);
  const resume = id && { id, total: task.totals?.[id] ?? 0 };
  return claude(stage, { prompt: prompt(stage, task), schema: STAGES[stage].schema, tools: STAGES[stage].tools, settings: settings(stage), cwd, resume });
}

/**
 * The stage's judgement of the task. A real judgement also returns the
 * session it ran in and what it cost; the task keeps both (stages.mjs).
 */
export async function judge(stage, task) {
  if (!STAGES[stage]) throw new Error(`no judgement for ${stage}`);
  return live() ? run(stage, task) : STAGES[stage].stub(task);
}
