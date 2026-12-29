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
              ├▶ implement (composed: tests ▶ build ▶ verify) ─▶ after-implement ─┬▶ review
              │                                                                 ├▶ security
              │                                                                 └▶ finish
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
| A human checkpoint | The stage sends the task to a `human` neuron (`ask-<stage>`) and to a gate (`gate-<stage>`, `threshold: 2`). The gate joins the held task with the person's choice and routes it. `within` is a day, because a person may take one (decision 0024). When `triage` finds several ways to build the change, each gets a button, and the one pressed rides on as `way` |
| A light model in a separate read-only worker for research | `research` runs with read-only tools at low effort, in a Claude Code call of its own. A leaf: its report is the run's result |
| Subagents inside a stage | `implement` is a composed neuron ([`implement.network.json`](factory/implement.network.json)): tests, build, then verify end to end. Whatever swarm builds the change stays sealed inside it |
| Skip review when the change is obvious | `after-implement` reads the diff and may send it straight to `finish`; the task's `log` says why. Review is the default, and a rebuild after a review or a security finding is always reviewed |
| A security pass on sensitive surfaces | `after-implement` sends a diff that touches auth, sessions, secrets, permissions or payments to `security`, which can escalate to a person with proposed changes |
| The builder cannot weaken what judges it | `tests` writes the tests first, in a session of its own. The factory runs them, sees them fail and locks them, with every test the repository had. `build` ends the task if it changes one. After each build the factory runs them again ([`factory/lock.mjs`](factory/lock.mjs)) |
| The agent verifies its own build | `verify` runs the repository's tests and checks the spec's acceptance checks; a failed verify builds again, at most three times (a security fix a person accepts may add one more). A task's worktree gets its npm dependencies before anything is written in it; when they can't be installed, or a check can't run because of the setup and not the change, the task stops and says why |
| A QA agent graph on a cron | [`factory/qa.network.json`](factory/qa.network.json): plan the pages, check each, file an issue per bug (below) |
| Token cost against quality | `budget` and `cost`: every trace has a pool of calls, and the trace records what each stage spent |
| Loops (review sends work back) | Cycles, bounded by `maxHops`. A review that still objects after the third build ends as `not ready`: the branch stays on this machine, no pull request is opened, and the decision list puts it under "Look at these" with the findings |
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
  read-only `git`, and every shell command they run is checked first
  ([`factory/read-only.mjs`](factory/read-only.mjs)); `tests` and `build` may edit, run the tests and commit; nothing may
  push. The model, effort and spending cap per call are in
  [`factory/models.json`](factory/models.json), with `stallMs`, how long a call
  may write nothing before it is stopped: 11 minutes, because one shell command may run
  silently for 10, and 3 for the short read-only stages. Models: Claude Haiku 5.5 for
  `start`, `research` and `after-implement`, and Claude Opus 5.5 for the rest.

The task rides in the payload:

```json
{ "id": "T-5", "ask": "Make onboarding better for new teams", "repo": "/path/to/checkout",
  "route": ["start", "triage", "gate-triage:spec", "spec"], "log": ["start: ...", "triage: ..."],
  "sessions": { "start": "…", "spec": "…" }, "costUsd": 0.61 }
```

- `route` is the path so far, so the result says how each task went.
- `costUsd` adds up what the Claude Code calls cost. `totals` is what Claude Code
  says each session cost, which counts the session it was forked from as well.
- `sessions` holds each stage's Claude Code session. `build` resumes the
  spec's session (or its own last attempt) as a fork, so it starts with the
  plan already in context. `review` and `security` deliberately start fresh,
  so they read the change with fresh eyes.
- A session's id is chosen before its first try. A call that stalls or dies is
  tried once more in the same session, so it goes on from the work it did;
  `retried` then says why. The spending cap holds for each try.

The first stage that writes (`tests`, or `build` for a low-risk change) makes the
task's own worktree and branch (`work/feat-factory-<id>`, branch `feat/factory-<id>`). `finish` stops at a
branch ready on this machine. With `FACTORY_OPEN_PR=1` it also pushes the
branch and opens a draft pull request. Merging is never the factory's.

Every verdict is about one commit, the payload's `commit`. A build that leaves anything
uncommitted is built again, `verified.commit` and `reviewed` name what was checked, and
`finish` stops if the branch has moved since. The pushed branch is exactly that commit.

What the test lock does not do:

- It sees that the new tests fail before the code, not that they fail for the right
  reason or check enough. `verify` and `review` judge that.
- A low-risk change (as `start` judged it) or one no program can test gets no new
  tests and no lock. The `log` says so.
