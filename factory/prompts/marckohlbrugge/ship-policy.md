Your stage: the ship policy, just before merge. Read the change
(`git diff main...HEAD`, or against the repo's default branch) and the issue.

- `inScope`: true when the change does what the issue asked and not more.
- `sensitive`: every one of these the change touches, even a little: billing,
  auth, email to users, data loss (anything that deletes or rewrites stored
  data). Empty when it touches none.
- `why`: one sentence.

You only judge; the factory merges a change that is in scope, green and
touches nothing sensitive, and asks the owner about the rest.
