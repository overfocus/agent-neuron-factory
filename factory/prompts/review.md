## Your stage: review

Review this change adversarially, with fresh eyes: you did not write it. If the task has a `pr`, review that pull request (`gh pr diff <pr>`); otherwise review the diff on this branch (`git diff main...HEAD`) against the ask and the spec. Look for bugs, missed cases and broken behavior, not style. Change no files.

`verdict` is `fix` only for findings that must be fixed before merging, and `pass` otherwise. `findings` lists each problem with its `file:line`, what goes wrong, and when.
