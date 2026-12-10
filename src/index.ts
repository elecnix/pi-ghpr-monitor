/**
 * pi-ghpr-monitor — Pi extension that monitors GitHub PRs.
 *
 * This is now a **thin adapter** around the `gh monitor` CLI
 * (https://github.com/elecnix/gh-monitor). Instead of re-implementing PR/issue/
 * run polling, snapshotting, change-diffing, and notification rendering in
 * TypeScript (the old analyzer.ts / run-monitor.ts / poll-loop trio, ~2000
 * lines), the adapter shells out to `gh monitor <selector>`, which
 * streams one NDJSON event per genuinely-new change and auto-stops on
 * merge/close/run-completion. The adapter:
 *
 *   - parses user-supplied PR/issue/run selectors (keys.ts),
 *   - spawns `gh monitor` and relays each event into the Pi session
 *     (gh-monitor-bridge.ts),
 *   - renders events for pi-tui (Text/Markdown) and the agent (render.ts),
 *   - delegates notification templates to `gh monitor prefs` and keeps the
 *     Pi-only prefs (disableMergeTool, prCreateNudge, ciGreenMerge) in
 *     adapter-prefs.ts,
 *   - owns the Pi-harness integration the CLI can't do itself: the
 *     `/ghpr-monitor` command, the `ghpr-monitor` tool, the steering prompt,
 *     the custom message renderer, the footer status, turn-batching (queue
 *     events while the agent is working, flush on turn_end), the `gh pr create`
 *     hook, and the auto-merge nudge on CI-green.
 *
 * Registers:
 *   /ghpr-monitor [!|start|on|off|status|check|merge|owner/repo#number|<URL>] — user command
 *   ghpr-monitor — LLM-callable tool
 *
 * Monitors come back after a Pi restart: each one is recorded in the session
 * (session-monitors.ts) and re-armed on session_start.
 */

import type { AgentToolResult, ExtensionAPI, ExtensionUIContext, MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Type } from "@earendil-works/pi-ai";
import type { Static } from "@sinclair/typebox";
import * as path from "node:path";
import { Text, Box, visibleWidth, truncateToWidth } from "@earendil-works/pi-tui";

import {
	type MonitorConfig,
	type ResourceType,
	type ParsedSelector,
	type ParsedRun,
	parsePRUrl,
	parseIssueUrl,
	parsePRShorthand,
	parseRunUrl,
	prKey,
	runKey,
	monitorKey,
	resourceUrl,
} from "./keys";
import {
	type Notification,
	type MonitorState,
	emptyMonitorState,
	updateStateFromNotification,
	noteReading,
	linkifyPRRefs,
	formatFooterStatus,
	formatCompactFooterRefs,
	layoutWatchRefs,
	WATCH_REF_MAX_LINES,
	formatMonitorStatusLine,
	type NotificationEvidence,
	notificationEvidence,
} from "./render";
import {
	type MonitorHandle,
	spawnMonitor,
	spawnOnce,
	resetInstance,
	prefsGet,
	prefsSet,
	prefsReset,
	prefsPath,
} from "./gh-monitor-bridge";
import {
	type AdapterPrefs,
	loadAdapterPrefs,
	saveAdapterPrefs,
	getAdapterPref,
	interpolatePref,
	adapterPrefsPath,
	DEFAULT_CI_GREEN_MERGE,
	DEFAULT_DISABLE_MERGE_TOOL,
} from "./adapter-prefs";
import { setSessionId, enableDebug, disableDebug, isDebugEnabled, closeLogger, log, getLogPath } from "./logger";
import {
	type MonitorEntryData,
	type PersistedDeployState,
	type SessionEntryLike,
	type UnwatchReason,
	MONITOR_ENTRY_TYPE,
	restorableMonitors,
	instanceName,
} from "./session-monitors";
import { isPRCreateCommand, parsePRUrlsFromOutput, createPRCreateNudge } from "./pr-create-hook";
import { isIssueCreateCommand, parseIssueUrlsFromOutput, createIssueCreateNudge } from "./issue-create-hook";
import { type FailureLogInfo, headCommitOid, fetchFailureLogsForCommit, formatFailureLogBlock } from "./failure-logs";
import { type GateResult, CheckGate, ghHeadSource, isGatedKind } from "./check-gate";
import {
	type DeploymentSnapshot,
	allDeploymentsTerminal,
	formatDeploymentUpdate,
	fetchDeploymentsForSha,
	fetchMergedHeadOid,
} from "./deployments";

// ---------------------------------------------------------------------------
// Post-merge deployment tracking (#85)
// ---------------------------------------------------------------------------

/** Consecutive empty deployment polls before giving up (repo doesn't use deployments). */
const MAX_DEPLOY_EMPTY_POLLS = 3;
/** Consecutive deployment poll errors before giving up (e.g. gh unavailable). */
const MAX_DEPLOY_ERRORS = 5;

// ---------------------------------------------------------------------------
// Active monitor entry
// ---------------------------------------------------------------------------

export interface ActiveMonitor {
	config: MonitorConfig;
	handle: MonitorHandle | null;
	state: MonitorState;
	lastSentUpdate: string | null;
	lastNudgeTime: number;
	/** True once the ci-green auto-merge nudge has fired for this commit cycle. */
	autoMergeNotified: boolean;
	/** Set when the monitor exited (so late events are ignored). */
	exited: boolean;
	/** Post-merge deployment tracking state (#85), or null while the monitor
	 *  is still watching the PR itself. Once set, the adapter polls deployment
	 *  statuses on the merged head SHA (gh monitor has auto-stopped). */
	deployTracking: DeployTrackingState | null;
	/**
	 * True for a monitor re-armed from the session branch (`session_start` or
	 * `/ghpr-monitor on`), whose resume notice already announced it, so its
	 * first poll must not announce it a second time. A monitor started by the
	 * tool or the command keeps this false: its `first-poll` message is the
	 * one start notification.
	 */
	suppressFirstPoll: boolean;
	/**
	 * API surface of the current `degraded` episode ("graphql", "rest", …),
	 * or null when the last poll succeeded. Used to surface a degraded event
	 * only once per episode — the CLI re-emits it on every failed poll.
	 */
	lastDegradedSurface: string | null;
	/** Head-commit OID the failureLogs cache was fetched for (#93). */
	failureLogsOid: string | null;
	/** Cached failure-log snippets for failureLogsOid (#93). */
	failureLogs: FailureLogInfo[];
	/** True while a failure-log fetch is in flight (dedupes concurrent events). */
	failureLogsFetching: boolean;
	/**
	 * The check gate (#143): a failure notice describes the current head, so
	 * check events are checked against it. Null for a workflow-run monitor,
	 * which has no head or checks to gate.
	 */
	gate: CheckGate | null;
	/**
	 * Events the gate handles are serialized through this chain, so a
	 * `ci-all-green` never overtakes the failing-checks event it supersedes.
	 */
	checkChain: Promise<void>;
}

interface DeployTrackingState {
	/** Merged head commit SHA whose deployments are being watched. */
	sha: string;
	/** Pending next-poll timer (cleared on stop/shutdown). */
	timer: ReturnType<typeof setTimeout> | null;
	/** Last deployment snapshots, for transition diffing. */
	lastSnapshots: DeploymentSnapshot[] | null;
	/** Consecutive polls with zero deployments (grace period). */
	emptyPolls: number;
	/** Consecutive poll errors. */
	errorCount: number;
	/** Set when tracking ended or was cancelled. */
	stopped: boolean;
}

function createActiveMonitor(config: MonitorConfig, opts: { restore?: boolean } = {}): ActiveMonitor {
	return {
		config,
		handle: null,
		state: emptyMonitorState(),
		lastSentUpdate: null,
		lastNudgeTime: 0,
		autoMergeNotified: false,
		exited: false,
		deployTracking: null,
		suppressFirstPoll: opts.restore === true,
		lastDegradedSurface: null,
		failureLogsOid: null,
		failureLogs: [],
		failureLogsFetching: false,
		gate: config.resourceType === "pr"
			? new CheckGate(ghHeadSource(config), { label: `${config.owner}/${config.repo}#${config.number}` })
			: null,
		checkChain: Promise.resolve(),
	};
}

/**
 * Extract the (short) commit OID from a `new-commit` Notification, preferring
 * the explicit `commit_short_oid` field and falling back to the tail of
 * `commit_url`. Returns null when neither is present.
 */
function commitOidOf(n: Notification): string | null {
	if (n.commit_short_oid) return n.commit_short_oid;
	if (n.commit_url) {
		const m = n.commit_url.match(/\/commit\/([0-9a-f]{7,40})$/i);
		if (m) return m[1]!;
	}
	return null;
}

// ---------------------------------------------------------------------------
// Main extension
// ---------------------------------------------------------------------------

