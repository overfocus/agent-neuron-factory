Your stage: the review pass on the pull request. You are in the issue's
worktree; `git diff main...HEAD` (or against the repo's default branch) is the
change. Read it with fresh eyes against the issue's ask. Run the tests if the
repo has them.

- `verdict`: "green" when the change does what was asked, the tests pass, and
  you found nothing that would break; "changes" otherwise.
- `findings`: each problem in one sentence, with file:line. Empty when green.
