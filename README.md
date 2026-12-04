# agent-neuron-factory

A software factory as one [agent-neuron](https://github.com/overfocus/agent-neuron)
network file. The stages of the work (research, triage, design, spec,
implement, security, review) are neurons. The transitions between them are
links. The points where a decision is a person's are `human` neurons on the
engine's desk.

The layout follows a team's public description of its own agent pipeline
(Warp's "software factory", defined in a `factory.yaml` and drawn as a state
diagram). This repo asks what that looks like when the pipeline is an
agent-neuron network, so the engine holds the rules and every run leaves a
trace.

```
ask ─▶ start ─┬▶ research                                   (a report: the result)
              ├▶ triage ─▶ desk ─▶ gate ─▶ design | spec | implement | finish
              ├▶ design ─▶ desk ─▶ gate ─▶ spec | design | finish
              ├▶ spec ──▶ desk ─▶ gate ─▶ implement | spec | finish
              ├▶ implement (composed: build ▶ verify) ─▶ after-implement ─┬▶ review
              │                                                         ├▶ security
              │                                                         └▶ finish
              │   security ─▶ review | desk ─▶ gate ─▶ implement | review | finish
              │   review ───▶ implement | finish
              └▶ review (a pull request) ─▶ finish
finish: opens the pull request and stops; merging stays a person's call
```

## How the pipeline maps onto the engine

| The pipeline | Here |
|---|---|
| `factory.yaml` | [`factory/factory.network.json`](factory/factory.network.json), checked by `neuron-engine check` |
| A stage | A `serve` neuron: `node stage.mjs <stage>` |
| "The agent declares its transition" | The stage's reply names `to` (SPEC 3.2). The engine refuses a `to` that is not one of the stage's links, so a stage can only hand on along a transition the file declares |
| `start` routes the ask | `start` names one of `research`, `triage`, `design`, `spec`, `implement`, `review` |
| A human checkpoint | The stage sends the task to a `human` neuron (`ask-<stage>`) and to a gate (`gate-<stage>`, `threshold: 2`). The gate joins the held task with the person's choice and routes it. `within` is a day, because a person may take one (decision 0024) |
| A light model in a separate read-only worker for research | `research` declares `may: { read }` only. A leaf: its report is the run's result |
| Subagents inside a stage | `implement` is a composed neuron ([`implement.network.json`](factory/implement.network.json)): build, then verify end to end. Whatever swarm builds the change stays sealed inside it |
| Skip review when the change is obvious | `after-implement` sends a low-risk change straight to `finish`, and the task's `log` says so. Review is the default |
| A security pass on sensitive surfaces | `after-implement` sends a change that touches auth, sessions, secrets or payments to `security`, which can escalate to a person with proposed changes |
| Token cost against quality | `budget` and `cost`: every trace has a pool of calls, and the trace records what each stage spent |
| Loops (review sends work back) | Cycles, bounded by `maxHops` |
| Writing code is a side effect | `implement`, `build` and `finish` are `effect: true`, so a crash after they start is `unknown`, never a false failure |

## The stages are stand-ins

[`factory/stages.mjs`](factory/stages.mjs) decides by plain rules over the
words of the ask, so a run is the same every time and every route can be
tested. A real stage replaces one function there and keeps its contract:
take the task, return `{ payload, to }`. The task rides in the payload:

```json
{ "id": "T-5", "ask": "Make onboarding better for new teams", "route": ["start", "triage", "gate-triage:spec", "spec"], "log": [] }
```

`route` is the path so far, so the result says how each task went.

## Run it

You need Node 22 and `neuron-engine` on your PATH. Install it from a checkout of
agent-neuron with `cargo install --path rust-engine --locked`, or set
`NEURON_ENGINE`.

```sh
npm run check                                   # both files checked, every route run on the engine
npm run ask -- "Fix the typo in the footer copy"
npm run ask -- "Mock up a settings page"        # prints the desk's address: choose there
```

Each run writes its inputs, trace and result under `runs/`. The `ENGINE` file
pins the agent-neuron commit this repo was last proven against. `npm run pin`
moves it.

## Next

1. **Real stages.** Each stage calls `claude -p` with that stage's prompt: Haiku
   for `start` and `research`, a larger model for `implement` and `review`.
   The payload carries `{ branch, worktree, session }` so a later stage resumes
   the earlier context instead of starting cold.
2. **The QA graph.** A second file, `qa.network.json`, fed on a schedule:
   `each` over the app's pages, a browser check per page, and an issue filed
   for what it finds.
3. **A task board.** `triage` opens and updates a GitHub issue per task.

## Found so far, for the engine

- A level 0 (`run`) neuron cannot name `to`. A stage that chooses its next
  stage must be `serve`.
- A composed neuron's reply cannot name `to` either. `after-implement` exists
  only to route what `implement` built.
- A person's *No* on the desk is quiet. The gate then holds the task until
  `within` runs out, up to a day. Every checkpoint here offers *Stop* as a
  choice, so a person can end a task without that wait.
