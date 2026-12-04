#!/usr/bin/env node
// npm run ask -- "<the ask>" [--id T-1] [--repo <path> --real]
//     runs one ask through the factory. Without --real the stages are the
//     stand-ins; with --real each stage is a Claude Code call working in
//     <repo> (a git checkout), and its build happens on a branch in work/.
//     A checkpoint prints the desk's address: answer there.
//     FACTORY_OPEN_PR=1 lets finish push the branch and open a draft pull request.
// npm run qa -- --url <base url> [--id Q-1] [--pages /,/about] [--repo <path> --real]
//     runs one QA sweep (qa.network.json): plan the pages, check each, file a
//     GitHub issue per bug. Without --real the steps are stand-ins; with --real
//     they are Claude Code calls reading <repo> and fetching <url>.
//     QA_FILE_ISSUES=1 lets it file the issues; otherwise it prints what it would file.
//     A schedule runs this same command (README: Run the QA graph on a schedule).
// Both name their run in runs/current.json, so agent-neuron-viz's ?attach page
// can follow it as it happens (README: Watch a run).
// npm run marc -- "<the issue>" [--from sentry] [--id M-1] [--repo <path> --real]
//     runs one issue through the second factory (marckohlbrugge.network.json),
//     in at the source --from names (sentry, report-forms, customers, agents,
//     you; default you). With --real its stages are Claude Code calls and its
//     session works on a branch in work/. FACTORY_OPEN_PR=1 lets it push and
//     open a draft PR; FACTORY_SHIP=1 lets it merge (a production deploy).
// npm run pin
//     writes the engine's commit to ENGINE
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pin, ROOT, runFactory, runMarc, runQa, tasks, warnOnMismatch } from '../lib/engine.mjs';

const [cmd, ...rest] = process.argv.slice(2);
const flag = (name) => {
  const at = rest.indexOf(name);
  return at >= 0 ? rest.splice(at, 2)[1] : undefined;
};

if (cmd === 'pin') {
  console.error(`ENGINE = ${pin()}`);
} else if (cmd === 'ask') {
  const real = rest.includes('--real');
  if (real) rest.splice(rest.indexOf('--real'), 1);
  const id = flag('--id') ?? `T-${Date.now().toString(36)}`;
  const repoArg = flag('--repo');
  const ask = rest.join(' ').trim();
  const repo = repoArg && resolve(repoArg);
  if (!ask || (real && !repo)) {
    console.error('usage: npm run ask -- "<the ask>" [--id T-1] [--repo <path> --real]');
    process.exit(2);
  }
  if (repo && !existsSync(join(repo, '.git'))) {
    console.error(`${repo} is not a git checkout`);
    process.exit(2);
  }
  warnOnMismatch();
  const dir = join(ROOT, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
  const { code, result } = await runFactory([{ id, ask, ...(repo && { repo }) }], {
    dir,
    real,
    announce: `${id}: ${ask}`,
    onDesk: (url) => console.error(`desk: ${url} (a checkpoint, if the task reaches one, is answered there)`),
    onLog: (line) => console.error(line),
  });
  const task = tasks(result)[id];
  console.log(JSON.stringify(task ?? result, null, 2));
  console.error(`trace and result: ${dir}`);
  process.exit(code ?? 1);
} else if (cmd === 'qa') {
  const real = rest.includes('--real');
  if (real) rest.splice(rest.indexOf('--real'), 1);
  const id = flag('--id') ?? `Q-${Date.now().toString(36)}`;
  const url = flag('--url');
  const pages = flag('--pages')?.split(',').map((p) => p.trim()).filter(Boolean);
  const repoArg = flag('--repo');
  const repo = repoArg && resolve(repoArg);
  if (!url || (real && !repo)) {
    console.error('usage: npm run qa -- --url <base url> [--id Q-1] [--pages /,/about] [--repo <path> --real]');
    process.exit(2);
  }
  warnOnMismatch();
  const dir = join(ROOT, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
  const { code, result } = await runQa([{ id, url, ...(repo && { repo }), ...(pages && { pages }) }], { dir, real, announce: `${id}: QA sweep of ${url}`, onLog: (line) => console.error(line) });
  const found = (result?.traces ?? []).flatMap((t) => t.answers.map((a) => a.payload));
  console.log(JSON.stringify({ sweep: id, bugs: found, failures: (result?.traces ?? []).flatMap((t) => t.failures) }, null, 2));
  console.error(`trace and result: ${dir}`);
  process.exit(code ?? 1);
} else if (cmd === 'marc') {
  const real = rest.includes('--real');
  if (real) rest.splice(rest.indexOf('--real'), 1);
  const id = flag('--id') ?? `M-${Date.now().toString(36)}`;
  const from = flag('--from') ?? 'you';
  const repoArg = flag('--repo');
  const repo = repoArg && resolve(repoArg);
  const ask = rest.join(' ').trim();
  const SOURCES = ['sentry', 'report-forms', 'customers', 'agents', 'you'];
  if (!ask || (real && !repo) || !SOURCES.includes(from)) {
    console.error(`usage: npm run marc -- "<the issue>" [--from ${SOURCES.join('|')}] [--id M-1] [--repo <path> --real]`);
    process.exit(2);
  }
  if (repo && !existsSync(join(repo, '.git'))) {
    console.error(`${repo} is not a git checkout`);
    process.exit(2);
  }
  warnOnMismatch();
  const dir = join(ROOT, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
  const { code, result } = await runMarc([{ id, ask, from, ...(repo && { repo }) }], {
    dir,
    real,
    announce: `${id}: ${ask}`,
    onDesk: (url) => console.error(`desk: ${url} (an ask for you, if the issue reaches one, is answered there)`),
    onLog: (line) => console.error(line),
  });
  const out = (result?.traces ?? []).flatMap((t) => t.answers.map((a) => a.payload));
  console.log(JSON.stringify({ issue: id, answers: out, failures: (result?.traces ?? []).flatMap((t) => t.failures) }, null, 2));
  console.error(`trace and result: ${dir}`);
  process.exit(code ?? 1);
} else {
  console.error('usage: node bin/factory.mjs ask "<the ask>" [--repo <path> --real] | qa --url <url> [--repo <path> --real] | marc "<the issue>" [--from you] [--repo <path> --real] | pin');
  process.exit(2);
}
