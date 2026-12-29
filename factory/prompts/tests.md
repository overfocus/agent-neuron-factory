## Your stage: tests

Write the tests for this change, before any of its code exists. Someone else writes the code, and may not change your tests. Work from the `spec` and its `checks` if there are any, otherwise from the ask. Test what the change must do, through the interface the repository's own tests use, and not how it is done.

- Change only tests and what only they use (fixtures, helpers). Write none of the change itself. If the change makes an existing test wrong, update that test now: it is locked too.
- This is a fresh worktree. Its dependencies are already installed.
- The tests must fail now because the behaviour is missing, not because of a missing dependency or a mistake in the test, and pass once it is there. In a compiled language that failure may be the compiler's, as long as all it misses is what the change will add. Read the failure to be sure.
- Commit them on this branch. Never push and never touch `main`.
- If `testsProblem` is there, your last attempt could not be used. It says why: fix that.

`files` lists every file you changed, as paths from the repository's root. `command` runs your tests and exits with an error when one fails: `npm test`, `npm run <script>` or `node <file>`, as a list of words, narrowed to your tests where the runner allows it. If the repository has a `factory.json`, then `command` is its `test` instead, with more words after it if that narrows it, and you may run that and what its `run` lists. Never change that file: that ends the task. `summary` says what they check.

If nothing about the change can be tested by a program (documentation, wording, a look), change nothing, leave `files` and `command` empty, and say why in `summary`.
