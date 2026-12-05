/**
 * Pi-TUI rendering helpers for the gh-monitor adapter.
 *
 * `linkifyPRRefs` is ported verbatim from the old analyzer.ts: it wraps PR/issue
 * refs, commit URLs, and full PR URLs in OSC-8 (terminal) or markdown (LLM)
 * hyperlinks, protecting already-linkified spans from double-wrapping. This is
 * pure presentation logic and stays in the adapter — `gh monitor` does not know
 * about pi-tui's Markdown-vs-Text rendering distinction.
 *
 * `MonitorState` is a small per-monitor summary the adapter maintains from the
 * gh-monitor event stream (each Notification carries the current
 * unresolved-thread / general-comment counts, and events toggle conflict /
 * failing-check / run-status flags). It drives the footer and `/ghpr-monitor
 * status` display without re-fetching.
 */

import { resourceUrl, type MonitorConfig } from "./keys";

// ---------------------------------------------------------------------------
// Hyperlink rendering (ported from analyzer.ts)
// ---------------------------------------------------------------------------

/** How a hyperlink is expressed: raw OSC 8 for terminal Text, markdown for the Markdown renderer. */
export type RefFormat = "osc8" | "markdown";

/** One hyperlink, in the form the target renderer understands. */
export function hyperlink(url: string, display: string, format: RefFormat = "osc8"): string {
	return format === "markdown" ? `[${display}](${url})` : `\x1b]8;;${url}\x1b\\${display}\x1b]8;;\x1b\\`;
}

/**
 * Wrap PR refs, commit URLs, and full PR URLs in hyperlinks.
 *
 * @param text       Plain text containing owner/repo#number refs and/or URLs.
 * @param defaultHost Host used to build URLs for bare owner/repo#number refs.
 * @param format     "osc8" for terminal Text rendering, "markdown" for the
 *                   UserMessage Markdown renderer.
 * @param refKind    What a bare owner/repo#number ref points at: "pr" builds
 *                   .../pull/<n>, "issue" builds .../issues/<n>. Issue
 *                   monitors must not link their refs to a /pull/ URL.
 */
export function linkifyPRRefs(
	text: string,
	defaultHost: string = "github.com",
	format: RefFormat = "osc8",
	refKind: "pr" | "issue" = "pr",
): string {
	const link = (url: string, display: string): string => hyperlink(url, display, format);

	const protectedSpans: string[] = [];
	const oscPattern = /\x1b\]8;;[^\x1b]*\x1b\\[^\x1b]*\x1b\]8;;\x1b\\/g;
	const markdownLinkPattern = /\[[^\]]*\]\([^)]*\)/g;

	function protectLinks(): void {
		const pattern = format === "markdown" ? markdownLinkPattern : oscPattern;
		text = text.replace(pattern, (match) => {
			const placeholder = `\x00LINK${protectedSpans.length}\x00`;
			protectedSpans.push(match);
			return placeholder;
		});
	}

	protectLinks();

	const urlPattern = /https?:\/\/([^\/\s]+)\/([^\/\s]+)\/([^\/\s]+)\/pull\/([0-9]+)\b/g;
	text = text.replace(urlPattern, (_match, host: string, owner: string, repo: string, number: string) => {
		const url = `https://${host}/${owner}/${repo}/pull/${number}`;
		const label = `${owner}/${repo}#${number}`;
		return link(url, label);
	});

	protectLinks();

	const runUrlPattern = /https?:\/\/([^\/\s]+)\/([^\/\s]+)\/([^\/\s]+)\/actions\/runs\/([0-9]+)\b/g;
	text = text.replace(runUrlPattern, (_match, host: string, owner: string, repo: string, runId: string) => {
		const url = `https://${host}/${owner}/${repo}/actions/runs/${runId}`;
		const label = `${owner}/${repo} run #${runId}`;
		return link(url, label);
	});

	protectLinks();

	const commitUrlPattern = /https?:\/\/([^\/\s]+)\/([^\/\s]+)\/([^\/\s]+)\/commit\/([0-9a-f]{7,40})\b/gi;
	text = text.replace(commitUrlPattern, (_match, host: string, owner: string, repo: string, sha: string) => {
		const url = `https://${host}/${owner}/${repo}/commit/${sha}`;
		const shortSha = sha.slice(0, 7);
		return link(url, shortSha);
	});

	protectLinks();

	const refSegment = refKind === "issue" ? "issues" : "pull";
	const refPattern = /([a-zA-Z0-9_.-]+)\/([a-zA-Z0-9_.-]+)#([0-9]+)\b/g;
	text = text.replace(refPattern, (_match, owner: string, repo: string, number: string) => {
		const url = `https://${defaultHost}/${owner}/${repo}/${refSegment}/${number}`;
		return link(url, `${owner}/${repo}#${number}`);
	});

	for (let i = protectedSpans.length - 1; i >= 0; i--) {
		text = text.replace(`\x00LINK${i}\x00`, protectedSpans[i]!);
	}

	return text;
}

