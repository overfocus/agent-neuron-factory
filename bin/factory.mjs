#!/usr/bin/env node
// npm run ask -- "<the ask>" [--id T-1]   runs one ask through the factory; a checkpoint opens the desk (its address is printed)
// npm run pin                           writes the engine's commit to ENGINE
import { join } from 'node:path';
import { pin, ROOT, runFactory, tasks, warnOnMismatch } from '../lib/engine.mjs';

const [cmd, ...rest] = process.argv.slice(2);

if (cmd === 'pin') {
  console.error(`ENGINE = ${pin()}`);
} else if (cmd === 'ask') {
  const at = rest.indexOf('--id');
  const id = at >= 0 ? rest.splice(at, 2)[1] : `T-${Date.now().toString(36)}`;
  const ask = rest.join(' ').trim();
  if (!ask) {
    console.error('usage: npm run ask -- "<the ask>" [--id T-1]');
    process.exit(2);
  }
  warnOnMismatch();
  const dir = join(ROOT, 'runs', `${new Date().toISOString().replace(/[:.]/g, '-')}-${id}`);
  const { code, result } = await runFactory([{ id, ask }], {
    dir,
    onDesk: (url) => console.error(`a person is needed: ${url}`),
    onLog: (line) => console.error(line),
  });
  const task = tasks(result)[id];
  console.log(JSON.stringify(task ?? result, null, 2));
  console.error(`trace and result: ${dir}`);
  process.exit(code ?? 1);
} else {
  console.error('usage: node bin/factory.mjs ask "<the ask>" | pin');
  process.exit(2);
}
