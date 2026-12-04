#!/usr/bin/env node
// One stage of the factory as a level 1 neuron (agent-neuron SPEC 3.2):
// `node stage.mjs <stage>`. It speaks the protocol and nothing else; what the
// stage decides is stages.mjs's. A stage answers { payload, to }: `to` names
// the stage it hands the task to, and must be one of its links.
import readline from 'node:readline';
import { decide } from './stages.mjs';

const stage = process.argv[2];
const send = (m) => process.stdout.write(`${JSON.stringify(m)}\n`);

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  const m = JSON.parse(line);
  if (m.type === 'hello') return send({ v: 1, type: 'ready', maxInflight: 8 });
  if (m.type === 'ping') return send({ type: 'pong', n: m.n });
  if (m.type === 'cancel') return send({ type: 'quiet', re: m.re });
  if (m.type !== 'signal') return;
  Promise.resolve()
    .then(() => decide(stage, m.payload, m.inputs))
    .then((out) => send(out ? { type: 'answer', re: m.re, payload: out.payload, ...(out.to && { to: out.to }) } : { type: 'quiet', re: m.re }))
    .catch((e) => send({ type: 'error', re: m.re, message: String(e?.message ?? e) }));
}).on('close', () => process.exit(0));
