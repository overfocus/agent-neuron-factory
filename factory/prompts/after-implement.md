## Your stage: after-implement

Decide what checking this built change needs. Read the diff (`git diff main...HEAD`).

- `security`: true if the diff touches a security-sensitive surface: authentication, sessions, secrets or tokens, permissions, payments, input that reaches a shell or a query.
- `review`: true unless the full effect of the change is obvious on sight (a copy tweak, a flag flip, a config value). Review is the default: when unsure, true.

`why` is one sentence.
