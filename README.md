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
| A light model in a separate read-only worker for research | `research` runs with read-only tools at low effort, in a Claude Code call of its own. A leaf: its report is the run's result |
| Subagents inside a stage | `implement` is a composed neuron ([`implement.network.json`](factory/implement.network.json)): build, then verify end to end. Whatever swarm builds the change stays sealed inside it |
| Skip review when the change is obvious | `after-implement` reads the diff and may send it straight to `finish`; the task's `log` says why. Review is the default, and a rebuild after a review or a security finding is always reviewed |
| A security pass on sensitive surfaces | `after-implement` sends a diff that touches auth, sessions, secrets, permissions or payments to `security`, which can escalate to a person with proposed changes |
| The agent verifies its own build | `verify` runs the repository's tests and checks the spec's acceptance checks; a failed verify builds again, at most three times |
| Token cost against quality | `budget` and `cost`: every trace has a pool of calls, and the trace records what each stage spent |
| Loops (review sends work back) | Cycles, bounded by `maxHops` |
| Writing code is a side effect | `implement`, `build` and `finish` are `effect: true`, so a crash after they start is `unknown`, never a false failure |

## Stages: stand-ins or Claude Code

Every stage does two things: it asks for a judgement
([`factory/judge.mjs`](factory/judge.mjs)), and it turns that judgement into a
route ([`factory/stages.mjs`](factory/stages.mjs)). The routes are the same
whoever judged. The judgement comes from one of two places:

- **Stand-ins** (the default) are plain rules over the words of the ask. They
  are free, they give the same result on every run, and the tests use them.
- **Claude Code** (`--real`, which sets `FACTORY_AGENT=claude`): each stage is
  one `claude -p` call. It gets the stage's prompt
  ([`factory/prompts/`](factory/prompts)), the tools that stage may use, and
  a JSON schema for its answer. Read-only stages get `Read`, `Grep` and
  read-only `git`; `build` may edit, run the tests and commit; nothing may
  push. The model, effort and spending cap per call are in
  [`factory/models.json`](factory/models.json).

The task rides in the payload:

```json
{ "id": "T-5", "ask": "Make onboarding better for new teams", "repo": "/path/to/checkout",
  "route": ["start", "triage", "gate-triage:spec", "spec"], "log": ["start: ...", "triage: ..."],
  "sessions": { "start": "…", "spec": "…" }, "costUsd": 0.61 }
```

- `route` is the path so far, so the result says how each task went.
- `costUsd` adds up what the Claude Code calls cost.
- `sessions` holds each stage's Claude Code session. `build` resumes the
  spec's session (or its own last attempt) as a fork, so it starts with the
  plan already in context. `review` and `security` deliberately start fresh,
  so they read the change with fresh eyes.

The first `build` makes the task's own worktree and branch
(`work/feat-factory-<id>`, branch `feat/factory-<id>`). `finish` stops at a
branch ready on this machine. With `FACTORY_OPEN_PR=1` it also pushes the
branch and opens a draft pull request. Merging is never the factory's.

## Run it

You need Node 22 and `neuron-engine` on your PATH. Install it from a checkout of
agent-neuron with `cargo install --path rust-engine --locked`, or set
`NEURON_ENGINE`. Real stages also need Claude Code (`claude`) on the PATH,
signed in.

```sh
npm run check                                   # both files checked, every route run on the stand-ins
npm run ask -- "Fix the typo in the footer copy"
npm run ask -- "Mock up a settings page"        # prints the desk's address: choose there
npm run ask -- "Fix the typo in the README" --repo ../some-checkout --real
```

Each run writes its inputs, trace and result under `runs/`. The `ENGINE` file
pins the agent-neuron commit this repo was last proven against. `npm run pin`
moves it.

## Next

1. **The QA graph.** A second file, `qa.network.json`, fed on a schedule:
   `each` over the app's pages, a browser check per page, and an issue filed
   for what it finds.
2. **A task board.** `triage` opens and updates a GitHub issue per task.
3. **Checking in a browser.** `verify` runs the tests and reads the diff. Clicking
   through a running app needs a browser the headless call can drive.

## Found so far, for the engine

- A level 0 (`run`) neuron cannot name `to`. A stage that chooses its next
  stage must be `serve`.
- A composed neuron's reply cannot name `to` either. `after-implement` exists
  only to route what `implement` built.
- A person's *No* on the desk is quiet. The gate then holds the task until
  `within` runs out, up to a day. Every checkpoint here offers *Stop* as a
  choice, so a person can end a task without that wait.
- `may` takes literal paths, so a real stage's reads of the target repository
  (a path that comes in the ask) cannot be declared. The files declare the
  model's host and `../work`, and real runs are not confined (`--confine`)
  yet.