- `tests`, `build` and `verify` share the hour a composed call may take. A change that
  needs longer ends as `unknown`: split it.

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

A repository that is not an npm project says how it is tested in a `factory.json` at its root, which only a person may change:
`{ "test": "make test", "setup": "make deps", "run": ["make"], "locked": ["Makefile"] }`. Its fields are explained in
[`factory/project.mjs`](factory/project.mjs).

Each run writes its inputs, trace and result under `runs/`. The `ENGINE` file
pins the agent-neuron commit this repo was last proven against. `npm run pin`
moves it.

## The timer and the decision list

`npm run ask` waits to be told. The timer finds the work itself, and the decision
list puts every question that is yours on one page:

```sh
npm run watch -- --repo ../some-app --real     # looks every minute, and opens the decision list
npm run decisions                              # the list alone; -- --list prints it
```

Put the label `factory` on an issue or a pull request and the next look starts a
run for it: an issue goes in at `start` like any ask, a pull request gets a
review. Each is started once.

- **The label is the permission, and it has to be yours.** An issue's text goes to an agent
  that writes code, and on a public repository anyone can write an issue. Only a label set by the account
  `gh` is signed in as counts: not a teammate's, a bot's, or one an issue template sets. If an issue's title or
  text changed after the label was set, it isn't started: read it, then set the label again. A pull request always goes
  to `review`, which has no tools for editing.
- **Limits.** At most `--at-once` runs work at a time (2) and `--per-day` start in 24
  hours (10). What is over waits on GitHub. A run that waits for a person takes no
  place, so an answer can bring the number working above the limit for a while.
- **Each run is a process of its own**, so the timer can be stopped and started
  without losing a run or a question. To stop a run, `kill` the process the list
  names: its engine and stages stop with it. Its log is `log.txt` in its folder.
- **Nothing is tried again by itself.** A run that failed or was cut off is listed under
  "Look at these", with a button to start it again, on a branch of its own. A change
  the review still objects to is listed there as well, without that button.
- **The list** shows the runs started by hand too. An answer goes to the desk of the
  run that asked, which checks and records it. The page is on 127.0.0.1 only,
  behind a key in `runs/.decisions-token`, so its address can be bookmarked.
- **Without `--real`** the runs are stand-ins. What they did is kept apart, so the first
  real timer starts those issues again.
- **`FACTORY_OPEN_PR=1`** works as it does for `ask`. Without it a finished change is a branch on this machine.

A question nobody answers within a day ends its run. A computer that sleeps runs
nothing: on a Mac, `caffeinate -i npm run watch -- ...` keeps it awake while the lid is
open. `--once` looks one time and exits, for cron or launchd.

## The QA graph

Apart from the factory, a second network checks the running app on a schedule
and files what it finds ([`factory/qa.network.json`](factory/qa.network.json)):

```
tick ─▶ plan ══▶ check ══▶ file          (══▶: `each`, one signal per item)
```

- **`plan`** lists the pages to check: the sweep's own `pages`, or the app's
  routes as Claude reads them. Each page goes on as a signal of its own.
- **`check`** visits one page (`curl` and the source that renders it) and
  answers its bugs, one signal each. A page that works is quiet. It checks
  three pages at a time (`maxInflight`) and retries a failed check once.
- **`file`** opens one GitHub issue per bug. The issue carries a fingerprint
  of the page and the bug's cause in the source (`file:line`; its title when
  no cause was found), and an open issue with the same fingerprint
  is not filed again. Issues are filed one at a time, so two checks that find
  the same bug file it once. Filing is opt-in (`QA_FILE_ISSUES=1` with
  `--real`); otherwise the sweep prints what it would file.

```sh
npm run qa -- --url http://127.0.0.1:3000 --pages /,/broken      # stand-ins
npm run qa -- --url http://127.0.0.1:3000 --repo ../some-app --real
```

### On a schedule

A sweep is one command, so any scheduler can wake it. With cron, every
weekday at 7:00, against an app already running on port 3000:

```
0 7 * * 1-5  cd ~/projects/agent-neuron-factory && QA_FILE_ISSUES=1 npm run qa -- --url http://127.0.0.1:3000 --repo ../some-app --real >> runs/qa.log 2>&1
```

On macOS a launchd agent does the same with `StartCalendarInterval`. Either
way the PATH has to reach `node`, `neuron-engine`, `claude` and `gh`.

## Watch a run

