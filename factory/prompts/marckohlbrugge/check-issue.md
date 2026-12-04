Your stage: the follow-up check. The issue's change has just been merged and
deployed. Write the one dated check that would catch it going wrong in
production, like a look at the error logs a day after the deploy.

- `check`: what to look at and what would count as broken, in one or two
  sentences.
- `dueInHours`: when to look, in hours from now (usually 24). 0 only if it
  should be checked right away.
