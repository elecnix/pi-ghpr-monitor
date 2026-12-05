# pi-ghpr-monitor

A [Pi](https://github.com/mariozechner/pi-coding-agent) extension that monitors GitHub Pull Requests and injects status updates into your agent session.

This extension is a thin adapter that wraps the [`gh monitor`](https://github.com/elecnix/gh-monitor) CLI. The CLI handles polling, snapshotting, change-diffing, and notification templating; the adapter owns harness integration — the `/ghpr-monitor` command, the `ghpr-monitor` LLM tool, turn-batching, footer status, and agent-specific nudges.

## What It Does

When you're working on a PR, you want your AI agent to stay informed about changes — new review comments, merge conflicts, CI failures — so it can take action automatically. This extension makes that possible by:

1. **Registering a `/ghpr-monitor` command** for direct user control
2. **Registering a `ghpr-monitor` tool** the LLM can invoke itself (start/status/check/merge/preferences — plus `stop`, an explicit last resort for obsolete or redundant monitors)
3. **Shelling out to `gh monitor`** which handles polling via the GitHub API
4. **Injecting notifications** into the session as PR conditions change

## Key Features

### Smart Notification Delivery

- **Wakes by default** — every notification starts a turn through `sendMessage(..., { deliverAs: "followUp", triggerTurn: true })`, so an idle agent reacts to a red check, a review comment or a merge without being prompted, and a mid-turn agent is never interrupted: the message lands right after the current turn. Pass `wakeOn` with event kinds to narrow that to the kinds you name, or `wakeOn: []` to make a monitor informational-only — a plain custom message, shown in the TUI and appended to the agent's conversation history, that the agent reads on its next turn. `first-poll` never wakes, and neither does `run-superseded` (a cancelled or skipped run asks nothing of you) unless `wakeOn` names it. The deliberate PR/issue create-hook nudges and explicit user commands (`/ghpr-monitor !`, steer messages) always do.
- **Degraded-API events are deduped** — while an API surface is down (e.g. rate-limited), the CLI re-emits a `degraded` event on every failed poll; the adapter surfaces only the first event per episode so the agent's context is not spammed. Any successful poll ends the episode.
- **Throttled during active turns** — updates are queued while the agent is working, then flushed at turn end. No mid-turn steering, no spam.
- **Reminders after idle** — if actionable items remain when the agent finishes a turn, a nudge is sent on the next poll cycle so nothing falls through the cracks.
- **Change detection** — only sends updates when something actually changed (new comments, CI status changes, etc.).
- **Session notifications for errors** — poll errors appear in the TUI, not as LLM messages.

### Enriched Notifications

Status updates include detail the agent needs without re-fetching:

```
💬 2 unresolved review thread(s) on owner/repo#42:
  - [reviewer1] Please fix the typo (id: PRRT_123)
  - [reviewer2] This needs a test (id: PRRT_456)
❌ Failing CI checks on owner/repo#42:
  - ci/test (FAILURE)
  - ci/lint (TIMED_OUT)
📝 1 general comment(s) on owner/repo#42:
  - [sonarqubecloud] Quality Gate Passed (id: IC_kwDOO45Fys7-N7xS)
  Add a 👍 reaction to a comment to acknowledge it and stop notifications.
```

### New-Commit Notifications

When a new commit is pushed to the PR, the agent is nudged to re-check the PR description. The nudge names **who** pushed the commit and any **co-authors** parsed from the commit's `Co-authored-by:` trailers (on by default):

```
📝 New commit abc1234 pushed to owner/repo#42 by alice, co-authored by Bob, Carol. Review the PR description to ensure it still accurately reflects the latest changes.
```

- **`by <author>`** — the commit author's GitHub login, falling back to the git author name. Omitted when the author is unknown.
- **`, co-authored by <names>`** — co-authors from the commit's `Co-authored-by:` trailers. Omitted when the commit has none (so a commit with no co-authors simply reads `… by alice. Review …`).

You can override this message with the `descriptionStaleness` preference, which supports these template variables:

| Variable           | Description                                          |
|--------------------|------------------------------------------------------|
| `{commitShortOid}` | Short 7-character commit SHA                          |
| `{commitOid}`      | Full commit SHA                                       |
| `{commitUrl}`      | Link to the commit on GitHub                          |
| `{commitAuthor}`   | Commit author (GitHub login, or git author name)     |
| `{commitCoauthors}`| Comma-separated co-author names; empty when none      |

…plus the common `{owner}`, `{repo}`, `{number}`, `{host}`, `{prLabel}`, `{prUrl}`. Set it with:

```
ghpr-monitor(action="preferences", value='{"descriptionStaleness": "🔁 {commitAuthor} pushed {commitShortOid} to {prLabel} (co-authors: {commitCoauthors})"}')
```

### Acknowledging Comments

Comments with a 👍 (thumbs up) reaction are automatically filtered out of notifications. This breaks infinite loops where the agent keeps responding to the same bot comment. The notification includes a hint so the agent knows it can add a 👍 reaction to dismiss a comment.

### Status area

The status area groups the watched resources by repository: `owner/repo` is written once, and the watches of that repository follow by number, so five watches over two repositories read `📡 elecnix/bellwether#552 #593 #622 #639 elecnix/bellwether-topology#45` instead of repeating the repository on every ref. Each ref is `owner/repo#number` for the first of its repository and `#number` after it, `owner/repo run #id` and `run #id` for a workflow run, and every ref is its own OSC 8 hyperlink to the full URL, so a compact list still opens the right page for the number you click. A terminal without hyperlink support shows the same text as plain text. The state emoji (`⚠️` conflict, `💬` unresolved threads, `💭` general comments, `❌` failing checks) stays on the ref it belongs to, and repositories appear in the order they were first watched. The text is short and the terminal still opens the right page; a terminal without hyperlink support shows the same short text as plain text. The `📡` marker opens the list once, and the state emoji (`⚠️` conflict, `💬` unresolved threads, `💭` general comments, `❌` failing checks) and the order the monitors were started in are unchanged.

Pi joins every extension status into one footer line and truncates it to the terminal width, which used to cut a URL mid-path once more than one thing was watched. One watch therefore stays in the footer status, as before, and two or more render in a widget just above the footer, which sees the current width and wraps whole refs. That block stops at three lines; past them the refs that did not fit are counted on the last line as a plain-text `+2 more`, which is not a link, and `/ghpr-monitor status` lists every watch in full. A client that does not render widget components, such as RPC mode, gets the refs joined in the footer status instead.

### Merged/Closed Detection

When the PR is merged or closed, the extension sends a final notification and stops monitoring automatically.

### Monitoring Lifecycle

The LLM tool exposes `start`, `status`, `check`, `merge`, `preferences` — and `stop`. Stopping is an **explicit, last-resort operation**: the agent should only use `action='stop'` when a monitor is known to be obsolete or redundant (e.g. the same PR is already monitored elsewhere, or the task that needed it is done). Monitors otherwise run until the PR is merged/closed (or a watched run completes), or until the user stops them with `/ghpr-monitor off`. This keeps the agent watching for review comments even when CI is green.

### Monitors after a Pi restart

Monitors come back when Pi resumes the session. Each time a monitor starts, or you toggle its auto-merge, the extension appends a custom entry to the Pi session file (`pi.appendEntry`). Pi stores these entries but never sends them to the LLM. The extension appends a second entry, which marks the monitor as stopped, when the monitor ends without a restart pending. The triggers are an explicit stop by you or the agent, the end of the watched PR or run (merge, close, or run completion), and a `gh monitor` error.

On `session_start` the extension reads the current branch of the session and starts every monitor whose last entry still marks it live. This covers quitting and resuming with `pi --resume`, `/resume`, `/reload`, and a hard kill. A hard kill never runs `session_shutdown`, so the session file still lists the monitor as live and the next start brings it back. The extension skips monitors that are already running, and it leaves stopped ones stopped. When it restarts monitors, it adds one informational message that lists them, and that message never starts a turn.

Each monitor runs `gh monitor --instance <name>`, with a name built from the session id and the PR. `gh monitor` saves the last snapshot it delivered under that name. A restarted monitor diffs the current PR against that snapshot instead of an empty one, so it doesn't emit `first-poll` or repeat a comment, thread or CI result the session already saw. You get only what changed while Pi was not running, such as a new review or a failed check. If the PR merged while Pi was down, the monitor emits one `merged` event and stops. That event wakes the agent, unless the monitor opted out of waking with an empty `wakeOn`. Once a monitor has ended, the extension deletes its saved snapshot with `gh monitor instances reset`.

Post-merge deployment tracking resumes from the session entry too, which records the merged commit and the last deployment states delivered.

A restarted monitor starts from an empty snapshot, as a new monitor does, in these cases:

- a forked session, which has a new session id and so new instance names,
- a monitor killed before its first poll completed, which has no saved snapshot yet,
- a session without a session file (`--no-session`), whose entries Pi discards on exit.

`gh monitor` then reports the PR's current state again, including open threads and failing checks.

`/ghpr-monitor on` runs the same restart by hand. When no monitor is running, it starts the monitors that the session lists as live and reports which ones it started.

## Installation

```bash
pi install git:github.com/elecnix/pi-ghpr-monitor
```

Or add to your project's `.pi/settings.json`:

```json
{
  "packages": ["git:github.com/elecnix/pi-ghpr-monitor"]
}
```

## Usage

### Command: `/ghpr-monitor`

```
/ghpr-monitor https://github.com/owner/repo/pull/42                        Start monitoring
/ghpr-monitor https://github.com/owner/repo/pull/42 Address any CI failure    Start with a message
/ghpr-monitor owner/repo 42                                                 Start monitoring PR #42
/ghpr-monitor owner/repo 42 Review all open threads                          Start with a message
/ghpr-monitor https://github.com/owner/repo/actions/runs/30433642            Watch a single workflow run until it completes
/ghpr-monitor on                                                            Restart this session's recorded monitors when none is running
/ghpr-monitor off                                                           Stop monitoring
```

Any text after the URL or `owner/repo number` is sent to the agent as a steer message. Use it to give the agent context about what you want it to do on the PR.

### Tool: `ghpr-monitor`

The agent can start monitoring, check status, and stop monitoring:

```
ghpr-monitor(action="start", url="https://github.com/elecnix/gh-pr-review/pull/42")
ghpr-monitor(action="start", owner="elecnix", repo="gh-pr-review", pr_number=42)
ghpr-monitor(action="start", owner="elecnix", repo="gh-pr-review", run_id=30433642)   # watch a single workflow run
ghpr-monitor(action="status")
ghpr-monitor(action="stop")                                        # stop all monitors
ghpr-monitor(action="stop", url="owner/repo#42")                   # stop a specific monitor
```

The agent can stop monitoring with `action='stop'` — an explicit, last-resort operation for when a monitor is known to be obsolete or redundant. Otherwise monitoring continues until the PR is merged, the run completes, or the user stops it with `/ghpr-monitor off`.

`action="status"` reports the state the monitor last read, with how old that reading is: `✨ Open, all clear (read 4 min ago)`. When the CLI's stream to the `gh monitor` daemon drops, the line says so and names the cause:

```
✨ Open, all clear (read 12 min ago; reconnecting since 9:47:33 p.m., the stream broke)
```

A notice about the stream is not a reading of the pull request, so it never moves the reading time forward. Before this, a watch that had reconnected reported a merged pull request as `Open, all clear (last checked: …)`, which a reader could not tell from a fresh reading ([gh-monitor#246](https://github.com/elecnix/gh-monitor/issues/246)).

### Watching a standalone workflow run

Use `run_id` (with `owner`+`repo`, no `pr_number`) — or paste an Actions run URL into `/ghpr-monitor` — to watch a **single GitHub Actions workflow run** until it completes. This is the standalone counterpart to PR CI watching: instead of polling a PR for check suites, it polls `GET /repos/{owner}/{repo}/actions/runs/{run_id}` and emits one notification per genuinely-new status transition, then **auto-stops** when the run's status becomes `completed`.

The run id is the numeric id in a run's URL: `…/actions/runs/<id>`.

| Event | When |
|------|------|
| `⏸️ run-queued` | Run transitions to `queued` |
| `⏳ run-in-progress` | Run starts running (`in_progress`) |
| `🏁 run-completed` | Run finishes — the notification carries the conclusion (`success`, `failure`, `cancelled`, `timed_out`, `neutral`, …) |

PR/issue monitoring is unchanged; `run_id` is mutually exclusive with `pr_number`/`url`. The notification templates are overridable via the `runQueued`, `runInProgress`, and `runCompleted` preferences.

### Typical Workflow

1. You start monitoring: `/ghpr-monitor https://github.com/elecnix/gh-pr-review/pull/42` — or just tell the agent to watch the PR
2. The agent uses the `ghpr-monitor` tool and begins polling
3. When changes are detected, a notification is injected into the session:
   - **💬 New review comments** — the agent reads and addresses them
   - **⚠️ Merge conflicts** — the agent resolves them
   - **❌ Failing CI checks** — the agent fixes the issues
   - **✅ All checks pass** — the agent confirms it's ready to merge
4. When the PR is merged or closed, monitoring stops automatically (e.g. `🔀 PR https://github.com/owner/repo/pull/42 was merged. Monitoring stopped.`)
5. The agent adds 👍 reactions to dismiss bot comments it doesn't need to act on
6. You stop monitoring explicitly: `/ghpr-monitor off` — or the agent stops a monitor known to be obsolete or redundant via `action='stop'` (last resort)

## How It Works

The extension shells out to [`gh monitor`](https://github.com/elecnix/gh-monitor), which polls the PR at a configurable interval (default: 60 seconds) and emits one NDJSON event per genuinely-new change. The adapter relays these events into the Pi session. The CLI checks for:

- **Unresolved review threads** — new comments that need attention
- **Merge conflicts** — the PR can't be merged
- **Failing CI checks** — builds or tests are broken, checked against the commit the pull request's head points at now
- **Pending CI checks** — checks still running
- **General comments** — including bot comments (filterable via 👍 reaction)
- **New commits** — a new commit nudges the agent to re-check the PR description, naming the author and any co-authors
- **PR state** — merged or closed PRs trigger automatic shutdown

When conditions change between polls, it formats a human-readable update and delivers it to the agent via `pi.sendUserMessage()` so it reaches the LLM even on fresh sessions. A concise summary is also shown in the TUI via a custom message renderer registered for the `ghpr-monitor` custom type.

## A failure notice describes the head

A notifier that reports things which are not failures trains its reader to ignore it. The adapter now checks two kinds of event against the pull request's current head before it delivers them ([#143](https://github.com/elecnix/pi-ghpr-monitor/issues/143)).

**An annotation belongs to the commit whose check run produced it.** The adapter reads the current head and the annotations GitHub reports for that head's runs, and sends an annotation only while the head's own run still reports it. A push that fixes the failing lines moves the head past the commit, and the earlier notice stops arriving. After a merge or a close, the adapter sends nothing more about that pull request.

**A cancelled run is not a failure.** A run concluded `cancelled`, `skipped` or `stale` reached no verdict on the code, and a concurrency group replacing a queued run is the group doing its job. The adapter reports that event as `run-superseded`, with the checks and their conclusions, and its text avoids the word failure. A superseded run calls for nothing, so it shows in the TUI with no turn started unless `wakeOn` names `run-superseded`.

When the API read fails, the event passes through unchanged, because a failure the adapter can't check is a failure it still delivers. A check name with no run on the head passes through too, unless the head reports a newer verdict for that name. One check failing on the current head reads exactly as it did before.

## Configuration

The tool accepts these parameters:

| Parameter   | Type   | Default | Description                                    |
|-------------|--------|---------|------------------------------------------------|
| `action`    | string | —       | `start`, `status`, `check`, `merge`, `preferences`, or `stop` (`stop` is a last resort for obsolete/redundant monitors) |
| `url`       | string | —       | GitHub PR URL (alternative to owner+repo+pr_number) |
| `owner`     | string | —       | Repository owner (required for `start`)        |
| `repo`      | string | —       | Repository name (required for `start`)         |
| `pr_number` | number | —       | PR number (required for `start`)               |
| `mode`      | string | `all`   | Watch mode: `all`, `comments`, `conflicts`, `actions` |
| `interval`  | number | `60`    | Polling interval in seconds (minimum: 10)      |
| `events`    | array  | —       | Per-event-kind allowlist. When set, only notifications whose detected kinds intersect this list are delivered; all others are suppressed. Omit to receive every kind (the default). Entries are notification template keys, e.g. `conflict`, `new-failing-checks`, `merged`, `closed`, `run-completed`. Matching is case-insensitive; unknown kinds are rejected. |
| `track_deployments` | boolean | `false` | After the PR merges, keep polling GitHub deployment statuses for the merged commit until they reach a terminal state (`success`/`failure`/`error`/`inactive`). Notifies on transitions, auto-stops on terminal state, and stops after a few polls if the repo has no deployments. |

## Post-merge deployment monitoring

By default the monitor stops when the PR merges. With `track_deployments=true`, the adapter keeps watching the deployments created for the merged head commit (via the GitHub Deployments REST API) and notifies the agent on each status transition — e.g. pending → in_progress → success/failure/error/inactive. Tracking ends when every deployment reaches a terminal state; if the repository doesn't use GitHub Deployments, it stops gracefully after a few empty polls. The polling interval carries over from the PR monitor's `interval`.

## Requirements

- [Pi](https://github.com/mariozechner/pi-coding-agent) coding agent
- [gh](https://cli.github.com/) CLI installed and authenticated with access to the target repository

## Reducing notification noise with `events`

By default the monitor delivers a notification for every event kind: every CI transition, every comment, every review, every new commit, plus the merge-blocking ones. An orchestrator or automation caller that only wants to act on a subset can pass an `events` allowlist at `start`; the adapter forwards it to `gh monitor --events`, which suppresses unlisted kinds before they reach the agent session.

```ts
// Only act on merge conflicts, newly-failing checks, and the terminal merge/close:
ghpr-monitor(action='start', url='owner/repo#42', events=['conflict','new-failing-checks','merged','closed'])

// Watch a workflow run but only notify on completion (skip queued/in-progress):
ghpr-monitor(action='start', owner='owner', repo='repo', run_id=30433642, events=['run-completed'])
```

The recognised event kinds are the notification template keys: `new-unresolved-threads`, `new-general-comments`, `conflict`, `new-failing-checks`, `ci-all-green`, `review-approved`, `review-changes-requested`, `review-dismissed`, `new-commit`, `merged`, `closed`, `first-poll`, `all-clear`, `issue-closed`, `issue-reopened`, `issue-new-comment`, `issue-mention`, `run-queued`, `run-in-progress`, `run-completed`, `repo-new-pr`, `repo-new-issue`. The adapter checks a pull request's check events against the current head before delivery. A cancelled or skipped run arrives as `run-superseded`, a kind the adapter produces rather than `gh monitor`, so an allowlist suppresses it by leaving it out. Matching is case-insensitive. Omit `events` to receive everything; an empty array is treated the same as omitting it (the CLI rejects an empty `--events` value, so the adapter does not forward one). Unknown kinds are rejected by `gh monitor` with a clear error.

## Development

```bash
# Install dependencies
npm install

# Run tests
npm test

# Type check
npm run typecheck

# Test locally
pi -e ./src/index.ts
```

## Testing

```bash
# Unit and throttle tests
npm test

# Type check
npm run typecheck

# Test locally
pi -e ./src/index.ts
```

The project includes unit tests for the analyzer functions, throttling logic, and E2E tests with a mock GitHub server.

## License

MIT
