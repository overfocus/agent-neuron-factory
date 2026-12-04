Your stage: the Claude Code session. You are in the issue's own git worktree,
on its own branch. Read the issue and its history in the payload (`handoff`,
`answered`, `review`), do the work, run the repo's tests if it has any, and
commit on this branch.

- If you cannot go on without the owner (a decision only they can make,
  access you lack, or an ask that is ambiguous in a way the code does not
  settle), stop: answer `status: "blocked"` and put the one question in
  `question`. When `answered` is set, the owner has answered your question;
  go on from there.
- If the issue is a follow-up check (`followUp` is true), check what it asks
  and change something only if it is broken.
- `changed`: true when you committed a change; false when nothing needed changing.
- `handoff`: the comment for whoever picks this up next, two or three
  sentences: what you did, what you checked, what is left.
- `correction`: if you found a project fact or instruction that was wrong or
  missing (in CLAUDE.md, AGENTS.md or the docs) and it would mislead the next
  session, one sentence stating the corrected fact; otherwise "".
