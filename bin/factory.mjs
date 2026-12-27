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
// npm run watch -- --repo <path> [--repo <path>] [--real] [--label factory] [--every 60] [--at-once 2] [--per-day 10] [--port 4790] [--once]
//     the timer: looks at GitHub every minute and starts a run for each open issue
//     and pull request that carries the label. Also opens the decision list.
//     --once looks one time and exits, for cron or launchd.
// npm run decisions -- [--port 4790] [--list]
//     the decision list: every question that waits for you, from every run, on
//     one page. --list prints it instead.
// npm run pin
//     writes the engine's commit to ENGINE
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { decisionsPage, printDecisions } from '../lib/decisions.mjs';
import { pin, ROOT, runFactory, runMarc, runQa, tasks, warnOnMismatch } from '../lib/engine.mjs';
import { readJson, writeJson } from '../lib/runs.mjs';
import { watch } from '../lib/watch.mjs';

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
} else if (cmd === 'watch') {
  const has = (name) => rest.includes(name) && !!rest.splice(rest.indexOf(name), 1);
  const number = (name, or, least) => {
    const n = Number(flag(name) ?? or);
    if (Number.isInteger(n) && n >= least) return n;
    console.error(`${name} needs a whole number, ${least} or more`);
    process.exit(2);
  };
  const real = has('--real');
  const once = has('--once');
  const label = flag('--label') ?? 'factory';
  const every = number('--every', 60, 10);
  const atOnce = number('--at-once', 2, 1);
  const perDay = number('--per-day', 10, 1);
  const port = number('--port', 4790, 0);
  const repos = [];
  for (let r; (r = flag('--repo')); ) repos.push(resolve(r));
  if (!repos.length || rest.length) {
    console.error(`${rest.length ? `not understood: ${rest.join(' ')}\n` : ''}usage: npm run watch -- --repo <path> [--repo <path>] [--real] [--label factory] [--every 60] [--at-once 2] [--per-day 10] [--port 4790] [--once]`);
    process.exit(2);
  }
  warnOnMismatch();
  try {
    if (!once) {
      await decisionsPage({ port }).then(
        ({ url }) => console.error(`decisions: ${url}`),
        (e) => console.error(`no decision list from here: ${e.message}`),
      );
    }
    await watch({ repos, label, every, atOnce, perDay, real, once });
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  process.exit(0);
} else if (cmd === 'decisions') {
  if (rest.includes('--list')) {
    await printDecisions();
  } else {
    const { url } = await decisionsPage({ port: Number(flag('--port') ?? 4790) }).catch((e) => {
      console.error(e.message);
      process.exit(1);
    });
    console.error(`decisions: ${url}`);
  }
} else if (cmd === 'job') {
  // One run the timer started, in a process of its own: it outlives the timer. Its folder holds job.json.
  const dir = resolve(rest[0]);
  const { id, ask, repo, pr, title, real } = readJson(`${dir}/job.json`);
  writeJson(`${dir}/run.json`, { ...readJson(`${dir}/run.json`), pid: process.pid });
  const { code } = await runFactory([{ id, ask, repo, ...(pr && { pr }) }], { dir, real, announce: title, signals: true, onLog: (line) => console.error(line) });
  process.exit(code ?? 1);
} else {
  console.error('usage: node bin/factory.mjs ask "<the ask>" [--repo <path> --real] | qa --url <url> [--repo <path> --real] | marc "<the issue>" [--from you] [--repo <path> --real] | watch --repo <path> [--real] | decisions [--list] | pin');
  process.exit(2);
}
