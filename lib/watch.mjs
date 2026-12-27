// The timer. Every `every` seconds it asks GitHub for the open issues and pull
// requests that carry the label and starts a run of the factory for each new
// one. It keeps no work in memory: what it took is in runs/watch/, and every
// run is a process of its own, so the timer can stop, or crash, and start again
// without losing a run or a question that waits for a person.
//
// The label is the permission to start, and it has to be yours. An issue's text
// goes to an agent that writes code, and on a public repository anyone can write
// one; a template or a bot can label it, too. So only a label set by the account
// `gh` is signed in as counts, and text changed after it was set is not what
// that person saw: it waits until it is labelled again.
import { execFile, spawn } from 'node:child_process';
import { closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ROOT } from './engine.mjs';
import { alive, plain, readJson, withDesks, writeJson } from './runs.mjs';

const DAY = 86400000;

const query = (kind, fields, events, more) => `query($owner: String!, $name: String!, $label: String!, $after: String) {
  viewer { login }
  repository(owner: $owner, name: $name) {
    found: ${kind}(first: 100, after: $after, states: OPEN, labels: [$label], orderBy: { field: CREATED_AT, direction: ASC }) {
      pageInfo { hasNextPage endCursor }
      nodes { number title ${fields}
        timelineItems(last: 100, itemTypes: [${events}]) { nodes { __typename ... on LabeledEvent { createdAt actor { login } label { name } } ${more} } }
      }
    }
  }
}`;
const ISSUES = query('issues', 'body lastEditedAt', 'LABELED_EVENT, RENAMED_TITLE_EVENT', '... on RenamedTitleEvent { createdAt }');
const PULLS = query('pullRequests', '', 'LABELED_EVENT', '');

async function gh(cwd, ...args) {
  try {
    const { stdout } = await promisify(execFile)('gh', args, { cwd, timeout: 30000, maxBuffer: 1 << 26 });
    return JSON.parse(stdout);
  } catch (e) {
    throw new Error(`gh: ${(e.stderr || e.message).trim().split('\n')[0]}`);
  }
}

/** Every open item of one kind that carries the label, with `not`: why it may not start, if it may not. */
async function open(path, slug, label, text) {
  const [owner, name] = slug.split('/');
  const items = [];
  for (let after; ; ) {
    const { data } = await gh(path, 'api', 'graphql', '-f', `query=${text}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-f', `label=${label}`, ...(after ? ['-f', `after=${after}`] : []));
    const { nodes, pageInfo } = data.repository.found;
    items.push(...nodes.map((i) => ({ ...i, not: refusal(i, label, data.viewer.login) })));
    if (!pageInfo.hasNextPage) return items;
    after = pageInfo.endCursor;
  }
}

/** Why the label on an item does not count: someone else set it last, or the title or text changed since. */
function refusal(item, label, you) {
  const events = item.timelineItems.nodes;
  const set = events.filter((e) => e.__typename === 'LabeledEvent' && e.label?.name.toLowerCase() === label.toLowerCase()).at(-1);
  if (!set || set.actor?.login !== you) return `was not labelled by ${you}`;
  const changes = [item.lastEditedAt, ...events.filter((e) => e.__typename === 'RenamedTitleEvent').map((e) => e.createdAt)].filter(Boolean);
  return changes.some((t) => Date.parse(t) >= Date.parse(set.createdAt)) ? 'was edited after it was labelled' : null;
}

/** What GitHub has for the factory in one repository: [{ key, id, ask, title, repo, pr?, not }]. */
export async function labelled({ path, slug }, label) {
  const short = basename(path);
  return [
    ...(await open(path, slug, label, ISSUES)).map((i) => ({
      key: `${slug}#${i.number}`, id: `${short}-i${i.number}`, repo: path, title: `${short} #${i.number}: ${i.title}`,
      ask: `${i.title}\n\n${i.body ?? ''}`.trim(), not: i.not,
    })),
    // The review reads the pull request itself; nothing its author wrote goes into the ask or chooses the stage.
    ...(await open(path, slug, label, PULLS)).map((p) => ({
      key: `${slug}#${p.number}`, id: `${short}-p${p.number}`, repo: path, title: `${short} PR #${p.number}: ${p.title}`, ask: `Review pull request ${p.number}`, pr: String(p.number), not: p.not,
    })),
  ];
}

/** Starts a run in a process of its own. Its log is log.txt in its folder. */
function start(job, dir) {
  mkdirSync(dir, { recursive: true });
  writeJson(join(dir, 'job.json'), job);
  // Listed from the first moment; the run writes its own process here as soon as it is up.
  writeJson(join(dir, 'run.json'), { id: job.id, title: job.title, real: job.real, pid: process.pid, started: Date.now(), ended: false });
  const log = openSync(join(dir, 'log.txt'), 'a', 0o600);
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'factory.mjs'), 'job', dir], { cwd: ROOT, detached: true, stdio: ['ignore', log, log] });
  closeSync(log);
  child.on('error', () => {});
  child.unref();
}