// ---------------------------------------------------------------------------
// Per-monitor state derived from the gh-monitor event stream
// ---------------------------------------------------------------------------

/**
 * A compact summary of a monitor's current state, maintained from the
 * Notification stream. Counts come from every PR/issue event; flags toggle on
 * the relevant event kinds.
 */
export interface MonitorState {
	unresolvedThreads: number;
	generalComments: number;
	failingChecks: string[];
	hasConflict: boolean;
	/** Workflow-run status (queued/in_progress/completed) for run monitors. */
	runStatus?: string;
	runConclusion?: string;
	/** The last event kind seen, e.g. "new-unresolved-threads" or "first-poll". */
	lastEventType?: string;
	lastMessage?: string;
	/**
	 * When the last reading of the target arrived, which is not the same as
	 * the last notification: a notice about the stream says nothing about the
	 * target, so it must not make a stale reading look fresh (gh-monitor#246).
	 */
	lastChecked: Date | null;
	/**
	 * The stream's state when it is not current, otherwise null. A reader
	 * that renders a target state must say so while this is set.
	 */
	connection: MonitorConnection | null;
	/**
	 * Short OID of the last `new-commit` notification delivered to the agent,
	 * shared between the persistent `gh monitor` process and the stateless
	 * `gh monitor --once` spawned by `forceCheck`. Used to suppress duplicate
	 * new-commit notifications when a `/ghpr-monitor check` races with the
	 * background poll loop. See index.ts `handleNotification` / `forceCheck`.
	 */
	lastCommitOid: string | null;
}

export function emptyMonitorState(): MonitorState {
	return {
		unresolvedThreads: 0,
		generalComments: 0,
		failingChecks: [],
		hasConflict: false,
		lastChecked: null,
		connection: null,
		lastCommitOid: null,
	};
}

/**
 * Fold a gh-monitor Notification into the per-monitor state.
 *
 * PR/issue events always carry the current unresolved-thread and
 * general-comment counts. `new-failing-checks` replaces the failing list;
 * `ci-all-green` clears it, and `run-superseded` takes the cancelled checks
 * out of it. `conflict` sets the flag (gh-monitor emits no
 * conflict-cleared event, so the flag is sticky). Run events set runStatus /
 * runConclusion.
 */
export function updateStateFromNotification(state: MonitorState, n: Notification): void {
	state.lastEventType = n.type;
	state.lastMessage = n.message;

	// The stream's own notices (gh-monitor#246) describe the connection, not
	// the target: the stream is back, or it is gone and the watcher is
	// reconnecting. Neither is a reading, so neither moves the reading time.
	if (n.connection === "restored") {
		state.connection = null;
		return;
	}
	if (n.connection === "lost") {
		state.connection = {
			state: "reconnecting",
			cause: n.connection_cause,
			since: n.connection_since,
			message: n.message,
		};
		return;
	}
	if (n.connection === "gone") {
		// The stream is down and the watch ends with it: no reconnect can come,
		// so the state clears instead of claiming one for ever.
		state.connection = null;
		return;
	}

	noteReading(state, n);

	switch (n.type) {
		case "new-failing-checks":
			state.failingChecks = n.failing_checks && n.failing_checks.length > 0 ? [...n.failing_checks] : state.failingChecks;
			break;
		case "ci-all-green":
			state.failingChecks = [];
			break;
		case "run-superseded": {
			// A cancelled, skipped or stale run never reached a verdict, so its
			// check is not failing (check-gate.ts, #143). A check the event does
			// not name stays as the last verdict left it.
			const superseded = new Set(n.superseded_checks ?? []);
			state.failingChecks = state.failingChecks.filter((c) => !superseded.has(c));
			break;
		}
		case "conflict":
			state.hasConflict = true;
			break;
		case "run-queued":
		case "run-in-progress":
			state.runStatus = n.type === "run-queued" ? "queued" : "in_progress";
			break;
		case "run-completed":
			state.runStatus = "completed";
			state.runConclusion = n.conclusion || "";
			break;
		default:
			break;
	}
}

