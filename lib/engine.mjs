// The one way this repo calls the agent-neuron engine. It holds no engine:
// the binary is NEURON_ENGINE, or `neuron-engine` on PATH (`cargo install
// --path rust-engine --locked` in agent-neuron), or the release build in a
// sibling ../agent-neuron checkout. ENGINE names the agent-neuron commit this
// repo was last proven against; a different engine is a warning, not a refusal.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { delimiter, dirname, join, resolve } from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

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

function desk(url, method, route, body) {
  const u = new URL(url);
  const text = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((done, fail) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port: u.port,
        path: route,
        method,
        headers: {
          host: `127.0.0.1:${u.port}`,
          'x-desk-token': u.searchParams.get('token') ?? '',
          connection: 'close',
          ...(text !== undefined && { origin: `http://127.0.0.1:${u.port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(text) }),
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (raw += c));
        res.on('end', () => done({ status: res.statusCode, json: raw ? JSON.parse(raw) : null }));
      },
    );
    req.on('error', fail);
    if (text !== undefined) req.write(text);
    req.end();
  });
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

export const QA = join(ROOT, 'factory', 'qa.network.json');

/** Runs QA sweeps: `sweeps` is [{ id, url, repo?, pages? }]. Resolves as runFactory does. */
export function runQa(sweeps, opts = {}) {
  return runNetwork(QA, 'tick', sweeps.map((sweep) => ({ payload: { sweep }, replaces: sweep.id })), opts);
}

/** One run of a network file: each input is { payload, replaces } at time 0, into `source`. */
export function runNetwork(file, source, inputs, { dir, person, real = false, onDesk = () => {}, onLog = () => {} } = {}) {
  mkdirSync(dir, { recursive: true });
  const inputsFile = join(dir, 'inputs.jsonl');
  writeFileSync(inputsFile, inputs.map((i) => JSON.stringify({ at: 0, source, ...i })).join('\n') + '\n');
  const resultFile = join(dir, 'result.json');
  const child = spawn(engine(), ['run', file, '--inputs', inputsFile, '--trace', join(dir, 'trace.json'), '--result', resultFile], {
    cwd: dirname(file),
    stdio: ['ignore', 'ignore', 'pipe'],
    // AGENT_NEURON marks every stage's process (agent-kit's pre-push wall refuses a push to main from one).
    env: { ...process.env, AGENT_NEURON: '1', FACTORY_AGENT: real ? 'claude' : '' },
  });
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
      onDesk(url);
      if (person) play(url);
    } else onLog(line);
  });
  return new Promise((done) =>
    child.on('close', (code) => {
      over = true;
      done({ code, dir, result: existsSync(resultFile) ? JSON.parse(readFileSync(resultFile, 'utf8')) : null });
    }),
  );
}

/** Every task's last payload in a result, by task id. */
export function tasks(result) {
  const out = {};
  for (const t of result?.traces ?? []) for (const a of t.answers) out[a.payload.id] = a.payload;
  return out;
}
