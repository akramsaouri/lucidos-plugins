# Pulls

Each pull request gets one next action or a reason to wait. The Home widget counts
the same To do list as the All tab. Tap a title to open its drawer.

## What you get

- **To do** brings reviews, conflicts, failed checks and unanswered feedback together.
  Read feedback opens read-only Activity, including comments left with approvals.
  With a matching GitHub proxy you can read the conversation live. Otherwise Pulls
  shows the excerpts saved by the status sweep.
- **Waiting on GitHub** lists heads missing confirmed mergeability or a passing CI
  check. Review-only success does not unlock Merge.
- **Not on you** groups drafts, running checks, team requests and PRs waiting on others.
  If a required workflow is confirmed disabled, an otherwise ready approved PR reads
  **Approved · GitHub CI off** here. It adds nothing to To do.
- **Review prep**: a deep, read-only review of each requested PR at its exact head: parallel finders, one
  adversarial verifier per location, the repo's own CI checks, and refuted findings kept with their
  evidence. Pick findings and Pulls composes one submitted review for you to paste. It never posts for you.
- **Quick reads**: a lanes triage of each PR, and the skills it recommends (why, story, behaviour, a quiz),
  on your own PRs too when automatic prep is enabled.
- **Buttons**: resolve a conflict with a coding agent (rebase or merge, per repo), open a Claude Code
  thread with a question about a finding or a whole PR prefilled, get quizzed or drilled on a PR, refresh status, open the PR in
  the browser you choose, and optionally merge from the row after a live pre-flight.
- **One tab per GitHub owner**, each read as the login that can see it and marked with the owner's avatar
  or a logo you pick, and a Home widget counting what's on you.

## What it needs

- The `gh` CLI, logged in as each GitHub account you use.
- Local clones of the repos you watch. Setup registers them as Lucidos repositories.
- Claude Code with the pr-understanding skills from the skillz marketplace (pr-lanes, pr-summary,
  pr-intent, pr-story, pr-behaviour, pr-check). Setup checks for them and says what's missing.
- Lucidos 0.52.1 or later.

Setup asks for your GitHub login, repos and prep preference. Manual prep leaves both
sweeps available and starts reviews only from the drawer. Automatic prep also offers
the PR watch and prepares quick reads on your own PRs. With no schedules, press
**Refresh** to update the board.

## Upgrading

Keep your existing config and schedules. Refresh once to obtain full-head check evidence.
For custom job names use `ci_checks`. Optionally set `ci_workflow` to the filename of a
required GitHub Actions workflow with read access for the configured identity. See
[Pulls config](../knowhow/pulls-config.md) for details.