/**
 * Record the reading a notification carries, without touching its flags.
 *
 * A notification that was checked against the head and found to describe an
 * older commit is still a successful read of the target: the watch is working
 * and the reading is current, even though the event inside it is not news
 * (check-gate.ts, #143).
 */
export function noteReading(state: MonitorState, n: Notification): void {
	// A degraded notice reports a read that failed, so it is not a reading and
	// must not move the reading time. Everything else carries the state the CLI
	// just observed, and a timestamp the CLI sent but that does not parse still
	// marks a reading that just arrived: take the delivery time rather than
	// storing an Invalid Date, which would render as "NaN days ago".
	if (n.type !== "degraded") {
		const at = n.timestamp ? new Date(n.timestamp) : new Date();
		state.lastChecked = Number.isNaN(at.getTime()) ? new Date() : at;
	}

	// Counts are present on PR (and issue) notifications.
	if (typeof n.unresolved_threads === "number") state.unresolvedThreads = n.unresolved_threads;
	if (typeof n.general_comments === "number") state.generalComments = n.general_comments;
}

// ---------------------------------------------------------------------------
// Footer + status display
// ---------------------------------------------------------------------------

/**
 * Map a workflow-run status/conclusion to a compact footer emoji.
 *
 * `in_progress` renders as 🏃 (not the literal API word), `queued` as ⏳, and a
 * completed run gets an emoji per its conclusion (with 🏁 as the fallback for
 * unknown conclusions). Returns "" when no status is known yet.
 */
export function runStatusEmoji(status?: string, conclusion?: string): string {
	if (status === "completed") {
		switch (conclusion) {
			case "success":
				return "✅";
			case "failure":
				return "❌";
			case "startup_failure":
				return "❌";
			case "timed_out":
				return "❌";
			case "cancelled":
				return "🚫";
			case "skipped":
				return "⏭️";
			case "neutral":
				return "➖";
			default:
				return "🏁";
		}
	}
	if (status === "in_progress") return "🏃";
	if (status === "queued") return "⏳";
	return "";
}

/** A minimal Notification shape — only the fields the state/footer need. */
export interface Notification {
	type: string;
	pr_label?: string;
	message: string;
	unresolved_threads?: number;
	general_comments?: number;
	failing_checks?: string[];
	/**
	 * The checks a `ci-all-green` says passed, in the order the CLI named
	 * them. The verdict and the evidence it rests on travel together, so a
	 * reader can check one against the other (gh-monitor#253).
	 */
	passed_checks?: string[];
	commit_short_oid?: string;
	commit_author?: string;
	review_author?: string;
	detail?: string;
	pr_url?: string;
	commit_url?: string;
	run_id?: number;
	conclusion?: string;
	/** When the CLI produced this event (RFC 3339), for the reading's age. */
	timestamp?: string;
	/**
	 * The head the event describes, when the CLI named one (a `ci-all-green`
	 * carries the head its checks passed on), or the head the adapter checked a
	 * check event against (check-gate.ts, #143).
	 */
	head_sha?: string;
	/**
	 * The checks a `run-superseded` notice covers: runs concluded cancelled,
	 * skipped or stale, so a newer run replaced them and nothing failed.
	 */
	superseded_checks?: string[];
	/** API surface that could not be read ("rest", "graphql", "both") — degraded events. */
	degraded_surface?: string;
	degraded_message?: string;
	/**
	 * The watch's own stream state, on the notices the CLI raises when the
	 * stream to the daemon ends (gh-monitor#246): `lost` while it reconnects,
	 * `restored` once it is back. `connection_cause` is `closed` when the
	 * daemon said why it was closing and `broken` when the stream ended
	 * without a word, and `connection_since` is when the loss began.
	 */
	connection?: string;
	connection_cause?: string;
	connection_since?: string;
}

