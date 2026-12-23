// The level 1 protocol (agent-neuron SPEC 3.2) for both factories' stages:
// serve(decide) answers each signal with what `decide(payload, inputs)` says,
// { payload, to? }, or quiet when it says nothing.
//
// Every call has an AbortSignal, `stopping()`, that aborts when the engine
// cancels the call or goes away. claude.mjs stops its process on it. A
// cancelled call is answered only once it has settled, so the engine frees the
// slot when the work is over and not while a coder is still editing and spending.
import { AsyncLocalStorage } from 'node:async_hooks';
import readline from 'node:readline';

const call = new AsyncLocalStorage();

/** The AbortSignal of the call this code runs in; undefined outside serve(). */
export const stopping = () => call.getStore();

export function serve(decide) {
  const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);
  const open = new Map(); // re -> { stop, done }

  async function answer(m, signal) {
    let reply;
    try {
      const out = await decide(m.payload, m.inputs);
      reply = out ? { type: 'answer', re: m.re, payload: out.payload, ...(out.to && { to: out.to }) } : { type: 'quiet', re: m.re };
    } catch (e) {
      reply = { type: 'error', re: m.re, message: String(e?.message ?? e) };
    }
    open.delete(m.re);
    send(signal.aborted ? { type: 'quiet', re: m.re } : reply);
  }

  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    if (!line.trim()) return;
    const m = JSON.parse(line);
    if (m.type === 'hello') return send({ v: 1, type: 'ready', maxInflight: 8 });
    if (m.type === 'ping') return send({ type: 'pong', n: m.n });
    if (m.type === 'cancel') return open.get(m.re)?.stop.abort();
    if (m.type !== 'signal') return;
    const stop = new AbortController();
    const entry = { stop };
    open.set(m.re, entry);
    entry.done = call.run(stop.signal, () => answer(m, stop.signal));
  }).on('close', async () => {
    const left = [...open.values()];
    for (const { stop } of left) stop.abort();
    await Promise.all(left.map(({ done }) => done));
    process.exit(0);
  });
}