/** One timer for a runs folder: a second one would start everything twice. */
function hold(home) {
  const file = join(home, 'lock');
  for (;;) {
    try {
      writeFileSync(file, String(process.pid), { flag: 'wx' });
      return () => rmSync(file, { force: true });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(readFileSync(file, 'utf8'));
      if (alive(pid, statSync(file).mtimeMs)) throw new Error(`a timer is already running (process ${pid})`);
      rmSync(file, { force: true });
    }
  }
}

/** One look: what is new is started, as far as the limits allow. The rest waits for a later look, on GitHub. */
export async function tick({ repos, label, atOnce, perDay, real, runs, say }) {
  // What stand-ins did is not work done: a real timer starts it again.
  const home = join(runs, 'watch', real ? 'real' : 'stand-in');
  const again = join(home, 'again');
  mkdirSync(again, { recursive: true });
  const file = join(home, 'taken.json');
  const taken = readJson(file) ?? {};
  // Read as empty, a damaged file would start everything again.
  if (existsSync(file) && !readJson(file)) throw new Error(`${file} can't be read: mend it, or delete it to start every labelled issue again`);
  const found = [];
  let all = true;
  for (const repo of repos) {
    try {
      found.push(...(await labelled(repo, label)));
    } catch (e) {
      all = false;
      say(`${repo.slug}: ${e.message}`);
    }
  }
  const asked = new Set(readdirSync(again));
  const fresh = found.filter((f) => !taken[f.key] || asked.has(taken[f.key].id));
  for (const [key, t] of Object.entries(taken)) {
    if (all && asked.has(t.id) && !found.some((f) => f.key === key)) say(`${key} is not open with the label "${label}" any more: not started again`);
  }
  const mine = new Set(Object.values(taken).map((t) => t.dir));
  // A run that waits for a person uses nothing, so it takes no place.
  let busy = (await withDesks(runs)).filter((r) => mine.has(r.dir) && r.status === 'working' && !r.waiting.length).length;
  let today = Object.values(taken).flatMap((t) => t.starts).filter((t) => Date.now() - t < DAY).length;
  let waiting = 0;
  for (const f of fresh) {
    if (f.not) {
      say(`${f.key} ${f.not}: not started. Read it, then take the label off and put it back`);
      continue;
    }
    if (busy >= atOnce || today >= perDay) {
      waiting += 1;
      continue;
    }
    const before = taken[f.key];
    const starts = [...(before?.starts ?? []), Date.now()];
    // Another try gets a name of its own, so a branch and worktree of its own.
    const id = starts.length > 1 ? `${f.id}-${starts.length}` : f.id;
    const dir = join(runs, `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
    // Written before the start: after a crash between the two, a run is missing and not doubled.
    taken[f.key] = { id, dir, starts };
    writeJson(file, taken);
    if (before) rmSync(join(again, before.id), { force: true });
    start({ id, ask: f.ask, repo: f.repo, pr: f.pr, title: f.title, real }, dir);
    say(`started ${id}: ${plain(f.title)}`);
    busy += 1;
    today += 1;
  }
  if (waiting) say(`${waiting} waiting for a place (${busy} of ${atOnce} working, ${today} of ${perDay} started in 24 hours)`);
}

export async function watch({ repos: paths, label = 'factory', every = 60, atOnce = 2, perDay = 10, real = false, once = false, runs = join(ROOT, 'runs'), say = (line) => console.error(`${new Date().toTimeString().slice(0, 5)} ${line}`) }) {
  const repos = [];
  for (const path of paths) {
    if (!existsSync(join(path, '.git'))) throw new Error(`${path} is not a git checkout`);
    // The folder's name is in the run's id, and that in its branch.
    if (repos.some((r) => basename(r.path) === basename(path))) throw new Error(`two repositories in folders named ${basename(path)}`);
    const slug = (await gh(path, 'repo', 'view', '--json', 'nameWithOwner')).nameWithOwner;
    if (repos.some((r) => r.slug === slug)) throw new Error(`${slug} is there twice: ${path}`);
    repos.push({ path, slug });
  }
  mkdirSync(join(runs, 'watch'), { recursive: true });
  const release = hold(join(runs, 'watch'));
  const stop = () => {
    release();
    process.exit(0);
  };
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    say(`watching ${repos.map((r) => r.slug).join(', ')} for "${label}"${once ? '' : ` every ${every} s`}, ${real ? 'with Claude Code' : 'with stand-ins (--real for Claude Code)'}`);
    // The same line is said once, not every minute.
    let said = new Set();
    for (;;) {
      const now = new Set();
      await tick({ repos, label, atOnce, perDay, real, runs, say: (line) => {
        if (!said.has(line)) say(line);
        now.add(line);
      } });
      if (once) return;
      said = now;
      await sleep(every * 1000);
    }
  } finally {
    release();
    process.off('SIGINT', stop).off('SIGTERM', stop);
  }
}