/**
 * The structured evidence a delivered notice carries.
 *
 * The session message keeps the rendered text for the agent and this object
 * for anything that reads the transcript: the event kind, the head commit,
 * the checks the verdict judged, and the read timestamp. A notice whose
 * verdict cannot be checked against its own event is how a false green
 * (gh-monitor#253) reached a reader with nothing to test it against.
 */
export interface NotificationEvidence {
	type: string;
	head_sha?: string;
	passed_checks?: string[];
	failing_checks?: string[];
	pr_url?: string;
	read_at?: string;
}

/** Build the evidence object for one notification, omitting absent fields. */
export function notificationEvidence(n: Notification): NotificationEvidence {
	const evidence: NotificationEvidence = { type: n.type };
	if (n.head_sha) evidence.head_sha = n.head_sha;
	if (n.passed_checks && n.passed_checks.length > 0) evidence.passed_checks = n.passed_checks;
	if (n.failing_checks && n.failing_checks.length > 0) evidence.failing_checks = n.failing_checks;
	if (n.pr_url) evidence.pr_url = n.pr_url;
	if (n.timestamp) evidence.read_at = n.timestamp;
	return evidence;
}

/**
 * The state of a monitor's stream to the daemon, as the CLI reported it.
 *
 * It exists because a notice about the stream is not a reading of the target:
 * while it is set, the last state the adapter holds is the last one read
 * before the loss, and presenting it as current is how a merged pull request
 * came to read as open (gh-monitor#246).
 */
export interface MonitorConnection {
	state: "reconnecting";
	/** `closed` when the daemon said why, `broken` when the stream ended without a word. */
	cause?: string;
	/** RFC 3339 timestamp of when the loss began. */
	since?: string;
	/** The notice's own text, for the detail line. */
	message?: string;
}

/**
 * The shortest unambiguous label for a watched resource: `owner/repo#number`
 * for a pull request or an issue, `owner/repo run #id` for a workflow run.
 *
 * It is the same label linkifyPRRefs gives these resources inside a
 * notification, so the status area and the messages agree.
 */
export function watchRefLabel(config: MonitorConfig): string {
	if (config.resourceType === "run") return `${config.owner}/${config.repo} run #${config.runId}`;
	return `${config.owner}/${config.repo}#${config.number}`;
}

/**
 * A watched resource as its short label inside an OSC 8 hyperlink to its full
 * URL. The status area is a terminal surface, so this is the only form it
 * needs; notification text keeps its own markdown form through
 * linkifyPRRefs.
 *
 * The link is built here rather than by linkifyPRRefs afterwards: that
 * function only knows a bare URL when it sees one, so it cannot shorten an
 * issue URL (which looks like no pattern it matches) and it cannot promise
 * that the display text of a monitor's ref stays short.
 */
export function formatWatchRef(config: MonitorConfig): string {
	return hyperlink(resourceUrl(config), watchRefLabel(config));
}

/**
 * How many lines the wrapped watch refs may take before the rest are counted
 * in a plain-text `+N more`. The widget sits above the footer, so it competes
 * with the transcript for the screen; three lines fits a dozen watches in a
 * 100-column terminal.
 */
export const WATCH_REF_MAX_LINES = 3;

/**
 * Lay whole refs out in lines no wider than `width`, in the order given, and
 * stop at `maxLines`. Past that bound the refs that did not fit are replaced
 * by a plain-text `+N more` on the last line, which is not a link: a reader
 * who needs one of the hidden refs reads them in `/ghpr-monitor status`.
 *
 * `measure` is the visible width of a string, which the caller passes as
 * pi-tui's visibleWidth: the OSC 8 escapes must not count against the line,
 * and a plain `s.length` would count them.
 */
export function layoutWatchRefs(
	items: string[],
	width: number,
	measure: (s: string) => number,
	maxLines: number = WATCH_REF_MAX_LINES,
): string[] {
	// A line bound of zero or less asks for no lines, which is an empty layout,
	// not the one-line overflow that indexing kept[maxLines - 1] would reach.
	if (items.length === 0 || maxLines <= 0) return [];

	const groups: string[][] = [];
	let current: string[] = [];
	for (const item of items) {
		if (current.length === 0) {
			current = [item];
			continue;
		}
		if (measure([...current, item].join(" ")) <= width) current.push(item);
		else {
			groups.push(current);
			current = [item];
		}
	}
	groups.push(current);

	if (groups.length <= maxLines) return groups.map((g) => g.join(" "));

	const kept = groups.slice(0, maxLines).map((g) => [...g]);
	const last = kept[maxLines - 1]!;
	let hidden = items.length - kept.reduce((n, g) => n + g.length, 0);
	const marker = (): string => `+${hidden} more`;
	while (last.length > 0 && measure(`${last.join(" ")} ${marker()}`) > width) {
		last.pop();
		hidden += 1;
	}
	const out = kept.map((g) => g.join(" "));
	out[maxLines - 1] = last.length > 0 ? `${last.join(" ")} ${marker()}` : marker();
	return out;
}

