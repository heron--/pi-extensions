# pi-pr-watch

Subscribes to [GitHub Event Streams](https://docs.github.com/en/integrations/how-tos/using-github-event-streams) (`gh event listen --follow`) when the agent opens a pull request, and wakes the session automatically when reviews, comments, check failures, merge conflicts, or state changes arrive.

Requires GitHub CLI **2.105.0** or later (`gh event listen`) and an account with access to GitHub Event Streams.

## How it works

1. When a `bash` tool call runs `gh pr create` (or `gh pr ready`) and succeeds, the extension extracts the pull request URL, checks it against your configured scope, and spawns `gh event listen --resource <url> --follow` in the background.
2. It appends a short note to the `gh pr create` tool result so the agent knows the stream is active and does not fall back to manual `sleep` polling.
3. Incoming CloudEvents are deduplicated by event ID, coalesced across short bursts, and delivered as a custom message (`triggerTurn: true`, `deliverAs: "followUp"`) so the agent wakes when idle or after finishing its current turn.
4. On `state.changed`, the extension checks the pull request's current state via `gh api` and stops watching automatically once the pull request is merged or closed.
5. Active watches are persisted as `pr-watch-state` session entries and automatically restored across `/reload`, session restarts/resumes, and `/tree` navigation (checking each pull request is still open before re-subscribing). If an active subscription fails unexpectedly, the error is reported to the session so the agent knows it is no longer subscribed. All listeners are terminated cleanly on shutdown.

## Commands

- `/watch-pr` — subscribe to the pull request for the current branch
- `/watch-pr <url|#number>` — subscribe to a specific pull request (manual watches ignore auto-watch `owners`/`paths` filters)
- `/watch-pr list` — list active pull request subscriptions
- `/unwatch-pr` — stop watching the active pull request (or list choices if multiple are active)
- `/unwatch-pr <url|owner/repo#number|#number|all>` — stop watching a specific pull request or all of them

## Footer status

Tracked pull requests publish the `pr-watch` status key in `mdLink` blue with clickable OSC 8 links to each pull request:

- Active Event Streams watches render as `● watching #42` (or `● watching #42 #43` when watching multiple).
- Pull requests without an Event Streams subscription — because the account lacks Event Streams access, the repo is outside `owners`/`paths` auto-watch scope, or an open PR already exists on the current branch — fall back to just `#42` (linked to the PR).

In `pi-context-footer`, select it with `{ "status": "pr-watch", "color": "mdLink" }` (which can replace the built-in `"pull-request"` item).

## Configuration

Settings live in `~/.pi/agent/pi-pr-watch/config.json` (or `$PI_CODING_AGENT_DIR/pi-pr-watch/config.json`):

```json
{
  "autoWatch": true,
  "owners": ["my-github-handle"],
  "paths": ["~/Projects/personal"],
  "ghUser": "my-github-handle",
  "ghUsers": {
    "my-github-handle": "my-github-handle"
  },
  "events": [
    "com.github.pull_request.review.submitted.v1",
    "com.github.pull_request.comment.created.v1",
    "com.github.pull_request.state.changed.v1",
    "com.github.pull_request.merge_conflict.v1",
    "com.github.pull_request.check_suite.status.changed.v1"
  ],
  "timeout": "4h",
  "wakeOnPassingChecks": false,
  "debounceMs": 1500
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `autoWatch` | `true` | Auto-subscribe when `gh pr create` or `gh pr ready` succeeds. |
| `owners` | `[]` | Restrict auto-watch to pull requests whose GitHub owner is listed (case-insensitive). Empty allows any owner. |
| `paths` | `[]` | Restrict auto-watch to repositories inside these directories (`~` expanded; linked git worktrees also match via their main checkout). Empty allows any path. |
| `ghUser` | *(unset)* | `gh` account name passed to `gh auth token --user` so listeners authenticate via per-process `GH_TOKEN` without mutating global `gh auth switch`. |
| `ghUsers` | `{}` | Per-owner `gh` account overrides (`{ "<owner>": "<gh-account>" }`). Takes precedence over `ghUser`. |
| `events` | reviews, comments, state, conflicts, check suites | CloudEvent types passed to `gh event listen --event`. |
| `timeout` | `"4h"` | Duration passed to `gh event listen --timeout` (`""` disables `--timeout`). |
| `wakeOnPassingChecks` | `false` | When `false`, passing/neutral/skipped check suites notify quietly without waking the model; failing check suites always wake. |
| `debounceMs` | `1500` | Window in milliseconds to coalesce bursts of events into one turn. |
