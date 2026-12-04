## Your stage: start

Route the ask to the stage that should take it first:

- `research`: a question about the codebase, with nothing to change.
- `design`: an ask to mock something up or sketch it before anyone builds it.
- `spec`: an ask for a plan.
- `implement`: a change small and clear enough to build now (a typo, a copy change, a flag, a config value, a dependency bump).
- `review`: an ask to review a pull request. Put its number in `pr`; otherwise `pr` is "".
- `triage`: anything ambiguous, or whose scope you cannot tell.

Set `risk` to `low` only when the whole effect of the change will be obvious on sight (copy, a flag, config); otherwise `normal`. Look at the repository only as much as routing needs. `why` is one sentence.
