// The one way this repo calls the agent-neuron engine. It holds no engine:
// the binary is NEURON_ENGINE, or `neuron-engine` on PATH (`cargo install
// --path rust-engine --locked` in agent-neuron), or the release build in a
// sibling ../agent-neuron checkout. ENGINE names the agent-neuron commit this
// repo was last proven against; a different engine is a warning, not a refusal.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { desk } from './desk.mjs';
import { ending, readJson, writeJson } from './runs.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const FACTORY = join(ROOT, 'factory', 'factory.network.json');
const PIN = join(ROOT, 'ENGINE');

export function findEngine() {
  if (process.env.NEURON_ENGINE) return process.env.NEURON_ENGINE;
  for (const dir of (process.env.PATH || '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'neuron-engine'))) return join(dir, 'neuron-engine');
  }
  return resolve(ROOT, '../agent-neuron/rust-engine/target/release/neuron-engine');
}

export function engine() {
  const bin = findEngine();
  if (!existsSync(bin)) {
    throw new Error(`No engine at ${bin}. Install it from agent-neuron (cargo install --path rust-engine --locked) or set NEURON_ENGINE.`);
  }
  return bin;
}

/** The commit `neuron-engine --version` names, or null. */
export function engineCommit() {
  const out = spawnSync(engine(), ['--version'], { encoding: 'utf8' });
  const words = out.status === 0 ? out.stdout.trim().split(' ') : [];
  return words.length === 3 && words[0] === 'neuron-engine' ? words[2] : null;
}

export function pinned() {
  if (!existsSync(PIN)) return null;
  return readFileSync(PIN, 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#'))?.trim() ?? null;
}

export function pin() {
  const have = engineCommit();
  if (!have || have.endsWith('-dirty')) throw new Error(`not pinning: the engine reports ${have ?? 'no version'}`);
  writeFileSync(PIN, `# The agent-neuron commit this repo was last proven against (npm run pin writes it).\n${have}\n`);
  return have;
}

export function warnOnMismatch(say = console.error) {
  const want = pinned();
  const have = engineCommit();
  if (want && have && have !== want) say(`warning: engine is ${have.slice(0, 7)}, ENGINE wants ${want.slice(0, 7)} (npm run check, then npm run pin)`);
}

/** The engine's check of a file: { ok, out }. */
export function check(file) {
  const r = spawnSync(engine(), ['check', file], { encoding: 'utf8' });
  return { ok: r.status === 0, out: `${r.stdout}${r.stderr}`.trim() };
}

/**
 * Runs asks through the factory: `asks` is [{ id, ask, repo? }]; `real` runs
 * the stages as Claude Code calls (judge.mjs), which need `repo`. The desk's address
 * goes to `onDesk`; with `person` (item => option id, or null to leave it) the
 * run answers its own desk as its owner, which is how the tests stand in for
 * the people. Resolves to { code, result, dir }.
 */
export function runFactory(asks, opts = {}) {
  return runNetwork(FACTORY, 'ask', asks.map((payload) => ({ payload, replaces: payload.id })), opts);
}

const SIGNALS = ['SIGTERM', 'SIGINT', 'SIGHUP'];

export const QA = join(ROOT, 'factory', 'qa.network.json');
export const MARC = join(ROOT, 'factory', 'marckohlbrugge.network.json');

/** Runs issues through marckohlbrugge.network.json: each is { id, ask, from, repo?, assign? }, in at its `from` source. */
export function runMarc(issues, opts = {}) {
  return runNetwork(MARC, undefined, issues.map((payload) => ({ source: payload.from, payload, replaces: payload.id })), opts);
}

/** Runs QA sweeps: `sweeps` is [{ id, url, repo?, pages? }]. Resolves as runFactory does. */
export function runQa(sweeps, opts = {}) {
  return runNetwork(QA, 'tick', sweeps.map((sweep) => ({ payload: { sweep }, replaces: sweep.id })), opts);
}

/** One run of a network file: each input is { payload, replaces } at time 0, into `source`. */
//
// Every run writes its events to stream.jsonl as they happen (SPEC 9.1). With
// `announce` (a title) the run is also named in <runs>/current.json (runs/ by default), which
// agent-neuron-viz's ?attach follows (AGENT_NEURON_DEMOS=<this checkout>): the
// page draws the network when the run starts, plays the stream as it grows, and
// links the desk while a checkpoint waits.
//
// Every run also keeps a run.json in its folder: what it is about, its process, its
// desk while it goes and how it ended. The decision list reads those (runs.mjs).
export function runNetwork(file, source, inputs, { dir, person, real = false, announce, title = announce, signals = false, runs = join(ROOT, 'runs'), onDesk = () => {}, onLog = () => {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const inputsFile = join(dir, 'inputs.jsonl');
  writeFileSync(inputsFile, inputs.map((i) => JSON.stringify({ at: 0, source, ...i })).join('\n') + '\n');
  const resultFile = join(dir, 'result.json');
  const traceFile = join(dir, 'trace.json');
  const streamFile = join(dir, 'stream.jsonl');
  const manifest = announce && {
    demo: basename(file, '.network.json'),
    title: announce,
    network: file,
    stream: streamFile,
    trace: traceFile,
    started: Date.now(),
    ended: false,
    people: [],
  };
  const publish = () => manifest && writeManifest(runs, manifest);
  publish();
  const runFile = join(dir, 'run.json');
  const run = { ...readJson(runFile), id: inputs[0]?.payload.id ?? inputs[0]?.payload.sweep?.id, title: title ?? inputs[0]?.payload.ask ?? basename(file, '.network.json'), network: basename(file, '.network.json'), real, pid: process.pid, started: Date.now(), ended: false };
  writeJson(runFile, run);
  const child = spawn(engine(), ['run', file, '--inputs', inputsFile, '--trace', traceFile, '--stream', streamFile, '--result', resultFile], {
    cwd: dirname(file),
    stdio: ['ignore', 'ignore', 'pipe'],
    // AGENT_NEURON marks every stage's process (agent-kit's pre-push wall refuses a push to main from one).
    env: { ...process.env, AGENT_NEURON: '1', FACTORY_AGENT: real ? 'claude' : '' },
  });
  writeJson(runFile, Object.assign(run, { engine: child.pid }));
  // A run asked to stop stops its engine, which stops the stages, and only then ends.
  const pass = (signal) => child.kill(signal);
  if (signals) for (const s of SIGNALS) process.on(s, pass);
  let over = false;
  const answered = new Set();
  async function play(url) {
    while (!over) {
      const s = await desk(url, 'GET', '/state').catch(() => null);
      const item = s?.json?.items?.find((i) => i.status === 'waiting' && !answered.has(i.id));
      if (!item) {
        await new Promise((r) => setTimeout(r, 50));
        continue;
      }
      answered.add(item.id);
      const option = person(item);
      if (option) await desk(url, 'POST', '/answer', { item: item.id, kind: 'choose', option });
    }
  }
  readline.createInterface({ input: child.stderr }).on('line', (line) => {
    if (line.startsWith('desk: ')) {
      const url = line.slice(6).trim();
      if (manifest) {
        manifest.people.push({ id: 'owner', name: 'the desk', roles: ['owner'], url });
        publish();
      }
      writeJson(runFile, Object.assign(run, { desk: url }));
      onDesk(url);
      if (person) play(url);
    } else onLog(line);
  });
  return new Promise((done) =>
    child.on('close', (code) => {
      over = true;
      if (signals) for (const s of SIGNALS) process.off(s, pass);
      if (manifest) {
        Object.assign(manifest, { ended: true, code });
        publish();
      }
      const result = existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null;
      delete run.desk;
      writeJson(runFile, Object.assign(run, { ended: Date.now(), code, ...ending(result, code) }));
      done({ code, dir, result });
    }),
  );
}

/** runs/current.json, replaced in one rename so a reader never sees half of it. */
function writeManifest(runs, m) {
  mkdirSync(runs, { recursive: true });
  const tmp = join(runs, `.current.${process.pid}.json`);
  writeFileSync(tmp, JSON.stringify(m, null, 2));
  renameSync(tmp, join(runs, 'current.json'));
}

/** Every task's last payload in a result, by task id. */
export function tasks(result) {
  const out = {};
  for (const t of result?.traces ?? []) for (const a of t.answers) out[a.payload.id] = a.payload;
  return out;
}