/** One watch as the status area needs it: what it watches, and what was last read. */
export interface WatchRefEntry {
	config: MonitorConfig;
	state: MonitorState | null;
}

/** Every watch of one repository on one host, in the order the numbers or run ids sort. */
export interface WatchGroup {
	host: string;
	owner: string;
	repo: string;
	watches: WatchRefEntry[];
}

/** The number a watch is about, so a repository's watches read in ascending order. */
function watchNumber(entry: WatchRefEntry): number {
	return entry.config.resourceType === "run" ? (entry.config.runId ?? 0) : entry.config.number;
}

/**
 * Gather the watches by the repository they belong to, first-seen repository
 * first, each group's watches in ascending order of number or run id.
 *
 * The order inside a group is the whole point: `owner/repo#552 #593 #639`
 * reads as one repository with three watches only while the numbers climb.
 */
export function groupWatches(entries: WatchRefEntry[]): WatchGroup[] {
	const groups = new Map<string, WatchGroup>();
	for (const entry of entries) {
		const { host, owner, repo } = entry.config;
		const key = `${host}\u0000${owner}\u0000${repo}`;
		let group = groups.get(key);
		if (!group) {
			group = { host, owner, repo, watches: [] };
			groups.set(key, group);
		}
		group.watches.push(entry);
	}
	for (const group of groups.values()) group.watches.sort((a, b) => watchNumber(a) - watchNumber(b));
	return [...groups.values()];
}

/** The indicators a reading earns, in the order the long form has always written them. */
function watchIndicators(config: MonitorConfig, state: MonitorState | null): string {
	if (config.resourceType === "run") {
		if (!state || !state.runStatus) return "";
		const emoji = runStatusEmoji(state.runStatus, state.runConclusion);
		return state.runConclusion ? `${emoji} ${state.runConclusion}` : emoji;
	}

	if (!state) return "";
	const emojis: string[] = [];
	if (state.hasConflict) emojis.push("⚠️");
	if (state.unresolvedThreads > 0) emojis.push("💬");
	if (state.generalComments > 0) emojis.push("💭");
	if (state.failingChecks.length > 0) emojis.push("❌");
	return emojis.join("");
}

/**
 * One watch as a short hyperlink plus its indicators, with the repository
 * written only on a group's first ref.
 *
 * `elecnix/bellwether#552` costs 19 visible characters and `#593` costs 4, so
 * a repository with four watches saves 60 characters by naming itself once.
 * The link is per ref and never per group: each number opens its own target.
 */
export function compactWatchRef(entry: WatchRefEntry, showRepo: boolean): string {
	const label = showRepo
		? watchRefLabel(entry.config)
		: entry.config.resourceType === "run"
			? `run #${entry.config.runId}`
			: `#${entry.config.number}`;
	const ref = hyperlink(resourceUrl(entry.config), label);
	const indicators = watchIndicators(entry.config, entry.state);
	return indicators.length > 0 ? `${ref} ${indicators}` : ref;
}

/**
 * The refs of every watched resource, compact: grouped by repository, each
 * repository named once, and one `📡` opening the list instead of one per
 * watch.
 *
 * The items stay one per watch so the widget can still wrap between whole
 * refs at a narrow width; only the labels are shorter.
 */
export function formatCompactFooterRefs(entries: WatchRefEntry[]): string[] {
	const refs: string[] = [];
	for (const group of groupWatches(entries)) {
		group.watches.forEach((entry, index) => refs.push(compactWatchRef(entry, index === 0)));
	}
	if (refs.length > 0) refs[0] = `📡 ${refs[0]}`;
	return refs;
}

/**
 * Format a footer status line for a single watch: the watched resource as a
 * short hyperlink, with emoji indicators for each issue type.
 *
 * A caller with several watches wants `formatCompactFooterRefs`, which names
 * each repository once instead of repeating it on every watch.
 */
