// The decision list: one page with every question that waits for a person, from
// every run on this machine, whoever started it. It holds nothing itself: it
// reads the runs' folders (runs.mjs) and passes an answer on to the desk of the
// run that asked, so the engine still checks it and records it.
//
// On 127.0.0.1 only, behind a token kept in runs/.decisions-token, so the
// address can be bookmarked. The texts come from issues and agents: the page
// shows them as text, never as HTML.
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { desk } from './desk.mjs';
import { ROOT } from './engine.mjs';
import { listRuns, readJson, withDesks } from './runs.mjs';

const RUNS = join(ROOT, 'runs');
const PAGE = join(dirname(fileURLToPath(import.meta.url)), 'decisions.html');
const strings = (v) => (Array.isArray(v) ? v.filter((s) => typeof s === 'string') : []);

/** Where the timer keeps what it took for this run, if it started it and its newest try is this one. */
function timer(runs, run) {
  const home = join(runs, 'watch', run.real ? 'real' : 'stand-in');
  return Object.values(readJson(join(home, 'taken.json')) ?? {}).some((t) => t.dir === run.dir) ? home : null;
}

/** The list: { decisions, look, working, done }, oldest question first. */
export async function decisions(runs = RUNS) {
  const all = await withDesks(runs);
  const brief = (r) => ({ run: r.name, id: r.id, title: r.title, real: r.real, started: r.started });
  const ended = (r) => ({ ...brief(r), status: r.status, outcome: r.outcome ?? 'stopped before it was done', detail: strings(r.detail), costUsd: r.costUsd, again: !!timer(runs, r) });
  return {
    decisions: all
      .flatMap((r) => r.waiting.map((i) => ({
        ...brief(r), item: i.id, question: i.title ?? i.neuron, notes: strings(i.notes), since: r.started + (i.t ?? 0), proposal: i.proposal,
        options: (Array.isArray(i.payload?.options) ? i.payload.options : []).map((o) => ({ id: String(o.id), label: String(o.label ?? o.id) })),
      })))
      .sort((a, b) => a.since - b.since),
    look: all.filter((r) => r.status === 'failed' || r.status === 'interrupted').map(ended),
    working: all.filter((r) => r.status === 'working' && !r.waiting.length).map((r) => ({ ...brief(r), pid: r.pid })),
    done: all.filter((r) => r.status === 'done').map(ended),
  };
}

/** What the page may ask for. Each names a run by its folder, which must be one of the runs. */
async function act(route, body, runs) {
  const run = listRuns(runs).find((r) => r.name === body?.run);
  if (!run) return [404, { error: 'no such run' }];
  if (route === '/answer') {
    if (run.status !== 'working' || !run.desk) return [409, { error: 'this run is not waiting any more' }];
    const { item, kind, option, text } = body;
    if (!['choose', 'edit', 'approve', 'no'].includes(kind)) return [400, { error: 'not an answer' }];
    const { status, json } = await desk(run.desk, 'POST', '/answer', { item, kind, ...(kind === 'choose' && { option }), ...(kind === 'edit' && { text }) });
    return [status, json];
  }
  if (run.status === 'working') return [409, { error: 'this run is still going' }];
  if (route === '/again') {
    const home = run.status !== 'done' && timer(runs, run);
    if (!home) return [409, { error: 'the timer did not start this run' }];
    mkdirSync(join(home, 'again'), { recursive: true });
    writeFileSync(join(home, 'again', run.id), '');
  }
  writeFileSync(join(run.dir, 'cleared'), '');
  return [200, { ok: true }];
}

function token(runs) {
  const file = join(runs, '.decisions-token');
  mkdirSync(runs, { recursive: true });
  if (!existsSync(file)) writeFileSync(file, randomBytes(24).toString('hex'), { mode: 0o600 });
  return readFileSync(file, 'utf8').trim();
}

/** Opens the page. Resolves to { url, close }. */
export function decisionsPage({ port = 4790, runs = RUNS } = {}) {
  const key = token(runs);
  const server = http.createServer(async (req, res) => {
    const reply = (status, json) => res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(json));
    try {
      const at = server.address().port;
      // Another site's page can reach 127.0.0.1 under a name of its own; it can't send this host, nor the token.
      if (![`127.0.0.1:${at}`, `localhost:${at}`].includes(req.headers.host)) return reply(403, { error: 'wrong host' });
      const route = req.url.split('?')[0];
      if (req.method === 'GET' && route === '/') {
        const nonce = randomBytes(16).toString('base64');
        return res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff',
          'content-security-policy': `default-src 'none'; connect-src 'self'; style-src 'nonce-${nonce}'; script-src 'nonce-${nonce}'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
        }).end(readFileSync(PAGE, 'utf8').replaceAll('{{nonce}}', nonce));
      }
      if (req.headers['x-token'] !== key) return reply(403, { error: 'open the address the terminal printed: it carries the key' });
      if (req.method === 'GET' && route === '/state') return reply(200, await decisions(runs));
      if (req.method === 'POST' && ['/answer', '/again', '/clear'].includes(route)) {
        let raw = '';
        for await (const c of req) if ((raw += c).length > 1e5) return reply(413, { error: 'too long' });
        return reply(...(await act(route, JSON.parse(raw), runs)));
      }
      return reply(404, { error: 'not here' });
    } catch (e) {
      return reply(500, { error: e.message });
    }
  });
  return new Promise((done, fail) => {
    server.once('error', (e) => fail(e.code === 'EADDRINUSE' ? new Error(`port ${port} is in use: the decision list may be open already (or pass --port)`) : e));
    server.listen(port, '127.0.0.1', () => done({ url: `http://127.0.0.1:${server.address().port}/?token=${key}`, close: () => server.close() }));
  });
}

/** The list in the terminal. */
export async function printDecisions(runs = RUNS, say = console.log) {
  // Texts from issues and agents: no control characters, so none can move the cursor or recolour the terminal.
  const plain = (s) => String(s).replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ');
  const l = await decisions(runs);
  say(`${l.decisions.length} waiting for you, ${l.look.length} to look at, ${l.working.length} working, ${l.done.length} done`);
  for (const d of l.decisions) say(`\n? ${plain(d.question)}  (${plain(d.title)})\n${d.notes.map((n) => `    ${plain(n)}`).join('\n')}\n    ${d.options.map((o) => plain(o.label)).join(' | ')}`);
  for (const r of l.look) say(`\n! ${plain(r.title)}: ${plain(r.outcome)}`);
}
