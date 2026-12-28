# agent-neuron-factory

A software factory as an agent-neuron network. Read [README.md](README.md) for
the layout and how the pipeline maps onto the engine.

- Run `npm run check` before you finish. It needs `neuron-engine` (see README).
- The network files in `factory/` are the factory's definition. A change to a
  route changes the file, `stages.mjs` and the test that pins the route,
  together.
- This repo holds no engine. An engine change goes to agent-neuron first.
  After it merges, reinstall the binary, run `npm run check`, then `npm run pin`.
- Use made-up data in asks, tests and examples: no real names, emails, paths
  or customers.
- The timer (`lib/watch.mjs`) starts only what a person labelled, and nothing twice by itself. A run writes its own
  `run.json`; the decision list (`lib/decisions.mjs`) only reads those and passes answers to the run's desk.
- Never merge to `main` from a run of the factory: `finish` stops at the pull
  request.