export function formatFooterStatus(config: MonitorConfig, state: MonitorState | null): string {
	const ref = formatWatchRef(config);
	const indicators = watchIndicators(config, state);
	return indicators.length > 0 ? `📡 ${ref} ${indicators}` : `📡 ${ref}`;
}

/**
 * Build the detailed human-readable status block for a single monitor (used by
 * `/ghpr-monitor status` and the `status` tool action).
 */
export function formatMonitorStatusLine(
	config: MonitorConfig,
	state: MonitorState | null,
	now: Date = new Date(),
): string {
	const url =
		config.resourceType === "run"
			? `https://${config.host}/${config.owner}/${config.repo}/actions/runs/${config.runId}`
			: config.resourceType === "issue"
				? `https://${config.host}/${config.owner}/${config.repo}/issues/${config.number}`
				: `https://${config.host}/${config.owner}/${config.repo}/pull/${config.number}`;
	const autoMergeTag = config.autoMerge && config.resourceType === "pr" ? " 🔀auto-merge" : "";
	const wakeTag = config.wakeOn?.length ? ` ⏰wake:${config.wakeOn.join(",")}` : "";
	const header = `Monitoring ${url} (interval: ${config.intervalSec}s${autoMergeTag})${wakeTag}`;
	const ts = state?.lastChecked ? state.lastChecked.toLocaleString() : "unknown";
	const read = state ? describeReading(state, now) : "";

	if (!state) return `${header}\n  No status update received yet.`;

	if (config.resourceType === "run") {
		const conclusion = state.runConclusion ? `, conclusion: ${state.runConclusion}` : "";
		return `${header}\n  Workflow run status: ${state.runStatus ?? "—"}${conclusion}\n  Last checked: ${ts} (${read})`;
	}

	const parts: string[] = [];
	if (state.hasConflict) parts.push("⚠️ Merge conflicts");
	if (state.failingChecks.length > 0) parts.push(`❌ Failing CI: ${state.failingChecks.join(", ")}`);
	if (state.unresolvedThreads > 0) parts.push(`💬 ${state.unresolvedThreads} unresolved thread(s)`);
	if (state.generalComments > 0) parts.push(`💭 ${state.generalComments} general comment(s)`);
	if (parts.length === 0) {
		return `${header}\n  ✨ Open, all clear (${read})`;
	}
	return `${header}\n  ${parts.join("\n  ")}\n  Last checked: ${ts} (${read})`;
}

/**
 * describeReading says how old the last reading is, and whether the stream it
 * came from is currently down (gh-monitor#246). A status line that says only
 * "open, all clear" cannot be told apart from a fresh one after the stream
 * dropped, which is how a merged pull request read as open.
 */
function describeReading(state: MonitorState, now: Date): string {
	const age = state.lastChecked ? humanAge(now.getTime() - state.lastChecked.getTime()) : "";
	const read = age ? `read ${age}` : "nothing read yet";
	if (!state.connection) return read;

	const since = clockOf(state.connection.since);
	const cause =
		state.connection.cause === "closed"
			? "the daemon closed the stream"
			: state.connection.cause === "broken"
				? "the stream broke"
				: "the stream ended";
	const when = since ? ` since ${since}` : "";
	return `${read}; reconnecting${when}, ${cause}`;
}

/** clockOf renders an RFC 3339 timestamp as a local wall clock time, or "". */
function clockOf(rfc3339: string | undefined): string {
	if (!rfc3339) return "";
	const at = new Date(rfc3339);
	if (Number.isNaN(at.getTime())) return "";
	return at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

/**
 * humanAge renders a duration as a short age: "just now", "4 min ago", "3 h
 * ago", "2 days ago". A duration under a minute is "just now", because an
 * age measured in seconds reads as precision the reading does not have.
 */
export function humanAge(ms: number): string {
	if (!Number.isFinite(ms)) return "just now";
	const secs = Math.max(0, Math.round(ms / 1000));
	if (secs < 60) return "just now";
	const mins = Math.round(secs / 60);
	if (mins < 60) return `${mins} min ago`;
	const hours = Math.round(mins / 60);
	if (hours < 48) return `${hours} h ago`;
	return `${Math.round(hours / 24)} days ago`;
}