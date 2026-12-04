#!/usr/bin/env node
// One step of the QA graph as a level 0 neuron (SPEC 3.1): `node qa.mjs <step>`,
// the payload on stdin, the answer on stdout, nothing printed for quiet.
//
//   plan   the sweep -> an array of the sweep with one page each (`each` forwards every item)
//   check  one page -> an array of its bugs, or quiet when it has none (`each` again)
//   file   one bug -> a GitHub issue, once: the issue carries a fingerprint, and an
//          open issue with the same fingerprint is not filed again. Filing is
//          opt-in (QA_FILE_ISSUES=1 with real stages); otherwise it says what it would file.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { judge, live } from './judge.mjs';

const step = process.argv[2];
let raw = '';
for await (const chunk of process.stdin) raw += chunk;
const input = JSON.parse(raw);
const answer = (v) => process.stdout.write(`${JSON.stringify(v)}\n`);

function gh(cwd, ...args) {
  const r = spawnSync('gh', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`gh ${args[0]} ${args[1]}: ${r.stderr.trim()}`);
  return r.stdout.trim();
}

if (step === 'plan') {
  const { sweep } = input;
  const j = await judge('qa-plan', sweep);
  answer(j.pages.map((page) => ({ sweep, page })));
} else if (step === 'check') {
  const j = await judge('qa-check', { ...input.sweep, page: input.page });
  if (j.bugs.length) answer(j.bugs.map((bug) => ({ sweep: input.sweep, page: input.page.path, bug })));
} else if (step === 'file') {
  const { sweep, page, bug } = input;
  // The page and the cause in the source name a bug more steadily than its title,
  // which a model words differently every sweep; the title is the fallback.
  const fingerprint = createHash('sha256').update(`${page}\n${bug.cause || bug.title}`).digest('hex').slice(0, 12);
  const title = `QA: ${bug.title}`;
  const body = `${bug.body}\n\nPage: \`${page}\`${bug.cause ? ` · cause: \`${bug.cause}\`` : ''} · severity: ${bug.severity} · found by the QA sweep ${sweep.id}\n\n<!-- qa-fingerprint: ${fingerprint} -->\n`;
  if (!live() || process.env.QA_FILE_ISSUES !== '1') {
    answer({ page, title, cause: bug.cause, fingerprint, filed: false, why: 'filing is off (QA_FILE_ISSUES=1 with --real turns it on)' });
  } else {
    const open = JSON.parse(gh(sweep.repo, 'issue', 'list', '--state', 'open', '--search', `"qa-fingerprint: ${fingerprint}" in:body`, '--json', 'url'));
    if (open.length) answer({ page, title, fingerprint, filed: false, why: 'already open', url: open[0].url });
    else answer({ page, title, fingerprint, filed: true, url: gh(sweep.repo, 'issue', 'create', '--title', title, '--body', body) });
  }
} else {
  throw new Error(`no QA step named ${step}`);
}