[agent-neuron-viz](https://github.com/overfocus/agent-neuron-viz) can follow
the factory's runs as they happen. Every `npm run ask` and `npm run qa` writes
its events to `stream.jsonl` in its run folder as they land, and names the run
in `runs/current.json`, the manifest the viewer's attach mode reads. Start the
viewer pointed at this checkout:

```sh
# in agent-neuron-viz
AGENT_NEURON_DEMOS=../agent-neuron-factory NEURON_ENGINE=$(command -v neuron-engine) npm run dev
# open http://localhost:5180/?attach, then run an ask or a sweep here
```

The page draws the network when a run starts and plays the events as they
come. A checkpoint's human neuron breathes while it waits, and the panel links
the desk, where you answer. When the run ends, the page replays the whole
trace. The viewer's own Run button can't run the factory, because the engine's
MCP tools refuse networks with a human neuron, so runs go through the command
line and the viewer watches them.

## A second factory: marckohlbrugge

`factory/marckohlbrugge.network.json` is a separate network, unrelated to
`factory.network.json`. It follows the layout of a diagram Marc Köhlbrugge
posted of his own software factory
([the post](https://x.com/marckohlbrugge/status/2128590853317026109)). Its
stages are in `factory/marckohlbrugge.mjs`. By default they're stand-ins, and
markers in an issue's text choose the route (listed at the top of that file).
With `--real`, five stages ask Claude Code (`claude -p`, through the shared
`factory/claude.mjs`), with their prompts in `factory/prompts/marckohlbrugge/`
and their models in `factory/marckohlbrugge.models.json`:

| Stage | Claude Code decides | Model | Tools |
|---|---|---|---|
| `triage` | accept or decline, a duplicate's number, labels | Haiku | read the repo, `gh issue list/view` |
| `claude-code-session` | does the work and commits, or asks you one question; the handoff; a correction for the lessons | Opus, high effort | edit and commit in the issue's worktree, run tests |
| `pull-request` | the review pass: green, or changes with findings | Opus, high effort | read, run tests |
| `ship-policy` | in scope or not; whether it touches billing, auth, email to users or data loss | Opus | read |
| `check-issue` | the dated follow-up and when it's due | Haiku | read |

The rest is code: `agent-pickup` makes the worktree (`work/`, branch
`feat/marc-<id>`), `lessons` appends to `runs/lessons.md` (or
`FACTORY_LESSONS`), and the gate joins your answer. Merging takes three things:
a green review, the change staying in scope, and nothing sensitive in it.
Anything else becomes an ask for you. A yes ships the work as it is, without
another session. An answer to a blocked session resumes that same session
(`--resume`, as a fork).

```sh
npm run marc -- "Fix the crash on the invoice page" --from sentry --repo ../some-app --real
```

Effects stay off until you turn them on. `FACTORY_OPEN_PR=1` lets
`pull-request` push the branch and open a draft PR. `FACTORY_SHIP=1` lets
`production` mark it ready and merge it, and a merge to main is a production
deploy. Without them, a run ends at `bridge` with "ready to merge, not merged".
A follow-up check due later (usually in 24 hours) is written into the result
but not run, because the engine has no clock.

| In the diagram | In the network |
|---|---|
| Where work comes from: Sentry, report forms, customers, agents, you | five `source` neurons, all linked to `triage` |
| Triage (decline / accept), Canceled | `triage` hands to `backlog` or `canceled` |
| Backlog and Todo; 6 months untouched | `backlog` hands to `handed-to-bridge` once the issue is assigned, to `canceled` when stale, and otherwise forwards nothing (`to: []`) |
| Handed to Bridge, agent-pickup (every minute), Claude Code session | three stages in a row; what a session reads is described on `claude-code-session` |
| Lessons and project facts (corrections) | `lessons`, a leaf the session sends a correction to |
| Pull request, Ship policy (merge / needs your yes), Production, Bridge | stages in a row; `bridge` is the leaf where a shipped issue ends |
| Check: issue, "when its date arrives" | `check-issue` hands a due follow-up back to `handed-to-bridge`. The engine has no clock, so a check not yet due forwards nothing |
| Your part: an ask for you, waiting on you, you answer, work resumes | `ask-for-you` sends the ask to `you-answer` (a `human` neuron, on the desk) and to `waiting-on-you`, a gate with threshold 2 that joins the held work with your answer. Answer or yes resumes at `agent-pickup`; close cancels |

The diagram's dashed "you decide what comes next" line runs from Bridge back to
You. It isn't a link here, because a source can't receive. Your next idea comes
in as a new input at `you`.

## Next

1. **A task board.** `triage` opens and updates a GitHub issue per task.
2. **Checking in a browser.** `verify` and the QA `check` read pages with `curl`
   and read the source. Clicking through a running app needs a browser the
   headless call can drive.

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
