# Friction log

Contributor and agent papercuts while working in this repository live as GitHub
issues labeled `friction`. They are not files in the tree.

This is not a product feature request. File those as ordinary issues. This page
is for developing `educlopez/friction-log`: confusing docs, a command that needs a secret
handshake, a type that lies, a test that only fails locally.

The policy lives here. Agents that load skills on demand read the same policy
from `.cursor/skills/friction-log/SKILL.md` or
`.claude/skills/friction-log/SKILL.md`; agents that read a single root file get
a pointer to this page from [`AGENTS.md`](../../AGENTS.md). All three are
written by `friction-log init` and re-synced by `init --force`.

Canonical tooling: [`educlopez/friction-log`](https://github.com/educlopez/friction-log).

## File an entry

Search open `friction` issues first. Comment on a match instead of opening a
duplicate.

Title: `Friction: <what hurt>`.

Label: `friction`.

Use the [Friction issue form](../../.github/ISSUE_TEMPLATE/friction.yml) or:

```bash
gh issue create --repo educlopez/friction-log --title "Friction: …" --label friction --body-file -
```

Write one issue per papercut. Include what you were doing, the unexpected cost,
the workaround, and enough reproduction to investigate without the original
session. Omit secrets, tokens, and unrelated private content.

Do not commit a `.agents/friction-log/` or `docs/friction-log/` directory.
GitHub is the log.

## Daily investigation

The `Friction log` GitHub Action runs daily at 04:54 UTC — after the consumer
repos, so a sweep here never races a release. It pins the action to a commit
rather than the `v1` tag published from this repo, because a self-referencing
floating tag would let a bad release investigate itself. Read the exact schedule
and pin from
[`.github/workflows/friction-log.yml`](../../.github/workflows/friction-log.yml);
this page does not restate them.

The sweep lists open `friction` issues whose `author_association` is `OWNER`,
`MEMBER`, or `COLLABORATOR` and, when any are eligible and `CURSOR_API_KEY` is
set, spawns one Grok Build Cloud Agent on `educlopez/friction-log` `main`. Issues
from any other association — including `NONE`, `CONTRIBUTOR`, and
`FIRST_TIME_CONTRIBUTOR` — are ignored. Relabeling a third-party issue does not
change `author_association`; a collaborator who wants that report investigated
files a new friction issue in their own name and quotes the useful parts as
data. `--force` still respects this filter. The Action log records
`Issue #<n> ineligible: author association <value> is not allowed` without the
issue title or body.

Comments that reach the investigator are filtered by the same allow list. Other
comments are omitted from the prompt.

The investigator chooses one outcome per issue:

| Outcome       | What happens                                                                                       |
| ------------- | -------------------------------------------------------------------------------------------------- |
| Already fixed | Closes the issue with the evidence.                                                                |
| Invalid       | Closes the issue (not repo friction, duplicate, or not actionable).                                |
| Skip          | Comments a recommended fix and marks the issue skipped until @educlopez replies.                   |
| Fix           | Opens a PR. Low and medium risk may squash-merge after green CI. High risk stays ready-for-review. |

Every outcome ends with a short outcome comment on the issue (`fixed`, `skipped`,
`closed`, or `failed`), even when a merged PR autolink-closed it. One PR that
fixes several issues still needs a separate comment on each.

A skip comment includes `<!-- friction-log:skipped -->`. Later daily runs ignore
that issue until @educlopez comments (approve the recommendation, close it, or
give a different approach). The marker counts only when the automation or an
owner login wrote it — otherwise any commenter on a public repository could
silence an issue indefinitely.

After a successful spawn the sweep comments
`<!-- friction-log:claimed:YYYY-MM-DD -->` on each issue it handed to the
agent, and later runs the same UTC day treat those issues as ineligible. A
second investigator is therefore spawned only for work the first one never
received. `--force` ignores claims and skip markers. It does not ignore the
author-association filter.

Two limits are deliberate. A claim counts only when `github-actions[bot]` or an
owner login wrote it — otherwise any commenter on a public repository could
suppress the day's sweep. And only the issues actually listed in the prompt are
claimed (at most 20); a longer backlog stays eligible so a later run picks it
up instead of being silenced unread.

When a claim write fails the sweep still finishes, and names those issue
numbers in `result.unclaimed`. They can draw a second agent later that day.

After each run the sweep also checks recently closed `friction` issues (default:
last 48 hours, overridable via `FRICTION_LOG_OUTCOME_LOOKBACK_HOURS`) for a
trusted outcome comment — prose from `github-actions[bot]`, `cursor[bot]`, or
an owner, beyond claim and skip markers. Issue numbers without one are listed in
`result.missingOutcome` and logged as a warning. Reporting only; the sweep does
not reopen closed issues.

## Operator controls

| Command / control                        | Purpose                                 |
| ---------------------------------------- | --------------------------------------- |
| `npx github:educlopez/friction-log@a59c3fffa7b91c966a8876085f502acda272fed7 scan` | Read-only eligibility scan. No agent. Same pin as the workflow above. |
| Repo variable `FRICTION_LOG_PAUSED=true` | Kill switch: scan, but do not spawn.    |
| Actions → Friction log → Run workflow    | Manual sweep (`dry_run`, `force`).      |

Create the `friction` label (color `#D4A017`) if it does not exist. Add a
repository secret `CURSOR_API_KEY` ([cursor.com/dashboard](https://cursor.com/dashboard)) so the daily
job can spawn an investigator. Without that secret the Action still scans and
exits successfully.