export default function ghprMonitorExtension(pi: ExtensionAPI) {
	const monitors: Map<string, ActiveMonitor> = new Map();
	const nudgedPRKeys: Set<string> = new Set();
	const nudgedIssueKeys: Set<string> = new Set();
	let agentTurnActive = false;
	let queuedUpdates: Array<{ concise: string; detailed: string; host: string; monitorKey: string; wake: boolean; refKind: "pr" | "issue"; stale?: () => boolean; evidence?: NotificationEvidence }> = [];
	let queuedPrCreateNudges: Array<{ message: string; host: string }> = [];
	let queuedIssueCreateNudges: Array<{ message: string; host: string }> = [];
	let uiCtx: ExtensionUIContext | undefined;
	/** Pi session id, set on session_start. Scopes `gh monitor --instance` names. */
	let sessionId: string | null = null;

	// For testing: allow pointing the bridge at a mock binary / reducing interval.
	// (GH_MONITOR_BIN is read directly by the bridge; no env wiring needed here.)
	const MOCK_INTERVAL_SECS = process.env.GHPR_MONITOR_INTERVAL_SECS ? parseInt(process.env.GHPR_MONITOR_INTERVAL_SECS, 10) : undefined;

	// In-memory pi-specific prefs, loaded on startup.
	let currentAdapterPrefs: AdapterPrefs = loadAdapterPrefs();
	log(`Loaded adapter prefs: ${JSON.stringify(currentAdapterPrefs)}`);

	const STEERING_PROMPT = `You have access to the ghpr-monitor tool. When the user asks you to watch or monitor a PR, use ghpr-monitor with action "start" to begin monitoring. The tool has actions: start, status, check, merge, stop, and preferences. Multiple PRs/runs can be monitored simultaneously. You can stop monitoring with action='stop' — but treat stopping as an explicit last resort: only stop a monitor when it is known to be obsolete or redundant (e.g. the same resource is already monitored elsewhere, or the task that needed it is done). The user can also stop via /ghpr-monitor off (stops all) or /ghpr-monitor off <PR> (stops specific). The user can also run /ghpr-monitor check to trigger an immediate poll (all PRs or a specific one). You will receive PR status updates as notifications. The url parameter accepts GitHub PR URLs or shorthand like "owner/repo#123". To watch a standalone GitHub Actions workflow run by id, pass run_id with owner+repo (no pr_number): the monitor polls the run until status becomes "completed", then auto-stops and notifies with the conclusion (success, failure, cancelled, etc.). Use action='preferences' to view or update notification prompt preferences. Calling with no value shows current preferences (with defaults); providing a value in JSON writes new preferences. Set a key to null to reset it to default. Use action='merge' to toggle auto-merge when CI passes (if not disabled by the disableMergeTool preference). When enabled, the monitor will notify you to merge the PR once CI turns green. Notifications start a turn by default — every event wakes you, so a red check, a review comment or a merge reaches you without the user prompting you. Pass wakeOn to narrow waking to the event kinds you name, or wakeOn=[] to make a monitor informational-only, where events surface on your next turn instead.`;

	// Custom message renderer for "ghpr-monitor" messages — shows only the
	// concise summary in the TUI; the agent receives the full content via the
	// custom message appended to the LLM history by sendPRNotification().
	pi.registerMessageRenderer<{ concise: string }>("ghpr-monitor", (message, _options, theme) => {
		const concise = message.details?.concise ?? (typeof message.content === "string" ? message.content : "");
		const box = new Box(1, 0, (t: string) => theme.bg("customMessageBg", t));
		box.addChild(new Text(concise, 0, 0));
		return box;
	});

	// Inject the steering prompt so the LLM knows about the tool.
	pi.on("before_agent_start", async (event, _ctx) => {
		return { systemPrompt: event.systemPrompt + "\n\n" + STEERING_PROMPT };
	});

	// Store the session ID (debug logging, instance names), then re-arm the
	// monitors this session recorded. Runs on startup, /reload, /resume and
	// fork alike: every one of them begins with an empty monitor map.
	pi.on("session_start", async (_event, ctx) => {
		const sessionFile = ctx.sessionManager.getSessionFile();
		const id = sessionFile ? path.basename(sessionFile, path.extname(sessionFile)) : `ephemeral-${Date.now()}`;
		setSessionId(id);
		sessionId = ctx.sessionManager.getSessionId?.() || id;
		if (ctx.ui) uiCtx = ctx.ui;
		const resumed = resumeMonitors(ctx.sessionManager.getBranch() as SessionEntryLike[]);
		if (resumed.length > 0) announceResumed(resumed);
	});

	/**
	 * Deliver a monitor notification to the TUI (CustomMessage, concise
	 * summary via the ghpr-monitor renderer) and the agent's LLM context
	 * (full detailed body).
	 *
	 * Delivery modes:
	 * - Wake (the default): the message is sent with deliverAs "followUp" +
	 *   triggerTurn, so it starts a turn when the agent is idle and is
	 *   delivered right after the current turn when it is mid-work — never an
	 *   interrupt.
	 * - Informational (the `wakeOn: []` opt-out, and first-poll): a plain
	 *   custom message — shown in the TUI and appended to the conversation
	 *   history; the agent sees it on its next turn without being woken.
	 * - deliverAs "steer": reserved for the deliberate PR/issue create-hook
	 *   nudges, which must always reach the agent in direct response to its
	 *   own action.
	 *
	 * While the agent is mid-turn, callers queue and flush at turn_end (see
	 * deliver()). See render.ts/linkifyPRRefs for the format split.
	 */
	function sendPRNotification(concise: string, detailed: string, options?: { deliverAs?: "steer"; host?: string; refKind?: "pr" | "issue"; displayOnly?: boolean; wake?: boolean; evidence?: NotificationEvidence }) {
		const delivery = options?.deliverAs;
		const linkifyHost = options?.host ?? "github.com";
		const refKind = options?.refKind ?? "pr";
		const markdownDetailed = linkifyPRRefs(detailed, linkifyHost, "markdown", refKind);
		const linkifiedConcise = linkifyPRRefs(concise, linkifyHost, "osc8", refKind);

		if (!options?.displayOnly && delivery) {
			pi.sendUserMessage(markdownDetailed, { deliverAs: delivery });
		}

		// Wake delivery (monitor's wakeOn matched): a single custom message
		// that starts a turn when the agent is idle and is delivered after the
		// current turn when it is mid-work — never an interrupt. Informational
		// delivery (no wake) appends the message without triggering anything.
		pi.sendMessage({
			customType: "ghpr-monitor",
			content: markdownDetailed,
			display: !delivery || options?.displayOnly ? true : false,
			// The rendered text alone cannot be checked against anything; the
			// evidence names the head and the checks the verdict rested on
			// (pi-ghpr-monitor#147).
			details: { concise: linkifiedConcise, ...(options?.evidence ? { evidence: options.evidence } : {}) },
		}, options?.wake ? { deliverAs: "followUp", triggerTurn: true } : undefined);
	}

	// Track agent turn state to avoid spamming updates while the LLM is working.
	pi.on("turn_start", () => {
		agentTurnActive = true;
	});

	pi.on("turn_end", () => {
		agentTurnActive = false;
		if (queuedUpdates.length > 0) {
			for (const u of queuedUpdates) {
				// A notice that waited out a turn is delivered only if what it
				// describes is still true (a merge during the turn retires it).
				if (u.stale?.()) continue;
				sendPRNotification(u.concise, u.detailed, { host: u.host, refKind: u.refKind, wake: u.wake, evidence: u.evidence });
			}
			queuedUpdates = [];
		}
		if (queuedPrCreateNudges.length > 0) {
			for (const nudge of queuedPrCreateNudges) {
				sendPRNotification(nudge.message, nudge.message, { deliverAs: "steer", host: nudge.host });
			}
			queuedPrCreateNudges = [];
		}
		if (queuedIssueCreateNudges.length > 0) {
			for (const nudge of queuedIssueCreateNudges) {
				sendPRNotification(nudge.message, nudge.message, { deliverAs: "steer", host: nudge.host });
			}
			queuedIssueCreateNudges = [];
		}
		// Wake footers
		updateFooter();
	});

	// Shutdown ends every watch's process group but records nothing: the
	// session's watch entries stay live so the next session_start re-arms them.
	pi.on("session_shutdown", async () => {
		log("Session shutdown event received");
		teardownMonitors();
		closeLogger();
	});

	// PR create hook: detect `gh pr create` and nudge the LLM to monitor.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash") return;
		const input = event.input as { command?: string } | undefined;
		const command = input?.command;
		if (!command || !isPRCreateCommand(command)) return;
		if (event.isError) {
			log(`PR create hook: gh pr create failed, skipping nudge`);
			return;
		}
		const content = Array.isArray(event.content)
			? event.content.map((c) => ("text" in c ? c.text : "")).join("\n")
			: String(event.content ?? "");
		const prs = parsePRUrlsFromOutput(content);
		if (prs.length === 0) return;

		const nudgeTemplate = getAdapterPref("prCreateNudge", currentAdapterPrefs) as string | undefined;
		for (const pr of prs) {
			const key = prKey(pr.owner, pr.repo, pr.number, pr.host);
			if (monitors.has(key) || nudgedPRKeys.has(key)) continue;
			nudgedPRKeys.add(key);
			const message = createPRCreateNudge(pr, nudgeTemplate);
			log(`PR create hook: queueing nudge for ${key}`);
			queuedPrCreateNudges.push({ message, host: pr.host });
		}
	});

	// Issue create hook: detect `gh issue create` and nudge the LLM to monitor.
	pi.on("tool_result", async (event) => {
		if (event.toolName !== "bash") return;
		const input = event.input as { command?: string } | undefined;
		const command = input?.command;
		if (!command || !isIssueCreateCommand(command)) return;
		if (event.isError) {
			log(`Issue create hook: gh issue create failed, skipping nudge`);
			return;
		}
		const content = Array.isArray(event.content)
			? event.content.map((c) => ("text" in c ? c.text : "")).join("\n")
			: String(event.content ?? "");
		const issues = parseIssueUrlsFromOutput(content);
		if (issues.length === 0) return;

		const nudgeTemplate = getAdapterPref("issueCreateNudge", currentAdapterPrefs) as string | undefined;
		for (const issue of issues) {
			const key = prKey(issue.owner, issue.repo, issue.number, issue.host);
			if (monitors.has(key) || nudgedIssueKeys.has(key)) continue;
			nudgedIssueKeys.add(key);
			const message = createIssueCreateNudge(issue, nudgeTemplate);
			log(`Issue create hook: queueing nudge for ${key}`);
			queuedIssueCreateNudges.push({ message, host: issue.host });
		}
	});

	// -----------------------------------------------------------------------
	// Monitor lifecycle
	// -----------------------------------------------------------------------

	// -----------------------------------------------------------------------
	// Session persistence (session-monitors.ts)
	// -----------------------------------------------------------------------

	function persist(data: MonitorEntryData): void {
		try {
			pi.appendEntry(MONITOR_ENTRY_TYPE, data);
		} catch (err) {
			log(`Could not record ${data.op} for ${data.key}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}

	/** Record a monitor's current config (and deployment state) as live. */
	function persistWatch(key: string, mon: ActiveMonitor): void {
		const dt = mon.deployTracking;
		const deploy: PersistedDeployState | undefined = dt && dt.sha ? { sha: dt.sha, snapshots: dt.lastSnapshots } : undefined;
		persist({ op: "watch", key, config: mon.config, ...(deploy ? { deploy } : {}) });
	}

	function monitorInstance(key: string): string | undefined {
		return sessionId ? instanceName(sessionId, key) : undefined;
	}

	/**
	 * Remove a monitor for good: drop it from the map, record that it must not
	 * be re-armed, and delete its stored gh monitor snapshot.
	 */
	function forgetMonitor(key: string, mon: ActiveMonitor, reason: UnwatchReason): void {
		if (monitors.get(key) !== mon) return;
		monitors.delete(key);
		persist({ op: "unwatch", key, reason });
		const instance = monitorInstance(key);
		if (instance) resetInstance(instance);
		updateFooter();
	}

	/**
	 * Start every monitor the session branch records as live and that is not
	 * already running. Returns the keys it started.
	 */
	function resumeMonitors(entries: readonly SessionEntryLike[]): string[] {
		const resumed: string[] = [];
		for (const r of restorableMonitors(entries)) {
			const key = monitorKey(r.config);
			if (monitors.has(key)) continue;
			if (r.deploy) resumeDeployTracking(key, r.config, r.deploy);
			else startMonitor(r.config, { restore: true });
			resumed.push(key);
		}
		if (resumed.length > 0) log(`Resumed monitors: ${resumed.join(", ")}`);
		return resumed;
	}

	/** Tell the TUI and the agent which monitors came back. Never starts a turn. */
	function announceResumed(keys: string[]): void {
		const urls = keys.map((k) => {
			const mon = monitors.get(k);
			return mon ? resourceUrl(mon.config) : k;
		});
		const concise = `🔁 Resumed monitoring ${keys.length} resource(s): ${keys.join(", ")}`;
		const detailed = `${concise}\n\n${urls.join("\n")}\n\nThese monitors were running when the session last stopped. Changes made while Pi was not running arrive as new events; events already reported are not repeated.`;
		pi.sendMessage({ customType: "ghpr-monitor", content: detailed, display: true, details: { concise } });
	}

	function startMonitor(config: MonitorConfig, opts: { restore?: boolean } = {}): { key: string; message: string; alreadyMonitoring?: boolean } {
		const key = monitorKey(config);
		log(`Starting monitor: ${key} (interval: ${config.intervalSec}s, type: ${config.resourceType})`);

		if (monitors.has(key)) {
			return { key, message: `Already monitoring ${resourceUrl(config)}. Stop it via action='stop' or /ghpr-monitor off ${key}.`, alreadyMonitoring: true };
		}

		const mon = createActiveMonitor(config, opts);
		monitors.set(key, mon);
		updateFooter();

		if (!opts.restore) persistWatch(key, mon);

		mon.handle = spawnMonitor(config, {
			onNotification: (n) => handleNotification(key, mon, n),
			onExit: (code, stderr) => handleExit(key, mon, code, stderr),
		}, { instance: monitorInstance(key) });

		// A monitor a caller just started is confirmed once, by its first-poll
		// message. `restore` marks the other case: a monitor re-armed from the
		// session branch, whose resume notice already announced it, so it must
		// not announce itself again. The flag is set by `createActiveMonitor`,
		// and only `resumeMonitors` — never a tool or command start — passes it.
		return { key, message: `Monitoring ${key}.` };
	}

	/**
	 * Whether a notification of this kind should wake the agent (start a
	 * turn) for this monitor. Waking is the default: a monitor that names no
	 * kinds wakes on every event. A non-empty `wakeOn` list narrows it to the
	 * kinds it names (case-insensitive, or "*" for all), and an explicitly
	 * empty list is the opt-out. first-poll never wakes — it is the initial
	 * state snapshot, not a change.
	 */
	function shouldWake(mon: ActiveMonitor, type: string): boolean {
		if (type === "first-poll") return false;
		// A superseded run asks nothing of the reader: it is a statement that a
		// cancellation replaced a check, not a defect to fix. It still wakes a
		// watch that names it. (check-gate.ts, #143)
		if (type === "run-superseded") return mon.config.wakeOn?.some((k) => k === "*" || k.toLowerCase() === type) ?? false;
		const wakeOn = mon.config.wakeOn;
		if (!wakeOn) return true;
		if (wakeOn.length === 0) return false;
		return wakeOn.some((k) => k === "*" || k.toLowerCase() === type.toLowerCase());
	}

	function handleNotification(key: string, mon: ActiveMonitor, n: Notification): void {
		if (mon.exited) return;

		// A merged or closed pull request is not a watch any more (#143): once
		// the gate has seen that, nothing about it is news. The terminal event
		// itself still arrives, because it is what says the watch is over.
		if (mon.gate?.ended && n.type !== "merged" && n.type !== "closed" && n.type !== "issue-closed") return;

		// Suppress duplicate new-commit notifications. The persistent `gh monitor`
		// process emits each commit once, but a concurrent `gh monitor --once`
		// (from /ghpr-monitor check, see forceCheck) is stateless and may emit
		// the same commit. Whichever path delivers first records the OID in
		// mon.state.lastCommitOid; the other path skips it.
		if (n.type === "new-commit") {
			const oid = commitOidOf(n);
			if (oid) {
				if (mon.state.lastCommitOid === oid) return;
				mon.state.lastCommitOid = oid;
			}
		}

		// Degraded events are infrastructure diagnostics: the CLI re-emits
		// `degraded` on EVERY failed poll while an API surface stays down
		// (throttled only by its own backoff), so a rate-limit outage would
		// otherwise spam the agent's context. Surface the first event of an
		// episode; any non-degraded event (a successful poll) ends the episode
		// so a later re-degradation is surfaced again. Delivered through the
		// same informational path as other notifications (no turn trigger).
		//
		// The watch's own stream notices are exempt (gh-monitor#246): each one
		// is a transition the status line depends on, and swallowing the
		// "restored" notice because "lost" already named the same surface left
		// the line saying reconnecting long after the stream came back. They
		// also leave an API-degradation episode alone: a stream notice neither
		// opens one nor proves a degraded surface recovered, so it must not
		// make the next failed poll look like a new episode.
		if (n.connection) {
			// stream notice: not part of an API-degradation episode
		} else if (n.type === "degraded") {
			const surface = n.degraded_surface ?? "api";
			if (mon.lastDegradedSurface === surface) return;
			mon.lastDegradedSurface = surface;
		} else {
			mon.lastDegradedSurface = null;
		}

		// Check events describe a commit (#143): the gate decides whether this
		// head still carries the failure, and turns a cancelled or skipped run
		// into its own kind. Other events are recorded as they are, but the gate
		// still sees them, because a new commit invalidates its reading and a
		// merge or close ends it.
		mon.gate?.observe(n);
		if (mon.gate && isGatedKind(n.type)) {
			void handleGatedEvent(key, mon, n);
			return;
		}

		updateStateFromNotification(mon.state, n);
		updateFooter();

		const config = mon.config;
		const host = config.host;
		const refKind = config.resourceType === "issue" ? "issue" : "pr";
		const concise = n.message;
		const detailed = n.detail ? `${n.message}\n\n${n.detail}` : n.message;
		const wake = shouldWake(mon, n.type);

		// first-poll is informational: TUI-only, no agent turn. It is also the
		// one start notification for a monitor a tool or command just started;
		// only a monitor the resume notice already announced is skipped here.
		if (n.type === "first-poll") {
			if (!mon.suppressFirstPoll) {
				pi.sendMessage({
					customType: "ghpr-monitor",
					content: linkifyPRRefs(detailed, host, "markdown", refKind),
					display: true,
					details: { concise: linkifyPRRefs(concise, host, "osc8", refKind), evidence: notificationEvidence(n) },
				});
			}
			return;
		}

		// Auto-merge nudge on CI-green (PRs only, once per green cycle).
		if (n.type === "ci-all-green" && config.autoMerge && !mon.autoMergeNotified) {
			mon.autoMergeNotified = true;
			const vars = makePrefVars(config, n);
			const mergeMsg = interpolatePref(
				getAdapterPref("ciGreenMerge", currentAdapterPrefs) as string,
				vars,
			);
			deliver(concise, `${detailed}\n\n${mergeMsg}`, host, key, wake, refKind, undefined, notificationEvidence(n));
			mon.lastSentUpdate = concise;
			mon.lastNudgeTime = Date.now();
			return;
		}

		// A failing-checks or new-commit event resets the auto-merge flag so a
		// later green can nudge again.
		if (n.type === "new-failing-checks" || n.type === "new-commit") {
			mon.autoMergeNotified = false;
		}

		// CI failure log enrichment (#93): before delivering a failing-checks
		// event, fetch failed-job names and truncated log snippets so the agent
		// can diagnose without an extra `gh run view` turn. Best-effort — on any
		// failure the event is delivered without snippets.
		if (n.type === "new-failing-checks") {
			void deliverFailingChecksWithLogs(key, mon, n);
			return;
		}

		// Post-merge deployment monitoring (#85): deliver the merged event, then
		// — when opted in — transition this monitor into deployment tracking
		// instead of dying with gh monitor's auto-stop.
		if (n.type === "merged") {
			deliver(concise, detailed, host, key, wake, refKind, undefined, notificationEvidence(n));
			mon.lastSentUpdate = concise;
			mon.lastNudgeTime = Date.now();
			if (config.resourceType === "pr" && config.trackDeployments) {
				startDeployTracking(key, mon);
			}
			return;
		}

		deliver(concise, detailed, host, key, wake, refKind, undefined, notificationEvidence(n));
		mon.lastSentUpdate = concise;
		mon.lastNudgeTime = Date.now();
	}

	/**
	 * Relay one check event through the gate (#143). Gated events run in
	 * arrival order: a `ci-all-green` must not overtake the failing-checks event
	 * of the same poll, and a merge must close the gate before a queued failure
	 * is delivered.
	 */
	function handleGatedEvent(key: string, mon: ActiveMonitor, n: Notification): void {
		const gate = mon.gate;
		if (!gate) return;
		mon.checkChain = mon.checkChain.then(async () => {
			if (mon.exited) return;
			const result: GateResult = await gate.pass(n);
			// The read awaited, so the watch may have stopped in the meantime: the
			// head read may say the pull request is over, and the user may have
			// stopped the watch. Either way no notice of this event may be
			// delivered.
			if (mon.exited || mon.gate?.ended) return;
			applyGateResult(key, mon, n, result);
		}).catch((err) => {
			log(`Check gate error for ${key}: ${err instanceof Error ? err.message : String(err)}`);
		});
	}

	/**
	 * Drop the checks a gated event found green on the head. They are not
	 * failing any more, whether or not the event carried news, so the footer
	 * must stop saying they are.
	 */
	function applyResolved(mon: ActiveMonitor, result: GateResult): void {
		if (result.resolved.length === 0) return;
		const resolved = new Set(result.resolved);
		mon.state.failingChecks = mon.state.failingChecks.filter((c) => !resolved.has(c));
	}

	/** Fold and deliver what the gate made of an event. */
	function applyGateResult(key: string, mon: ActiveMonitor, n: Notification, result: GateResult): void {
		applyResolved(mon, result);
		if (result.notices.length === 0) {
			// The event described a commit the head has moved past. It is still a
			// successful reading of the target, so the status line stays fresh
			// without any of its flags moving.
			noteReading(mon.state, n);
			updateFooter();
			return;
		}
		for (const notice of result.notices) {
			if (!allowedByWatch(mon, notice.type)) continue;
			updateStateFromNotification(mon.state, notice);
			deliverGatedNotice(key, mon, notice);
		}
		updateFooter();
	}

	/**
	 * Run one gated event through the monitor's own chain, so a one-shot check
	 * and the poll loop cannot interleave: the chain's order is the order the
	 * events arrived in, which is what makes `ci-all-green` land after the
	 * failing-checks event it supersedes.
	 */
	function passInOrder(
		mon: ActiveMonitor | undefined,
		gate: CheckGate,
		n: Notification,
		opts: { fresh?: boolean } = {},
	): Promise<GateResult> {
		if (!mon || mon.gate !== gate) return gate.pass(n, opts);
		const run = mon.checkChain.then(() => gate.pass(n, opts));
		mon.checkChain = run.then(() => undefined, () => undefined);
		return run;
	}

	/**
	 * Whether the monitor's `events` allowlist admits a notice the gate made.
	 * `gh monitor` applies the allowlist to what it emits, and `run-superseded`
	 * is the adapter's own kind, so the adapter has to apply it here: a watch
	 * that asked for a subset must not receive a kind the subset leaves out.
	 */
	function allowedByWatch(mon: ActiveMonitor, type: string): boolean {
		const events = mon.config.events;
		if (!events || events.length === 0) return true;
		return events.some((k) => k === "*" || k.toLowerCase() === type.toLowerCase());
	}

	/** Deliver one notice the gate produced, with the enrichments each kind gets. */
	function deliverGatedNotice(key: string, mon: ActiveMonitor, n: Notification): void {
		const config = mon.config;
		const refKind = config.resourceType === "issue" ? "issue" : "pr";
		const concise = n.message;
		let detailed = n.detail ? `${n.message}\n\n${n.detail}` : n.message;

		// The same auto-merge nudge the ungated path sends: a green notice is
		// gated too, so this branch is where a watch that asked for a merge
		// prompt gets it.
		if (n.type === "ci-all-green" && config.autoMerge && !mon.autoMergeNotified) {
			mon.autoMergeNotified = true;
			const mergeMsg = interpolatePref(
				getAdapterPref("ciGreenMerge", currentAdapterPrefs) as string,
				makePrefVars(config, n),
			);
			detailed = `${detailed}\n\n${mergeMsg}`;
		}

		// A failure resets the auto-merge flag so a later green can nudge again.
		if (n.type === "new-failing-checks") {
			mon.autoMergeNotified = false;
			void deliverFailingChecksWithLogs(key, mon, n);
			return;
		}

		deliver(concise, detailed, config.host, key, shouldWake(mon, n.type), refKind,
			() => mon.exited || mon.gate?.ended === true, notificationEvidence(n));
		mon.lastSentUpdate = concise;
		mon.lastNudgeTime = Date.now();
	}

	/**
	 * Deliver a `new-failing-checks` event, enriched with failure-log snippets
	 * when they can be fetched (#93). Cached per head-commit OID so repeated
	 * events for the same commit don't re-fetch; fully defensive.
	 */
	async function deliverFailingChecksWithLogs(key: string, mon: ActiveMonitor, n: Notification): Promise<void> {
		const config = mon.config;
		const concise = n.message;
		const baseDetailed = n.detail ? `${n.message}\n\n${n.detail}` : n.message;
		let detailed = baseDetailed;

		try {
			const oid = n.head_sha ?? await headCommitOid(config);
			if (oid && !mon.failureLogsFetching) {
				if (mon.failureLogsOid !== oid) {
					mon.failureLogsOid = oid;
					mon.failureLogsFetching = true;
					try {
						mon.failureLogs = await fetchFailureLogsForCommit(`${config.owner}/${config.repo}`, oid);
					} finally {
						mon.failureLogsFetching = false;
					}
				}
				if (mon.failureLogs.length > 0) {
					detailed = `${baseDetailed}\n${formatFailureLogBlock(mon.failureLogs)}`;
				}
			}
		} catch (err) {
			// Degrade gracefully: notification still goes out without snippets.
			log(`Failure-log extraction error for ${key}: ${err instanceof Error ? err.message : String(err)}`);
		}

		// The logs take time to fetch. If the pull request merged or closed while
		// they were in flight, the failure is no longer news (#143).
		if (mon.exited || mon.gate?.ended) return;

		deliver(concise, detailed, config.host, key, shouldWake(mon, n.type), config.resourceType === "issue" ? "issue" : "pr",
			() => mon.exited || mon.gate?.ended === true, notificationEvidence(n));
		mon.lastSentUpdate = concise;
		mon.lastNudgeTime = Date.now();
	}

	/** Deliver now, or queue for turn_end if the agent is mid-turn. */
	function deliver(concise: string, detailed: string, host: string, monitorKey: string, wake: boolean, refKind: "pr" | "issue" = "pr", stale?: () => boolean, evidence?: NotificationEvidence): void {
		if (agentTurnActive) {
			queuedUpdates.push({ concise, detailed, host, monitorKey, wake, refKind, stale, evidence });
			return;
		}
		sendPRNotification(concise, detailed, { host, refKind, wake, evidence });
	}

	// -------------------------------------------------------------------
	// Post-merge deployment tracking (#85)
	// -------------------------------------------------------------------

	/**
	 * Transition a merged PR monitor into deployment tracking. Resolves the
	 * merged head SHA, then polls the Deployments REST API every intervalSec
	 * until a terminal state, the empty-grace period expires, or errors
	 * accumulate. The polling interval carries over from the PR monitor config.
	 */
	function startDeployTracking(key: string, mon: ActiveMonitor): void {
		const config = mon.config;
		mon.deployTracking = {
			sha: "",
			timer: null,
			lastSnapshots: null,
			emptyPolls: 0,
			errorCount: 0,
			stopped: false,
		};

		void (async () => {
			const prLabel = `${config.owner}/${config.repo}#${config.number}`;
			let sha: string | null = null;
			try {
				sha = await fetchMergedHeadOid(config);
			} catch (err) {
				log(`Deploy tracking: head OID lookup failed for ${key}: ${err instanceof Error ? err.message : String(err)}`);
			}
			const dt = mon.deployTracking;
			if (!sha || !dt || dt.stopped) {
				finishDeployTracking(key, mon, `⚠️ Could not resolve the merged head commit for ${prLabel}; deployment monitoring stopped.`);
				return;
			}
			dt.sha = sha;
			persistWatch(key, mon);
			log(`Deploy tracking: watching deployments on ${sha} for ${key}`);
			const msg = `🔀 ${prLabel} was merged. Watching deployments on ${sha.slice(0, 7)}...`;
			deliver(msg, msg, config.host, key, shouldWake(mon, "deployment-status"));
			await pollDeploymentsOnce(key, mon);
		})();
	}

	/**
	 * One deployment poll cycle. Sends notifications for status transitions
	 * and stops tracking when all deployments reached a terminal state, when
	 * no deployments appear within the grace period (repo doesn't use GitHub
	 * Deployments), or after too many consecutive errors. Schedules the next
	 * poll otherwise.
	 */
	async function pollDeploymentsOnce(key: string, mon: ActiveMonitor): Promise<void> {
		const dt = mon.deployTracking;
		if (!dt || dt.stopped) return;
		const config = mon.config;
		const prLabel = `${config.owner}/${config.repo}#${config.number}`;

		let snapshots: DeploymentSnapshot[];
		try {
			snapshots = await fetchDeploymentsForSha(`${config.owner}/${config.repo}`, dt.sha);
			dt.errorCount = 0;
		} catch (err) {
			dt.errorCount++;
			const errMsg = err instanceof Error ? err.message : String(err);
			log(`Deploy poll error for ${key}: ${errMsg}`);
			uiCtx?.notify(`Deployment poll error for ${prLabel}: ${errMsg}`, "warning");
			if (dt.errorCount >= MAX_DEPLOY_ERRORS) {
				finishDeployTracking(key, mon, `⚠️ Deployment monitoring for ${prLabel} (${dt.sha.slice(0, 7)}) stopped after ${MAX_DEPLOY_ERRORS} consecutive errors: ${errMsg}`);
				return;
			}
			scheduleNextDeployPoll(key, mon);
			return;
		}

		const update = formatDeploymentUpdate(dt.lastSnapshots, snapshots, prLabel);
		const terminal = allDeploymentsTerminal(snapshots);
		if (update) {
			const detailed = terminal
				? `${update}\nAll deployments reached a terminal state. Monitoring stopped.`
				: update;
			deliver(update, detailed, config.host, key, shouldWake(mon, "deployment-status"));
			mon.lastNudgeTime = Date.now();
		}
		dt.lastSnapshots = snapshots;
		// Record the delivered deployment states so a restart diffs from them.
		if (update) persistWatch(key, mon);

		if (snapshots.length === 0) {
			dt.emptyPolls++;
			if (dt.emptyPolls >= MAX_DEPLOY_EMPTY_POLLS) {
				finishDeployTracking(key, mon, `📭 No deployments found for ${prLabel} (${dt.sha.slice(0, 7)}). Monitoring stopped.`);
				return;
			}
		} else {
			dt.emptyPolls = 0;
			if (terminal) {
				// Final transition notification (if any) was already sent above.
				finishDeployTracking(key, mon, null);
				return;
			}
		}

		scheduleNextDeployPoll(key, mon);
	}

	function scheduleNextDeployPoll(key: string, mon: ActiveMonitor): void {
		const dt = mon.deployTracking;
		if (!dt || dt.stopped) return;
		const timer = setTimeout(() => void pollDeploymentsOnce(key, mon), Math.max(10, mon.config.intervalSec) * 1000);
		// Don't keep the process alive just for the next deploy poll.
		timer.unref?.();
		dt.timer = timer;
	}

	/**
	 * Resume deployment tracking recorded in the session (#85). gh monitor
	 * already stopped on the merge, so no child process is started: the
	 * adapter polls deployments on the recorded SHA and diffs against the
	 * recorded snapshots.
	 */
	function resumeDeployTracking(key: string, config: MonitorConfig, deploy: PersistedDeployState): void {
		const mon = createActiveMonitor(config);
		mon.exited = true;
		mon.deployTracking = {
			sha: deploy.sha,
			timer: null,
			lastSnapshots: deploy.snapshots,
			emptyPolls: 0,
			errorCount: 0,
			stopped: false,
		};
		monitors.set(key, mon);
		updateFooter();
		void pollDeploymentsOnce(key, mon);
	}

	/** End deployment tracking: clear the timer, notify, and remove the monitor. */
	function finishDeployTracking(key: string, mon: ActiveMonitor, finalMsg: string | null): void {
		const dt = mon.deployTracking;
		if (dt) {
			dt.stopped = true;
			if (dt.timer) clearTimeout(dt.timer);
			dt.timer = null;
		}
		mon.deployTracking = null;
		if (finalMsg) {
			deliver(finalMsg, finalMsg, mon.config.host, key, true);
		}
		log(`Deploy tracking finished for ${key}${finalMsg ? ": notified" : ""}`);
		forgetMonitor(key, mon, "finished");
	}

	function handleExit(key: string, mon: ActiveMonitor, code: number | null, stderr: string): void {
		if (mon.exited) return;
		mon.exited = true;
		mon.handle = null;
		// gh-monitor auto-stops (exit 0) after emitting the terminal event
		// (merged/closed/run-completed/issue-closed), so a clean exit is
		// expected. A nonzero exit is a real error.
		if (code !== null && code !== 0) {
			const errMsg = `Monitor error for ${key}: gh monitor exited ${code}${stderr ? ` — ${stderr.trim()}` : ""}`;
			log(errMsg);
			uiCtx?.notify(errMsg, "error");
		} else {
			log(`Monitor ${key} exited cleanly`);
		}
		// Post-merge deployment tracking (#85): when the clean exit is gh
		// monitor's auto-stop after the merged event and deploy tracking is
		// active, keep the monitor entry alive — the adapter now owns the
		// polling and the user can still stop it via /ghpr-monitor off.
		if (mon.deployTracking && !mon.deployTracking.stopped) {
			updateFooter();
			return;
		}
		forgetMonitor(key, mon, code !== null && code !== 0 ? "error" : "finished");
	}

	function stopMonitorByKey(key: string): string {
		log(`Stopping monitor: ${key}`);
		const mon = monitors.get(key);
		if (!mon) return `Not monitoring ${key}`;
		haltMonitor(mon);
		forgetMonitor(key, mon, "stopped");
		return `Stopped monitoring ${resourceUrl(mon.config)}`;
	}

	/** Explicit stop of every monitor (user or agent): none is re-armed. */
	function stopAllMonitors(): string {
		log("Stopping all monitors");
		if (monitors.size === 0) return "No monitors running";
		const entries = [...monitors.entries()];
		for (const [key, mon] of entries) {
			haltMonitor(mon);
			forgetMonitor(key, mon, "stopped");
		}
		return `Stopped monitoring ${entries.length} resource(s): ${entries.map(([k]) => k).join(", ")}`;
	}

	/**
	 * Session shutdown: end every watch's process group and deployment poll, but
	 * leave the session entries as they are so session_start re-arms them.
	 */
	function teardownMonitors(): void {
		for (const mon of monitors.values()) haltMonitor(mon);
		monitors.clear();
		updateFooter();
	}

	/** Stop the watch's process group and any deployment poll of a monitor. */
	function haltMonitor(mon: ActiveMonitor): void {
		mon.exited = true;
		mon.handle?.abort();
		mon.handle = null;
		cancelDeployTracking(mon);
	}

	/** Cancel any active deployment tracking (#85): clear its timer. */
	function cancelDeployTracking(mon: ActiveMonitor): void {
		const dt = mon.deployTracking;
		if (!dt) return;
		dt.stopped = true;
		if (dt.timer) clearTimeout(dt.timer);
		dt.timer = null;
	}

	function updateFooter() {
		if (!uiCtx) return;
		if (monitors.size === 0) {
			uiCtx.setStatus("ghpr-monitor", undefined);
			uiCtx.setWidget("ghpr-monitor", undefined);
			return;
		}

		// Grouped by repository, each named once: five watches over two
		// repositories used to write `owner/repo` five times and wrap to two
		// lines above the transcript.
		const refs = formatCompactFooterRefs(
			[...monitors.values()].map((mon) => ({ config: mon.config, state: mon.state })),
		);

		// One watch stays in the footer status, where it has always been and
		// where a terminal that supports OSC 8 makes it clickable.
		if (refs.length === 1) {
			uiCtx.setWidget("ghpr-monitor", undefined);
			uiCtx.setStatus("ghpr-monitor", refs[0]!);
			return;
		}

		// Pi joins every extension status into ONE footer line and truncates it
		// to the terminal width, which cuts a URL mid-path. Several watches
		// therefore go in a widget just above the footer, which renders at the
		// current width and can wrap whole refs.
		//
		// The footer status is set first as the fallback for a UI that renders
		// no widget, and the factory clears it whenever the UI builds the
		// component, so nothing depends on how soon the UI calls the factory:
		// the status ends up empty exactly when a widget renders the refs.
		//
		// RPC mode keeps the status, because its setWidget emits only for
		// `undefined` or a string array and ignores a component factory, so the
		// factory never runs there. pi documents that in docs/extensions.md
		// ("Only string arrays are supported in RPC mode; component factories
		// are ignored"), and the RPC case of test/watch-refs.test.ts pins it.
		uiCtx.setStatus("ghpr-monitor", refs.join(" "));
		uiCtx.setWidget(
			"ghpr-monitor",
			() => {
				uiCtx!.setStatus("ghpr-monitor", undefined);
				return {
					render: (width: number) =>
						layoutWatchRefs(refs, width, visibleWidth, WATCH_REF_MAX_LINES).map((line) =>
							truncateToWidth(line, width),
						),
					invalidate: () => {},
				};
			},
			{ placement: "belowEditor" },
		);
	}

	/** Build the {token} vars for pi-specific pref templates (ciGreenMerge, …). */
	function makePrefVars(config: MonitorConfig, n: Notification) {
		const prLabel =
			config.resourceType === "run"
				? `${config.owner}/${config.repo} run #${config.runId}`
				: `${config.owner}/${config.repo}#${config.number}`;
		return {
			owner: config.owner,
			repo: config.repo,
			number: config.number,
			host: config.host,
			prLabel,
			prUrl: resourceUrl(config),
			commitOid: "",
			commitShortOid: n.commit_short_oid ?? "",
			commitUrl: n.commit_url ?? "",
			commitAuthor: n.commit_author ?? "",
			commitCoauthors: "",
			commitMessageHeadline: "",
		};
	}

	// -----------------------------------------------------------------------
	// Force-check: a one-shot `gh monitor --once` for a target.
	// -----------------------------------------------------------------------

	async function forceCheck(config: MonitorConfig): Promise<void> {
		const key = monitorKey(config);
		try {
			const events = await spawnOnce(config);
			// If not currently monitored, still surface the one-shot result.
			const mon = monitors.get(key);
			// `--once` is a second, stateless reader of the same pull request, so
			// its check events pass the same gate the persistent loop uses: one
			// gate holds what this head already reported, and a `/ghpr-monitor
			// check` cannot re-deliver a failure the loop already sent (#143).
			// With no live monitor to borrow one from, the pass gets its own.
			const oneShot = mon?.gate
				? null
				: config.resourceType === "pr"
					? new CheckGate(ghHeadSource(config), { label: `${config.owner}/${config.repo}#${config.number}` })
					: null;
			const checkGate = mon?.gate ?? oneShot;
			for (const n of events) {
				// `gh monitor --once` is a fresh, stateless process: it emits
				// `first-poll` and re-emits the current conditions (e.g.
				// `new-commit`) as if they were new changes. The persistent
				// monitor already showed `first-poll` at start, and it (not
				// this one-shot) owns genuine change detection. Skip
				// `first-poll` and dedup `new-commit` against the persistent
				// monitor's lastCommitOid so a `/ghpr-monitor check` does not
				// produce duplicate notifications.
				if (n.type === "first-poll") continue;
				if (n.type === "new-commit") {
					const oid = commitOidOf(n);
					if (oid && mon && mon.state.lastCommitOid === oid) continue;
					if (oid && mon) mon.state.lastCommitOid = oid;
				}
				// A check event from the one-shot process is checked against the
				// head exactly as the persistent loop's events are (#143): the
				// `--once` process reads a fresh snapshot and re-emits conditions
				// that may belong to a commit the head has moved past. With no live
				// monitor to hold a gate, the one-shot gets a gate of its own and
				// no shared history, so it cannot suppress a notice the loop sent.
				if (checkGate && isGatedKind(n.type)) {
					checkGate.observe(n);
					// A user-initiated check reads the head now, not the reading a
					// poll took a few seconds ago, and it takes its turn in the
					// monitor's chain so it cannot overtake the loop's event.
					const result = await passInOrder(mon, checkGate, n, { fresh: true });
					const allowed = result.notices.filter((notice) => !mon || allowedByWatch(mon, notice.type));
					if (mon && !mon.exited) applyResolved(mon, result);
					if (mon && !mon.exited) for (const notice of allowed) updateStateFromNotification(mon.state, notice);
					for (const notice of allowed) {
						const concise = notice.message;
						const detailed = notice.detail ? `${notice.message}\n\n${notice.detail}` : notice.message;
						const refKind = config.resourceType === "issue" ? "issue" : "pr";
						if (agentTurnActive) {
							queuedUpdates.push({
								concise,
								detailed,
								host: config.host,
								monitorKey: key,
								wake: true,
								refKind,
								stale: () => mon !== undefined && (mon.exited || mon.gate?.ended === true),
								evidence: notificationEvidence(notice),
							});
						} else {
							sendPRNotification(concise, detailed, { host: config.host, refKind, wake: true, evidence: notificationEvidence(notice) });
						}
					}
					continue;
				}

				mon?.gate?.observe(n);
				if (mon && !mon.exited) updateStateFromNotification(mon.state, n);
				const concise = n.message;
				const detailed = n.detail ? `${n.message}\n\n${n.detail}` : n.message;
				const refKind = config.resourceType === "issue" ? "issue" : "pr";
				if (agentTurnActive) {
					queuedUpdates.push({ concise, detailed, host: config.host, monitorKey: key, wake: true, refKind, evidence: notificationEvidence(n) });
				} else {
					// User-initiated check: always wake the agent with the result.
					sendPRNotification(concise, detailed, { host: config.host, refKind, wake: true, evidence: notificationEvidence(n) });
				}
			}
			if (mon) mon.lastNudgeTime = Date.now();
			updateFooter();
		} catch (err) {
			const msg = `Check failed for ${key}: ${err instanceof Error ? err.message : String(err)}`;
			log(msg);
			uiCtx?.notify(msg, "warning");
		}
	}

	// -----------------------------------------------------------------------
	// Status display
	// -----------------------------------------------------------------------

	function buildDetailedStatusLines(): string[] {
		if (monitors.size === 0) return [];
		const lines: string[] = [`Monitoring ${monitors.size} resource(s):`];
		for (const [key, mon] of monitors) {
			lines.push(`${key}: ${formatMonitorStatusLine(mon.config, mon.state)}`);
		}
		return lines;
	}

	function formatCurrentStatus(): string {
		if (monitors.size === 0) return "";
		const lines: string[] = [];
		for (const mon of monitors.values()) {
			lines.push(formatMonitorStatusLine(mon.config, mon.state));
		}
		return lines.join("\n\n");
	}

	// -----------------------------------------------------------------------
	// /ghpr-monitor command
	// -----------------------------------------------------------------------

	pi.registerCommand("ghpr-monitor", {
		description: "Monitor PRs: /ghpr-monitor ! | start — /ghpr-monitor [PR URL] — /ghpr-monitor status — /ghpr-monitor on (resume this session's recorded monitors) — /ghpr-monitor check [PR] — /ghpr-monitor off [PR] — leave blank to show status/usage",
		getArgumentCompletions: (prefix: string) => {
			const completions = ["!", "start", "on", "off", "stop", "check", "status", "merge", "preferences", "debug", "https://github.com"];
			for (const key of monitors.keys()) completions.push(key);
			return completions.filter((c) => c.startsWith(prefix)).map((c) => ({ value: c, label: c }));
		},
		handler: async (args, ctx) => {
			uiCtx = ctx.ui;
			const raw = args.trim();

			if (raw === "!" || raw.toLowerCase() === "start") {
				pi.sendUserMessage("Monitor the current pull request using ghpr-monitor.", { deliverAs: "steer" });
				return;
			}

			if (raw.toLowerCase() === "debug") {
				if (isDebugEnabled()) { disableDebug(); ctx.ui.notify("Debug logging disabled.", "info"); }
				else { enableDebug(); ctx.ui.notify(`Debug logging enabled. Log: ${getLogPath()}`, "info"); }
				return;
			}

			if (raw.toLowerCase().startsWith("off") || raw.toLowerCase().startsWith("stop")) {
				const rest = raw.replace(/^(off|stop)\s*/i, "").trim();
				if (!rest) { ctx.ui.notify(stopAllMonitors(), "info"); return; }
				const targetKey = resolveMonitorKey(rest);
				if (targetKey) ctx.ui.notify(stopMonitorByKey(targetKey), "info");
				else ctx.ui.notify(`Unknown PR: ${rest}. Currently monitoring: ${[...monitors.keys()].join(", ") || "none"}`, "warning");
				return;
			}

			if (raw.toLowerCase() === "status") {
				if (monitors.size === 0) {
					ctx.ui.notify("No PR monitors running.\n  Start one with: /ghpr-monitor ! (current branch) or /ghpr-monitor <PR URL>", "info");
					return;
				}
				const conciseStatus = formatCurrentStatus();
				const detailedStatus = buildDetailedStatusLines().join("\n");
				pi.sendMessage({ customType: "ghpr-monitor", content: detailedStatus, display: true, details: { concise: conciseStatus } }, { deliverAs: "nextTurn" });
				return;
			}

			if (raw.toLowerCase() === "check" || raw.toLowerCase().startsWith("check ")) {
				const rest = raw.replace(/^check\s*/i, "").trim();
				if (monitors.size === 0) { ctx.ui.notify("No monitors running. Start one first with /ghpr-monitor <PR URL>", "warning"); return; }
				if (!rest) {
					for (const mon of monitors.values()) void forceCheck(mon.config);
					ctx.ui.notify(`Checking all ${monitors.size} monitor(s)...`, "info");
				} else {
					const targetKey = resolveMonitorKey(rest);
					const mon = targetKey ? monitors.get(targetKey) : undefined;
					if (mon) { void forceCheck(mon.config); ctx.ui.notify(`Checking ${targetKey} now...`, "info"); }
					else ctx.ui.notify(`Unknown PR: ${rest}. Currently monitoring: ${[...monitors.keys()].join(", ")}`, "warning");
				}
				return;
			}

			if (raw.toLowerCase() === "merge" || raw.toLowerCase().startsWith("merge ")) {
				const rest = raw.replace(/^merge\s*/i, "").trim();
				const target = rest ? resolveMonitorKey(rest) : monitors.size === 1 ? [...monitors.keys()][0] : null;
				if (rest && !target) { ctx.ui.notify(`Unknown PR: ${rest}. Currently monitoring: ${[...monitors.keys()].join(", ") || "none"}`, "warning"); return; }
				if (!rest && monitors.size !== 1) {
					const auto = [...monitors.entries()].filter(([, m]) => m.config.autoMerge);
					if (auto.length === 0) ctx.ui.notify("No monitors have auto-merge enabled.\n  Toggle with: /ghpr-monitor merge <PR>", "info");
					else ctx.ui.notify(`Auto-merge enabled on:\n${auto.map(([k]) => `  ${k}: auto-merge ON`).join("\n")}`, "info");
					return;
				}
				const mon = target ? monitors.get(target) : undefined;
				if (!mon) { ctx.ui.notify(`Not monitoring ${target}.`, "warning"); return; }
				mon.config.autoMerge = !mon.config.autoMerge;
				persistWatch(target!, mon);
				ctx.ui.notify(`Auto-merge ${mon.config.autoMerge ? "enabled" : "disabled"} for ${target}.${mon.config.autoMerge ? " The monitor will notify to merge when CI passes." : ""}`, "info");
				return;
			}

			if (raw.toLowerCase() === "on" || raw === "") {
				if (monitors.size > 0) { ctx.ui.notify(formatCurrentStatus(), "info"); return; }
				// "on" re-arms the monitors this session recorded as live (the
				// same set session_start re-arms), then reports what it started.
				if (raw !== "") {
					const resumed = resumeMonitors(ctx.sessionManager.getBranch() as SessionEntryLike[]);
					if (resumed.length > 0) {
						ctx.ui.notify(`Resumed monitoring ${resumed.length} resource(s): ${resumed.join(", ")}`, "info");
						return;
					}
				}
				ctx.ui.notify("No PR monitors running.\n  Start one with: /ghpr-monitor ! (current branch) or /ghpr-monitor <PR URL>", "info");
				return;
			}

			// Issue URL
			const issueParsed = parseIssueUrl(raw);
			if (issueParsed) {
				const urlMatch = raw.trim().match(/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/issues\/[0-9]+/i);
				const afterUrl = urlMatch ? raw.trim().slice(urlMatch[0].length).trim() : "";
				const steerMessage = afterUrl && !/^[\/?#]/.test(afterUrl) ? afterUrl : undefined;
				const result = startMonitor(makeConfig(issueParsed, "issue"));
				ctx.ui.notify(result.message, result.alreadyMonitoring ? "warning" : "info");
				if (steerMessage) pi.sendUserMessage(steerMessage, { deliverAs: "steer" });
				return;
			}

			// Run URL
			const runParsed = parseRunUrl(raw);
			if (runParsed) {
				const result = startMonitor(makeRunConfig(runParsed));
				ctx.ui.notify(result.message, result.alreadyMonitoring ? "warning" : "info");
				return;
			}

			// PR URL
			const parsed = parsePRUrl(raw);
			if (parsed) {
				const urlMatch = raw.trim().match(/^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/[0-9]+/i);
				const afterUrl = urlMatch ? raw.trim().slice(urlMatch[0].length).trim() : "";
				const steerMessage = afterUrl && !/^[\/?#]/.test(afterUrl) ? afterUrl : undefined;
				const result = startMonitor(makeConfig(parsed, "pr"));
				ctx.ui.notify(result.message, result.alreadyMonitoring ? "warning" : "info");
				if (steerMessage) pi.sendUserMessage(steerMessage, { deliverAs: "steer" });
				return;
			}

			// Shorthand owner/repo#123
			const shorthand = parsePRShorthand(raw);
			if (shorthand) {
				const result = startMonitor(makeConfig(shorthand, "pr"));
				ctx.ui.notify(result.message, result.alreadyMonitoring ? "warning" : "info");
				return;
			}

			// owner/repo <number> [message]
			const parts = raw.split(/\s+/);
			if (parts.length >= 2 && parts[0].includes("/")) {
				const [ownerRepo, numStr] = [parts[0], parts[1]];
				const [owner, repo] = ownerRepo.split("/");
				const number = parseInt(numStr, 10);
				if (!owner || !repo || isNaN(number)) { ctx.ui.notify("Invalid format. Use: /ghpr-monitor owner/repo#123 or owner/repo <pr-number> [message]", "error"); return; }
				const steerMessage = parts.length > 2 ? parts.slice(2).join(" ") : undefined;
				const result = startMonitor(makeConfig({ owner, repo, number, host: "github.com" }, "pr"));
				ctx.ui.notify(result.message, result.alreadyMonitoring ? "warning" : "info");
				if (steerMessage) pi.sendUserMessage(steerMessage, { deliverAs: "steer" });
				return;
			}

			ctx.ui.notify(
				"Usage:\n  /ghpr-monitor ! | start — monitor current branch's PR (injects prompt for LLM)\n  /ghpr-monitor <PR URL> — paste a GH PR URL (TUI-only, no LLM turn)\n  /ghpr-monitor owner/repo#123\n  /ghpr-monitor owner/repo <pr-number> [message]\n  /ghpr-monitor <Actions run URL> — watch a single workflow run until it completes\n  /ghpr-monitor check [PR] — check now (all or specific)\n  /ghpr-monitor merge [PR] — toggle auto-merge when CI passes\n  /ghpr-monitor on — resume the monitors this session recorded, when none is running\n  /ghpr-monitor off [PR] — stop monitoring (all or specific)",
				"info",
			);
		},
	});

	function makeConfig(p: ParsedSelector, resourceType: ResourceType): MonitorConfig {
		return {
			owner: p.owner,
			repo: p.repo,
			number: p.number,
			host: p.host,
			resourceType,
			mode: "all",
			intervalSec: MOCK_INTERVAL_SECS ? Math.max(1, MOCK_INTERVAL_SECS) : 60,
		};
	}

	function makeRunConfig(p: ParsedRun): MonitorConfig {
		return {
			owner: p.owner,
			repo: p.repo,
			number: 0,
			host: p.host,
			resourceType: "run",
			mode: "all",
			intervalSec: MOCK_INTERVAL_SECS ? Math.max(1, MOCK_INTERVAL_SECS) : 60,
			runId: p.runId,
		};
	}

	function resolveMonitorKey(input: string): string | null {
		const trimmed = input.trim();
		if (monitors.has(trimmed)) return trimmed;
		const parsed = parseIssueUrl(trimmed) || parsePRUrl(trimmed) || parsePRShorthand(trimmed);
		if (parsed) {
			const key = prKey(parsed.owner, parsed.repo, parsed.number, parsed.host);
			if (monitors.has(key)) return key;
		}
		const runParsed = parseRunUrl(trimmed);
		if (runParsed) {
			const key = runKey(runParsed.owner, runParsed.repo, runParsed.runId, runParsed.host);
			if (monitors.has(key)) return key;
		}
		for (const key of monitors.keys()) {
			if (key.endsWith(`#${trimmed}`) || key.endsWith(`@run/${trimmed}`) || key === trimmed) return key;
		}
		return null;
	}

	// -----------------------------------------------------------------------
	// ghpr-monitor tool (LLM-callable)
	// -----------------------------------------------------------------------

	const GhprMonitorParams = Type.Object({
		action: Type.Union([Type.Literal("start"), Type.Literal("status"), Type.Literal("check"), Type.Literal("merge"), Type.Literal("preferences"), Type.Literal("stop")]),
		url: Type.Optional(Type.String({ description: "GitHub PR URL (e.g. https://github.com/owner/repo/pull/123), issue URL, Actions run URL, or shorthand (e.g. owner/repo#123)." })),
		owner: Type.Optional(Type.String({ description: "Repository owner (e.g. 'elecnix')" })),
		repo: Type.Optional(Type.String({ description: "Repository name" })),
		pr_number: Type.Optional(Type.Number({ description: "Pull request or issue number" })),
		run_id: Type.Optional(Type.Number({ description: "GitHub Actions workflow run id to monitor (watches a single run until it completes). Mutually exclusive with pr_number/url; requires owner+repo." })),
		mode: Type.Optional(Type.Union([Type.Literal("all"), Type.Literal("comments"), Type.Literal("conflicts"), Type.Literal("actions")])),
		interval: Type.Optional(Type.Number({ description: "Polling interval in seconds (default: 60, minimum: 10)" })),
		events: Type.Optional(Type.Array(Type.String(), { description: "Per-event-kind allowlist forwarded to `gh monitor --events`. When set, only the listed event kinds are emitted; all others are suppressed. Omit to receive every kind (the default). Entries are notification template keys, e.g. 'conflict', 'new-failing-checks', 'merged', 'closed', 'run-completed'. Matching is case-insensitive; unknown kinds are rejected by the CLI." })),
		wakeOn: Type.Optional(Type.Array(Type.String(), { description: "Event kinds that wake the agent (start a turn) when emitted, e.g. ['new-failing-checks', 'conflict']. Omit to wake on every event, which is the default and what a watch somebody is waiting on wants. Pass [] to make notifications informational-only: they surface on the next turn and never start one. Pass ['*'] to name every kind explicitly. 'first-poll' never wakes, and neither does 'run-superseded' (a cancelled or skipped run that asks nothing of you) unless you name it. Matching is case-insensitive." })),
		track_deployments: Type.Optional(Type.Boolean({ description: "After the PR merges, keep polling GitHub deployment statuses for the merged commit until they reach a terminal state (success/failure/error/inactive). Default: false." })),
		value: Type.Optional(Type.String({ description: "For preferences action: JSON string with preference overrides. Omit to read current preferences." })),
	}) as any;

	pi.registerTool({
		name: "ghpr-monitor",
		label: "GH PR Monitor",
		description:
			"Monitor GitHub pull requests for comments, conflicts, and CI status changes, or watch a standalone GitHub Actions workflow run by run_id. Supports monitoring multiple PRs/runs simultaneously. Use action='start' with a 'url' (GitHub PR URL) or with owner+repo+pr_number to begin monitoring a PR. Use action='start' with run_id plus owner+repo to watch a single workflow run until it completes — the monitor polls the run and auto-stops when status becomes 'completed', emitting a notification with the conclusion. Use action='status' to list all currently monitored PRs/runs. Use action='check' to trigger an immediate poll. Use action='preferences' to view or update notification prompt preferences. Use action='stop' to stop monitoring — an explicit last resort, for monitors known to be obsolete or redundant. The user can also stop via /ghpr-monitor off.",
		promptSnippet: "Monitor GitHub PRs for changes (comments, conflicts, CI failures)",
		promptGuidelines: [
			"When the user asks you to watch or monitor a PR, use ghpr-monitor with action='start'.",
			"Multiple PRs can be monitored at the same time — start a new monitor without stopping existing ones.",
			"Accept a GitHub PR URL, shorthand like 'owner/repo#123', or separate owner/repo/pr_number.",
			"A monitor wakes you by default: every event starts a turn, so red CI, review comments and a merge reach you without the user prompting you. Leave wakeOn out unless a quieter watch was asked for. wakeOn=['merged', 'ci-all-green'] narrows waking to those kinds, and wakeOn=[] makes the watch informational-only. Never pass wakeOn=[] for a PR whose decision the user is waiting on.",
			"To watch a standalone GitHub Actions workflow run, pass run_id with owner+repo (no pr_number). The monitor polls the run until status == 'completed', then auto-stops and notifies with the conclusion (success, failure, cancelled, etc.).",
			"Set track_deployments=true when starting a PR monitor to keep watching GitHub deployment statuses after the PR merges — the monitor notifies on deployment transitions (pending → in_progress → success/failure/error/inactive), auto-stops when they all reach a terminal state, and stops after a few polls if the repo has no deployments.",
			"Use action='status' to see all currently monitored PRs/runs.",
			"Use action='check' to trigger an immediate poll.",
			"Use action='merge' to toggle auto-merge when CI passes (if not disabled by the disableMergeTool preference). When enabled, the monitor will notify you to merge the PR once CI turns green.",
			"Use action='preferences' to view current preferences or update them with a value parameter.",
			"The value parameter for preferences is a JSON string. gh-monitor-owned keys: templates (map of event-kind → template string|null), ignoredBots (array of strings), retriggerComments (boolean). Pi-specific keys: disableMergeTool (boolean), prCreateNudge (string), issueCreateNudge (string), ciGreenMerge (string). Set any key to null to reset it to default.",
			"Event kinds for templates: new-unresolved-threads, new-general-comments, conflict, new-failing-checks, ci-all-green, review-approved, review-changes-requested, review-dismissed, new-commit, merged, closed, first-poll, all-clear, issue-closed, issue-reopened, issue-new-comment, issue-mention, run-queued, run-in-progress, run-completed, run-superseded. `run-superseded` is produced by the adapter for a cancelled or skipped check run and cannot be passed to `--events`.",
			"Template variables: {owner}, {repo}, {number}, {host}, {prLabel}, {prUrl}, {unresolvedThreads}, {generalComments}, {failingChecks}, {conflict}, {commitOid}, {commitShortOid}, {commitUrl}, {commitAuthor}, {commitCoauthors}, {commitMessageHeadline}, {intervalSec}, {pollMode}, {runId}, {runName}, {runNumber}, {runEvent}, {runStatus}, {runConclusion}, {runBranch}, {runUrl}.",
			"You may stop monitoring with action='stop', but treat stopping as an explicit last resort: only stop a monitor when it is known to be obsolete or redundant.",
			"Monitoring runs until the user stops it via /ghpr-monitor off, the agent stops it via action='stop' (last resort only), or the PR is merged/closed (run until completed).",
			"You will receive PR status updates as notifications.",
		],
		parameters: GhprMonitorParams,

		async execute(_toolCallId, params: Static<typeof GhprMonitorParams>, _signal, _onUpdate, _ctx): Promise<AgentToolResult<unknown>> {
			uiCtx = _ctx.ui;

			function resolvePR(): { owner: string; repo: string; number: number; host: string; resourceType: ResourceType } | { error: string } {
				let resolvedOwner: string | undefined;
				let resolvedRepo: string | undefined;
				let resolvedNumber: number | undefined;
				let resolvedHost = "github.com";
				let resolvedType: ResourceType = "pr";

				if (params.url) {
					const issueParsed = parseIssueUrl(params.url);
					if (issueParsed) {
						resolvedOwner = issueParsed.owner; resolvedRepo = issueParsed.repo; resolvedNumber = issueParsed.number; resolvedHost = issueParsed.host; resolvedType = "issue";
					} else {
						const parsed = parsePRUrl(params.url) || parsePRShorthand(params.url);
						if (!parsed) return { error: `Invalid PR/issue URL or shorthand: ${params.url}. Expected format: https://github.com/owner/repo/pull/123, https://github.com/owner/repo/issues/123, or owner/repo#123` };
						resolvedOwner = parsed.owner; resolvedRepo = parsed.repo; resolvedNumber = parsed.number; resolvedHost = parsed.host;
					}
				} else {
					resolvedOwner = params.owner; resolvedRepo = params.repo; resolvedNumber = params.pr_number;
				}

				if (!resolvedOwner || !resolvedRepo || !resolvedNumber) {
					return { error: ["Missing required parameters.", "", "Usage:", "  ghpr-monitor(action='start', url='https://github.com/owner/repo/pull/123')", "  ghpr-monitor(action='start', url='owner/repo#123')", "  ghpr-monitor(action='start', owner='o', repo='r', pr_number=42)", "  ghpr-monitor(action='check') — trigger an immediate poll", "  ghpr-monitor(action='stop') — stop all monitors (last resort)", "  ghpr-monitor(action='status') — list all monitored PRs/issues"].join("\n") };
				}
				return { owner: resolvedOwner, repo: resolvedRepo, number: resolvedNumber, host: resolvedHost, resourceType: resolvedType };
			}

			switch (params.action) {
				case "start": {
					if (params.run_id) {
						if (!params.owner || !params.repo) {
							return { content: [{ type: "text", text: "run_id requires owner and repo. Example: ghpr-monitor(action='start', owner='owner', repo='repo', run_id=30433642)" }], details: { action: "start", status: "missing_params", target: "run" } };
						}
						const config: MonitorConfig = { owner: params.owner, repo: params.repo, number: 0, host: "github.com", resourceType: "run", mode: params.mode || "all", intervalSec: Math.max(10, params.interval || 60), runId: params.run_id, events: params.events, wakeOn: params.wakeOn };
						const result = startMonitor(config);
						return { content: [{ type: "text", text: result.message }], details: { action: "start", status: result.alreadyMonitoring ? "already_running" : "started", config, activeMonitors: monitors.size } };
					}
					const resolved = resolvePR();
					if ("error" in resolved) return { content: [{ type: "text", text: resolved.error }], details: { action: "start", status: "missing_params" } };
					const config: MonitorConfig = { owner: resolved.owner, repo: resolved.repo, number: resolved.number, host: resolved.host, resourceType: resolved.resourceType, mode: params.mode || "all", intervalSec: Math.max(10, params.interval || 60), events: params.events, wakeOn: params.wakeOn, trackDeployments: params.track_deployments === true };
					const result = startMonitor(config);
					return { content: [{ type: "text", text: result.message }], details: { action: "start", status: result.alreadyMonitoring ? "already_running" : "started", config, activeMonitors: monitors.size } };
				}

				case "status": {
					if (monitors.size === 0) return { content: [{ type: "text", text: "No PR monitors are currently active." }], details: { action: "status", status: "idle", activeMonitors: 0 } };
					const detailedStatus = buildDetailedStatusLines().join("\n");
					return { content: [{ type: "text", text: detailedStatus }], details: { action: "status", status: "running", activeMonitors: monitors.size, monitors: [...monitors.entries()].map(([key, mon]) => ({ key, config: mon.config, state: mon.state })) } };
				}

				case "check": {
					if (monitors.size === 0) return { content: [{ type: "text", text: "No monitors are currently active. Start one first with action='start'." }], details: { action: "check", status: "idle" } };
					if (params.run_id) {
						if (!params.owner || !params.repo) return { content: [{ type: "text", text: "run_id requires owner and repo." }], details: { action: "check", status: "missing_params", target: "run" } };
						const key = runKey(params.owner, params.repo, params.run_id);
						const mon = monitors.get(key);
						if (!mon) return { content: [{ type: "text", text: `Not monitoring ${key}. Currently monitoring: ${[...monitors.keys()].join(", ")}` }], details: { action: "check", status: "not_found", target: "run" } };
						void forceCheck(mon.config);
						return { content: [{ type: "text", text: `Checking ${key} now...` }], details: { action: "check", status: "triggered", config: mon.config } };
					}
					if (params.url || params.owner) {
						const resolved = resolvePR();
						if ("error" in resolved) return { content: [{ type: "text", text: resolved.error }], details: { action: "check", status: "missing_params" } };
						const key = prKey(resolved.owner, resolved.repo, resolved.number, resolved.host);
						const mon = monitors.get(key);
						if (!mon) return { content: [{ type: "text", text: `Not monitoring ${key}. Currently monitoring: ${[...monitors.keys()].join(", ")}` }], details: { action: "check", status: "not_found" } };
						void forceCheck(mon.config);
						return { content: [{ type: "text", text: `Checking ${key} now...` }], details: { action: "check", status: "triggered", config: mon.config } };
					}
					for (const mon of monitors.values()) void forceCheck(mon.config);
					return { content: [{ type: "text", text: `Checking all ${monitors.size} monitor(s)...` }], details: { action: "check", status: "triggered_all", activeMonitors: monitors.size } };
				}

				case "stop": {
					if (monitors.size === 0) {
						return { content: [{ type: "text", text: "No monitors are currently active." }], details: { action: "stop", status: "idle" } };
					}
					if (params.run_id) {
						if (!params.owner || !params.repo) return { content: [{ type: "text", text: "run_id requires owner and repo." }], details: { action: "stop", status: "missing_params", target: "run" } };
						const key = runKey(params.owner, params.repo, params.run_id);
						const mon = monitors.get(key);
						if (!mon) return { content: [{ type: "text", text: `Not monitoring ${key}. Currently monitoring: ${[...monitors.keys()].join(", ")}` }], details: { action: "stop", status: "not_found", target: "run" } };
						const msg = stopMonitorByKey(key);
						return { content: [{ type: "text", text: msg }], details: { action: "stop", status: "stopped", key, activeMonitors: monitors.size } };
					}
					if (params.url || params.owner) {
						const resolved = resolvePR();
						if ("error" in resolved) return { content: [{ type: "text", text: resolved.error }], details: { action: "stop", status: "missing_params" } };
						const key = prKey(resolved.owner, resolved.repo, resolved.number, resolved.host);
						const mon = monitors.get(key);
						if (!mon) return { content: [{ type: "text", text: `Not monitoring ${key}. Currently monitoring: ${[...monitors.keys()].join(", ")}` }], details: { action: "stop", status: "not_found" } };
						const msg = stopMonitorByKey(key);
						return { content: [{ type: "text", text: msg }], details: { action: "stop", status: "stopped", key, activeMonitors: monitors.size } };
					}
					const msg = stopAllMonitors();
					return { content: [{ type: "text", text: msg }], details: { action: "stop", status: "stopped_all", activeMonitors: monitors.size } };
				}

				case "merge": {
					const mergeDisabled = (getAdapterPref("disableMergeTool", currentAdapterPrefs) as boolean) ?? DEFAULT_DISABLE_MERGE_TOOL;
					if (mergeDisabled) return { content: [{ type: "text", text: "The merge tool action is disabled for the agent. The user can toggle auto-merge via /ghpr-monitor merge." }], details: { action: "merge", status: "disabled" } };
					if (monitors.size === 0) return { content: [{ type: "text", text: "No monitors are currently active. Start one first with action='start'." }], details: { action: "merge", status: "idle" } };
					const resolved = resolvePR();
					if ("error" in resolved) return { content: [{ type: "text", text: resolved.error }], details: { action: "merge", status: "missing_params" } };
					const key = prKey(resolved.owner, resolved.repo, resolved.number, resolved.host);
					const mon = monitors.get(key);
					if (!mon) return { content: [{ type: "text", text: `Not monitoring ${key}. Currently monitoring: ${[...monitors.keys()].join(", ")}` }], details: { action: "merge", status: "not_found" } };
					mon.config.autoMerge = !mon.config.autoMerge;
					persistWatch(key, mon);
					const msg = mon.config.autoMerge ? `Auto-merge enabled for ${key}. The monitor will notify you to merge when CI passes.` : `Auto-merge disabled for ${key}.`;
					return { content: [{ type: "text", text: msg }], details: { action: "merge", status: "toggled", autoMerge: mon.config.autoMerge, config: mon.config } };
				}

				case "preferences": {
					return await handlePreferencesAction(params.value);
				}

				default: {
					const _exhaustiveCheck: never = params.action as never;
					return { content: [{ type: "text", text: `Unknown action: ${_exhaustiveCheck}` }], details: { action: _exhaustiveCheck, status: "unknown" } };
				}
			}
		},
	});

	// -----------------------------------------------------------------------
	// Preferences action: delegate templates to `gh monitor prefs`, keep
	// pi-specific keys in adapter-prefs.
	// -----------------------------------------------------------------------

	async function handlePreferencesAction(value: string | undefined): Promise<AgentToolResult<unknown>> {
		const ghKeys = ["templates", "ignoredBots", "retriggerComments"];
		const piKeys = ["disableMergeTool", "prCreateNudge", "issueCreateNudge", "ciGreenMerge"];

		if (value !== undefined && value !== "") {
			let parsed: Record<string, unknown>;
			try {
				parsed = JSON.parse(value);
			} catch (e) {
				return { content: [{ type: "text", text: `Invalid preferences JSON: ${e instanceof Error ? e.message : String(e)}` }], details: { action: "preferences", status: "validation_error" } };
			}

			// Split into gh-monitor-owned and pi-specific keys.
			const ghSubset: Record<string, unknown> = {};
			const piSubset: AdapterPrefs = {};
			const unknown: string[] = [];
			for (const [k, v] of Object.entries(parsed)) {
				if (ghKeys.includes(k)) ghSubset[k] = v;
				else if (piKeys.includes(k)) (piSubset as Record<string, unknown>)[k] = v;
				else unknown.push(k);
			}
			if (unknown.length > 0) {
				return { content: [{ type: "text", text: `Unknown preference keys: ${unknown.join(", ")}. Valid keys: ${[...ghKeys, ...piKeys].join(", ")}` }], details: { action: "preferences", status: "validation_error", unknown } };
			}

			// Apply gh-monitor keys (if any) via the CLI.
			let ghPrefs;
			if (Object.keys(ghSubset).length > 0) {
				try {
					ghPrefs = await prefsSet(JSON.stringify(ghSubset));
				} catch (e) {
					return { content: [{ type: "text", text: `gh monitor prefs set failed: ${e instanceof Error ? e.message : String(e)}` }], details: { action: "preferences", status: "gh_error" } };
				}
			}

			// Apply pi-specific keys (if any) locally.
			if (Object.keys(piSubset).length > 0) {
				currentAdapterPrefs = saveAdapterPrefs(piSubset);
			}

			const display = await buildPrefsDisplay(ghPrefs);
			return {
				content: [{ type: "text", text: `Preferences saved.\ngh-monitor file: ${await prefsPath().catch(() => "(unknown)")}\npi-adapter file: ${adapterPrefsPath()}\n\n${display}` }],
				details: { action: "preferences", status: "saved", ghPrefs, adapterPrefs: currentAdapterPrefs },
			};
		}

		// Read mode.
		const display = await buildPrefsDisplay();
		return {
			content: [{ type: "text", text: display }],
			details: { action: "preferences", status: "read", adapterPrefs: currentAdapterPrefs },
		};
	}

	async function buildPrefsDisplay(ghPrefs?: unknown): Promise<string> {
		let gh: { templates?: Record<string, string>; ignoredBots?: string[]; retriggerComments?: boolean } = {};
		if (ghPrefs) {
			gh = ghPrefs as typeof gh;
		} else {
			try { gh = await prefsGet(); } catch (e) { gh = { templates: {}, ignoredBots: [], retriggerComments: false, _error: `${e instanceof Error ? e.message : String(e)}` } as unknown as typeof gh; }
		}
		const lines: string[] = [];
		lines.push("Notification templates (gh-monitor):");
		if ((gh as unknown as { _error?: string })._error) {
			lines.push(`  (could not read gh-monitor prefs: ${(gh as unknown as { _error?: string })._error})`);
		} else {
			lines.push(`  ignoredBots: ${JSON.stringify(gh.ignoredBots ?? [])}`);
			lines.push(`  retriggerComments: ${JSON.stringify(gh.retriggerComments ?? false)}`);
			lines.push(`  templates: ${JSON.stringify(gh.templates ?? {}, null, 2)}`);
		}
		lines.push("");
		lines.push("Pi-specific (adapter):");
		lines.push(`  disableMergeTool: ${JSON.stringify(getAdapterPref("disableMergeTool", currentAdapterPrefs))} (default: ${DEFAULT_DISABLE_MERGE_TOOL})`);
		lines.push(`  prCreateNudge: ${JSON.stringify(getAdapterPref("prCreateNudge", currentAdapterPrefs))}`);
		lines.push(`  issueCreateNudge: ${JSON.stringify(getAdapterPref("issueCreateNudge", currentAdapterPrefs))}`);
		lines.push(`  ciGreenMerge: ${JSON.stringify(getAdapterPref("ciGreenMerge", currentAdapterPrefs))}`);
		lines.push("");
		lines.push(`Set with: ghpr-monitor(action='preferences', value='{"templates":{"conflict":"..."}, "disableMergeTool":true}')`);
		lines.push(`Keys: templates, ignoredBots, retriggerComments (gh-monitor); disableMergeTool, prCreateNudge, issueCreateNudge, ciGreenMerge (pi). Set a key to null to reset.`);
		return lines.join("\n");
	}
}