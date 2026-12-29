# pi-pr-watch

Subscribes to [GitHub Event Streams](https://docs.github.com/en/integrations/how-tos/using-github-event-streams) (`gh event listen --follow`) when the agent opens a pull request, and wakes the session automatically when reviews, comments, check failures, merge conflicts, or state changes arrive.

Requires GitHub CLI **2.105.0** or later (`gh event listen`) and an account with access to GitHub Event Streams.

## How it works

1. When a `bash` tool call runs `gh pr create` (or `gh pr ready`) and succeeds, the extension extracts each pull request it opened or marked ready (one command can handle several), checks each against your configured scope, and spawns `gh event listen --resource <url> --follow` in the background.
2. It appends a short note to the `gh pr create` tool result so the agent knows the stream is active and does not fall back to manual `sleep` polling.
3. Incoming CloudEvents are deduplicated by event ID, coalesced across short bursts, and pre-fetched via `gh api` (inlining comment bodies, review bodies + inline diff comments, and failing check run names directly so the agent does not need follow-up `gh api` calls). Event cards render in the shared blue house box and expand or collapse on click (as well as with Pi's global expand shortcut). Noisy bot `"Review Summary: Running"` placeholders and short-window self-echoes from the agent's own `gh pr ready`/`comment`/`review` commands are suppressed.
4. On attach and on each event (including `head.changed`), the extension refreshes a compact PR state snapshot (`draft`, `conflict`, `ci ✗`, `N comments`, `reviewing`, `ci …`, `ready`) via GitHub GraphQL and stops watching automatically once the pull request is merged or closed. While an automated review is visibly in progress (`👀` reaction or `"status": "running"` summary comment), a bounded timer checks for reaction-only / comment-edit clean sign-offs (`👍` / `"completed"`) and wakes the session when the review finishes with no findings.
5. Active watches are persisted as `pr-watch-state` session entries and automatically restored across `/reload`, session restarts/resumes, and `/tree` navigation (checking each pull request is still open before re-subscribing). If an active subscription fails unexpectedly, the error is reported to the session so the agent knows it is no longer subscribed. All listeners are terminated cleanly on shutdown.

## Commands

- `/watch-pr` — subscribe to the pull request for the current branch
- `/watch-pr <url|#number>` — subscribe to a specific pull request (manual watches ignore auto-watch `owners`/`paths` filters)
- `/watch-pr list` — list active pull request subscriptions
- `/unwatch-pr` — stop watching the active pull request (or list choices if multiple are active)
- `/unwatch-pr <url|owner/repo#number|#number|all>` — stop watching a specific pull request or all of them

## Footer status

Tracked pull requests publish the `pr-watch` status key in `mdLink` blue with clickable OSC 8 links to each pull request:

- A single active Event Streams watch renders with its live PR state when known: `● #42 · draft`, `● #42 · reviewing`, `● #42 · 2 comments`, `● #42 · ci ✗`, `● #42 · conflict`, `● #42 · ci …`, or `● #42 · ready` (or `● watching #42` while neutral/attaching; `● watching #42 #43` when watching multiple).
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
  "listenTokenFiles": {
    "my-github-handle": "~/.config/pi-pr-watch/listen-tokens/my-github-handle"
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
| `listenTokenFiles` | `{}` | Per-account token files (`{ "<gh-account>": "<path>" }`, `~` expanded) used only by `gh event listen`, for accounts whose own `gh` token is not enabled for Event Streams. Other `gh` calls keep the account's token, and a missing or empty file falls back to it. |
| `events` | reviews, comments, state, head, conflicts, check suites | CloudEvent types passed to `gh event listen --event`. |
| `timeout` | `"4h"` | Duration passed to `gh event listen --timeout` (`""` disables `--timeout`). |
| `wakeOnPassingChecks` | `false` | When `false`, passing/neutral/skipped check suites notify quietly without waking the model; failing check suites always wake. |
| `debounceMs` | `1500` | Window in milliseconds to coalesce bursts of events into one turn. |
| `reviewCheckIntervalMs` | `30000` | Interval (ms) between bounded PR state checks while a bot review is actively running (`0` disables). |
| `reviewCheckMaxAttempts` | `10` | Maximum bounded checks per in-progress review before stopping. |
