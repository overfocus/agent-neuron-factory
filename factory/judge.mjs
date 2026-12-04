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
import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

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
    schema: obj({ summary: str, questions: strs, recommend: { enum: ['spec', 'design', 'implement', 'stop'] } }),
    stub: (t) => ({ summary: `scope of ${t.id} is unclear`, questions: [t.ask], recommend: 'spec' }),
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
  build: {
    schema: obj({ summary: str, files: strs, tests: str }),
    stub: () => ({ summary: 'built', files: [], tests: 'none run (stand-in)' }),
    tools: 'write',
    resume: true,
  },
  verify: {
    schema: obj({ passed: { type: 'boolean' }, checks: strs }),
    stub: (t) => ({ passed: true, checks: /\b(page|button|form|screen|ui)\b/.test(text(t)) ? ['browser: clicked through the change'] : ['tests'] }),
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
    stub: (t) => (t.ask.includes('[flaw]') && !t.reviews ? { verdict: 'fix', findings: ['one finding'] } : { verdict: 'pass', findings: [] }),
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

const TOOLS = {
  read: ['Read', 'Grep', 'Glob', 'Bash(git log:*)', 'Bash(git diff:*)', 'Bash(git show:*)', 'Bash(git status:*)', 'Bash(gh pr diff:*)', 'Bash(gh pr view:*)', 'Bash(ls:*)'],
  check: ['Read', 'Grep', 'Glob', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(node:*)', 'Bash(ls:*)'],
  web: ['Read', 'Grep', 'Glob', 'Bash(curl:*)', 'Bash(git log:*)', 'Bash(ls:*)'],
  write: ['Read', 'Grep', 'Glob', 'Edit', 'Write', 'Bash(git diff:*)', 'Bash(git status:*)', 'Bash(git add:*)', 'Bash(git commit:*)', 'Bash(npm test:*)', 'Bash(npm run:*)', 'Bash(npm install:*)', 'Bash(node:*)', 'Bash(ls:*)', 'Bash(mkdir:*)'],
};

export const live = () => process.env.FACTORY_AGENT === 'claude';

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

function claude(stage, task) {
  const s = settings(stage);
  // Before build, a stage reads the repo; from build on, the task's worktree.
  const where = task.worktree ?? task.repo;
  if (!where) throw new Error(`${stage}: the task names no repo (an ask for a real stage needs { repo })`);
  const args = [
    '-p', prompt(stage, task),
    '--model', s.model, '--effort', s.effort,
    '--output-format', 'json',
    '--json-schema', JSON.stringify(STAGES[stage].schema),
    '--permission-mode', 'dontAsk',
    '--allowedTools', ...TOOLS[STAGES[stage].tools],
    '--max-budget-usd', String(s.maxBudgetUsd),
  ];
  // Build carries the context of the stage before it (the spec, or its own last
  // attempt); review and security start fresh on purpose: fresh eyes.
  const from = STAGES[stage].resume ? (task.sessions?.build ?? task.sessions?.spec) : null;
  if (from) args.push('--resume', from, '--fork-session');
  return new Promise((done, fail) => {
    const child = spawn('claude', args, { cwd: where, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', fail);
    child.on('close', (code) => {
      let j;
      try {
        j = JSON.parse(out);
      } catch {
        return fail(new Error(`${stage}: claude exited ${code} with no JSON: ${err.slice(0, 300)}`));
      }
      if (j.is_error || !j.structured_output) return fail(new Error(`${stage}: ${j.subtype ?? 'error'}: ${String(j.result ?? err).slice(0, 300)}`));
      done({ ...j.structured_output, _session: j.session_id, _cost: j.total_cost_usd ?? 0 });
    });
  });
}

/**
 * The stage's judgement of the task. A real judgement also returns the
 * session it ran in and what it cost; the task keeps both (stages.mjs).
 */
export async function judge(stage, task) {
  if (!STAGES[stage]) throw new Error(`no judgement for ${stage}`);
  return live() ? claude(stage, task) : STAGES[stage].stub(task);
}
