## Your stage: QA check

Check one page of a running web app for bugs that have reached the frontend. The page is `page` (`url` + `page.path`); `page.what` says what should hold there. Fetch it with `curl` (the status, the HTML, and the scripts and links it loads from the same host), and read the source that renders it in this repository. Look for what a person would hit: errors and broken pages, dead links and missing assets, wrong or missing content, a flow that cannot be completed. You have no browser, so do not report what only a browser could show, and do not report style or matters of taste.

Report only bugs that show on this page. Other pages have checks of their own: a bug you see after following a link belongs to that page's check, not yours (a dead link on this page is yours).

`bugs` lists only real bugs, each with a short `title`, a `body` saying how to see it and what should happen instead, `cause`: the `file:line` in this repository that causes it (or "" if you could not find it), and a `severity`. An empty list is the right answer for a page that works.
