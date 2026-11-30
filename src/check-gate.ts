/**
 * A failure notice describes the commit it belongs to (#143).
 *
 * `gh monitor` diffs one poll against the next, and its check events name
 * checks, not commits. Two kinds of event therefore arrive looking like news
 * when nothing is wrong:
 *
 *   - a check-run annotation belongs to the commit whose run produced it. Once
 *     the head moves past that commit — the usual shape of "push the fix" —
 *     the same annotation can reappear on a later poll, quoting a line the head
 *     no longer contains;
 *   - a run concluded `cancelled` or `skipped` never reached a verdict. A
 *     concurrency group cancelling a queued run is the group doing its job, so
 *     reporting it as a failing check costs the reader a verification pass.
 *
 * This module gates those events before the adapter delivers them. It reads
 * the pull request's current head, its check runs and their annotations, then:
 *
 *   - emits an annotation only while the head's own run still carries it, and
 *     never twice for the same head;
 *   - reports a `cancelled`, `skipped` or `stale` check as `run-superseded`,
 *     which never says failure;
 *   - emits nothing at all once the pull request merged or closed.
 *
 * A failure it cannot check is a failure it delivers: when the API cannot be
 * read, the event passes through unchanged. The gate removes notices that are
 * provably stale about the current head; it never invents silence about a
 * check nobody has explained.
 *
 * The module has no pi-tui dependency so it is unit-testable, and its head
 * reader is injectable for the same reason.
 */

import type { MonitorConfig } from "./keys";
import type { Notification } from "./render";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** The conclusions that are a cancellation rather than a verdict on the code. */
export const SUPERSEDED_CONCLUSIONS = new Set(["cancelled", "skipped", "stale"]);

/** One check run on the head commit, as the REST API reports it. */
export interface HeadCheckRun {
	id: number;
	name: string;
	/** `queued`, `in_progress` or `completed`. */
	status: string;
	/** `success`, `failure`, `cancelled`, …; null while the run is unfinished. */
	conclusion: string | null;
	startedAt?: string | null;
	/** How many annotations GitHub says the run carries. */
	annotations: number;
}

/** One old-style commit status context on the head commit. */
export interface HeadStatus {
	context: string;
	/** `error`, `failure`, `pending` or `success`. */
	state: string;
	/** When GitHub last updated the context, for picking the newest entry. */
	updatedAt?: string;
}

/** The check state of a pull request's current head. */
export interface HeadReading {
	sha: string;
	/** True when the pull request is merged or closed: no check is news any more. */
	ended: boolean;
	checkRuns: HeadCheckRun[];
	statuses: HeadStatus[];
}

/** One annotation GitHub reports for a check run. */
export interface AnnotationReading {
	path: string;
	line: number;
	/** `failure`, `warning` or `notice`, lowercased. */
	level: string;
	title: string;
	message: string;
}

/** What the gate needs to read a pull request's head. */
export interface HeadSource {
	head(): Promise<HeadReading | null>;
	annotations(runId: number): Promise<AnnotationReading[] | null>;
}

/** What one event became after the gate: zero, one, or two notices. */
export interface GateResult {
	notices: Notification[];
	/** The head the notices were checked against, when one was read. */
	headSha: string | null;
	/**
	 * Checks the event called failing that the head reports as passing. They
	 * are not failing any more, so a reader that kept the earlier list has to
	 * drop them even though this event delivers nothing.
	 */
	resolved: string[];
}

export interface GateOptions {
	/** Clock, for the head-reading cache. Defaults to Date.now. */
	now?: () => number;
	/** How long a head reading is reused, in ms. 0 disables the cache. */
	ttlMs?: number;
}

/** The id of the run a verdict rests on, or 0 when it rests on none. */
function runIdOf(verdict: CheckVerdict): number {
	return "run" in verdict && verdict.run ? verdict.run.id : 0;
}

/** Statuses of one context, newest first: by update time when given, then by order. */
function newestFirstStatus(statuses: HeadStatus[]): HeadStatus[] {
	return [...statuses].sort((a, b) => {
		const at = a.updatedAt ?? "";
		const bt = b.updatedAt ?? "";
		if (at === bt) return 0;
		if (!at) return 1;
		if (!bt) return -1;
		return bt.localeCompare(at);
	});
}

/**
 * A label `gh monitor` builds for a check suite that never started. It names a
 * workflow run rather than a check run, so the head carries no run of that
 * name; the event is still about this head's poll and must not be swallowed.
 */
export function isNeverStartedLabel(name: string): boolean {
	return name.includes("workflow never started");
}

/** The verdict of one check name on the head. */
export type CheckVerdict =
	| { kind: "failing"; run: HeadCheckRun | null }
	| { kind: "passing"; run: HeadCheckRun | null }
	| { kind: "superseded"; run: HeadCheckRun }
	| { kind: "pending" }
	| { kind: "absent" };

const ENDED_STATES = new Set(["MERGED", "CLOSED"]);

/** Default cache lifetime for one head reading, in ms. */
export const DEFAULT_HEAD_TTL_MS = 5000;

// ---------------------------------------------------------------------------
// Verdicts
// ---------------------------------------------------------------------------

function startedAt(run: HeadCheckRun): string {
	return run.startedAt ?? "";
}

/**
 * Attempts of one check name newest first: by start time, then by id, so a
 * read is deterministic.
 *
 * When two attempts carry the same start time (GitHub can record a rerun in
 * the same second), the attempt that reached a verdict comes first. A
 * cancellation is never ordered ahead of a run that actually concluded: the
 * cancellation is the replacement failing to start, not a verdict that
 * overrides the one before it.
 */
function newestFirst(runs: HeadCheckRun[]): HeadCheckRun[] {
	return [...runs].sort((a, b) => {
		const byTime = startedAt(b).localeCompare(startedAt(a));
		if (byTime !== 0) return byTime;
		const order = (run: HeadCheckRun): number => (isSettled(run) ? 0 : 1);
		const byState = order(a) - order(b);
		return byState !== 0 ? byState : b.id - a.id;
	});
}

function isSettled(run: HeadCheckRun): boolean {
	return run.status === "completed" && run.conclusion !== null && run.conclusion !== "";
}

function isSuperseded(run: HeadCheckRun): boolean {
	return isSettled(run) && SUPERSEDED_CONCLUSIONS.has(String(run.conclusion).toLowerCase());
}

function isFailing(run: HeadCheckRun): boolean {
	return isSettled(run) && ["failure", "timed_out", "startup_failure", "action_required"].includes(String(run.conclusion).toLowerCase());
}

function isPassing(run: HeadCheckRun): boolean {
	if (!isSettled(run) || isSuperseded(run)) return false;
	return ["success", "neutral"].includes(String(run.conclusion).toLowerCase());
}

/**
 * The verdict of one check name on the head.
 *
 * A check is a name, not a run: GitHub can attach several attempts of the same
 * name to one commit. A name whose newest attempt has not settled is pending,
 * and says nothing. Otherwise the newest attempt that reached a verdict decides
 * — so a real failure stays a failure even when a newer concurrency
 * cancellation follows it, and a cancellation alone is superseded rather than
 * red. When every attempt on the name was cancelled, the name is superseded.
 */
export function verdictOfName(name: string, head: HeadReading): CheckVerdict {
	const runs = newestFirst(head.checkRuns.filter((r) => r.name === name));
	if (runs.length === 0) {
		// The combined-status payload lists a context once per state, newest
		// first, so the newest entry is the one that decides. Ordering by
		// updatedAt keeps that true when a payload is read in another order.
		const statuses = newestFirstStatus(head.statuses.filter((s) => s.context === name));
		if (statuses.length === 0) return { kind: "absent" };
		const state = (statuses[0]!.state || "").toLowerCase();
		if (state === "failure" || state === "error") return { kind: "failing", run: null };
		if (state === "pending") return { kind: "pending" };
		return { kind: "passing", run: null };
	}

	if (!isSettled(runs[0]!)) return { kind: "pending" };

	// The newest attempt that reached a verdict decides, so a rerun that passed
	// clears an earlier failure. A cancellation is not a verdict, so it is
	// skipped rather than allowed to hide the attempt before it: a run that
	// failed and was later cancelled did not turn the check green.
	const decisive = runs.find((run) => isSettled(run) && !isSuperseded(run));
	if (decisive && isFailing(decisive)) return { kind: "failing", run: decisive };
	if (decisive && isPassing(decisive)) return { kind: "passing", run: decisive };

	const supersededRun = runs.find(isSuperseded);
	if (supersededRun) return { kind: "superseded", run: supersededRun };
	return { kind: "pending" };
}

// ---------------------------------------------------------------------------
// Annotation parsing
// ---------------------------------------------------------------------------

/**
 * Split a `check-annotations` detail into blocks, one per check, keeping the
 * block's first line as its key. `gh monitor` renders one line per annotation:
 *
 *   `<check> [<level>] <path>:<line>: <title> — <message>`
 *
 * and a message may itself contain newlines. A block therefore starts at the
 * first line that begins with a check name followed by ` [<level>]`, and runs
 * until the next one.
 */
export function splitAnnotationBlocks(detail: string, checkNames: readonly string[]): Array<{ check: string; text: string }> {
	const names = [...checkNames].sort((a, b) => b.length - a.length);
	const lines = detail.split("\n");
	const blocks: Array<{ check: string; text: string }> = [];
	let current: { check: string; lines: string[] } | null = null;

	for (const line of lines) {
		const check = names.find((name) => line.startsWith(`${name} [`))
			// A line that names a check this head does not have is still a new
			// annotation, not a continuation of the block before it. It becomes
			// its own block, so the gate can drop it as stale instead of letting
			// it ride along inside a block it keeps.
			?? line.match(/^(.+?) \[(?:failure|warning|notice|error)\]/i)?.[1]?.trim();
		if (check) {
			if (current) blocks.push({ check: current.check, text: current.lines.join("\n") });
			current = { check, lines: [line] };
			continue;
		}
		// A trailing note (truncation, URL) belongs to no check and to no block.
		if (line.startsWith("⚠️")) continue;
		if (current) current.lines.push(line);
	}
	if (current) blocks.push({ check: current.check, text: current.lines.join("\n") });
	return blocks;
}

/** The path and line an annotation line names, or null when it names none. */
export function annotationLocation(line: string): { path: string; line: number } | null {
	const match = line.match(/\[[^\]]*\]\s+(.+?):(\d+):/);
	if (!match) return null;
	return { path: match[1]!.trim(), line: Number(match[2]) };
}

/** The text after the `— ` separator an annotation line uses, when it has one. */
export function annotationMessage(line: string): string {
	const at = line.indexOf(" — ");
	return at >= 0 ? line.slice(at + 3).trim() : line.trim();
}

/**
 * Whether a block is still carried by the run the head reports. GitHub is the
 * authority here: a block whose path, line and message are all still in the run's
 * annotations belongs to this head. A block that names the same path and line
 * with a different message is a new annotation and is delivered.
 */
export function blockStillOnRun(block: string, annotations: readonly AnnotationReading[]): boolean {
	const first = block.split("\n")[0]!;
	const loc = annotationLocation(first);
	const message = annotationMessage(first).toLowerCase();
	for (const a of annotations) {
		if (loc && (a.path !== loc.path || a.line !== loc.line)) continue;
		const rest = `${a.title} ${a.message}`.trim().toLowerCase();
		const head = message.slice(0, 40);
		if (!rest) return true;
		if (rest.includes(head) || message.includes(a.message.trim().toLowerCase().slice(0, 40))) return true;
	}
	return false;
}

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

/** Event kinds the gate inspects; everything else passes through untouched. */
export const GATED_KINDS = ["new-failing-checks", "check-annotations", "ci-all-green"] as const;

/** Whether an event kind is checked against the head before it is delivered. */
export function isGatedKind(type: string): boolean {
	return (GATED_KINDS as readonly string[]).includes(type);
}

export class CheckGate {
	private readonly source: HeadSource;
	private readonly ttlMs: number;
	private readonly now: () => number;
	private cached: { read: HeadReading; at: number } | null = null;
	private annotationsCache = new Map<number, AnnotationReading[]>();
	/** `sha\0check\0runId` of each failure notice already sent. */
	private sentFailures = new Set<string>();
	/** `sha\0runId\0text` of each annotation block already sent. */
	private sentAnnotations = new Set<string>();
	/** `sha\0check\0runId` of each superseded notice already sent. */
	private sentSuperseded = new Set<string>();
	/** The head the pull request was last seen on, from `new-commit` events. */
	private seenHead: string | null = null;
	/** True once the pull request merged or closed: nothing about it is news. */
	ended = false;
	/** A label for notices that arrive without one. */
	private readonly watchLabel: string;

	constructor(source: HeadSource, opts: GateOptions & { label?: string } = {}) {
		this.source = source;
		this.watchLabel = opts.label ?? "the pull request";
		this.ttlMs = opts.ttlMs ?? DEFAULT_HEAD_TTL_MS;
		this.now = opts.now ?? Date.now;
	}

	/**
	 * Record an event the gate does not act on. A `new-commit` invalidates the
	 * cached head at once, so the next check event reads the new head rather
	 * than a reading taken before the push; `merged` and `closed` end the gate.
	 */
	observe(n: Notification): void {
		if (n.type === "merged" || n.type === "closed" || n.type === "issue-closed") {
			this.ended = true;
		}
		if (n.type === "new-commit") {
			const oid = n.commit_url?.match(/\/commit\/([0-9a-f]{7,40})$/i)?.[1] ?? n.commit_short_oid ?? null;
			if (oid) this.seenHead = oid;
			this.cached = null;
			this.annotationsCache.clear();
		}
	}

	/**
	 * Read the head, reusing a reading younger than the TTL.
	 *
	 * `fresh` skips the cache: an explicit check is a request for the state of
	 * the pull request now, not the state a poll read a moment ago.
	 */
	async readHead(fresh = false): Promise<HeadReading | null> {
		const cached = this.cached;
		if (!fresh && cached && this.ttlMs > 0 && this.now() - cached.at < this.ttlMs) return cached.read;
		const read = await this.source.head().catch(() => null);
		if (!read) return null;
		if (read.ended) this.ended = true;
		if (this.cached && this.cached.read.sha !== read.sha) this.annotationsCache.clear();
		this.cached = { read, at: this.now() };
		return read;
	}

	private async annotationsOf(runId: number): Promise<AnnotationReading[] | null> {
		if (this.annotationsCache.has(runId)) return this.annotationsCache.get(runId)!;
		const read = await this.source.annotations(runId).catch(() => null);
		if (read) this.annotationsCache.set(runId, read);
		return read;
	}

	/**
	 * Decide what one event becomes. `new-failing-checks` and `check-annotations`
	 * are checked against the head; `ci-all-green` passes through, and carries
	 * its head for the caller. Anything else passes through untouched.
	 */
	async pass(n: Notification, opts: { fresh?: boolean } = {}): Promise<GateResult> {
		if (this.ended) return { notices: [], headSha: this.seenHead, resolved: [] };

		// An event that names a head is news only while that head is the current
		// one (gh monitor sends the head a green was read on).
		if (n.head_sha && this.seenHead && !sameCommit(n.head_sha, this.seenHead)) {
			return { notices: [], headSha: this.seenHead, resolved: [] };
		}

		const gated = isGatedKind(n.type);
		const head = gated ? await this.readHead(opts.fresh === true) : null;
		if (gated && !head) return { notices: [n], headSha: null, resolved: [] };
		if (head?.ended) {
			this.ended = true;
			return { notices: [], headSha: head.sha, resolved: [] };
		}

		// An event that names a head is news only while that head is the one the
		// API reads now. `seenHead` can lag a push (it moves only on a
		// `new-commit` event), so the read head is the authority.
		if (n.head_sha && head && !sameCommit(n.head_sha, head.sha)) {
			return { notices: [], headSha: head.sha, resolved: [] };
		}

		switch (n.type) {
			case "new-failing-checks":
				return this.gateFailing(n, head!);
			case "check-annotations":
				return this.gateAnnotations(n, head!);
			default:
				return { notices: [n], headSha: head?.sha ?? this.seenHead, resolved: [] };
		}
	}

	/** Split a failing-checks event into the failures of this head and the rest. */
	private gateFailing(n: Notification, head: HeadReading): GateResult {
		const wanted = n.failing_checks && n.failing_checks.length > 0
			? n.failing_checks
			// An older event names its checks in the message only. Rewriting it
			// without knowing the names would mean editing text, so keep it.
			: null;
		if (!wanted) return { notices: [n], headSha: head.sha, resolved: [] };

		const failing: string[] = [];
		const resolved: string[] = [];
		const superseded: Array<{ name: string; conclusion: string; runId: number }> = [];
		for (const name of wanted) {
			const verdict = verdictOfName(name, head);
			switch (verdict.kind) {
				case "failing":
					failing.push(name);
					break;
				case "passing":
					resolved.push(name);
					break;
				case "superseded":
					superseded.push({ name, conclusion: String(verdict.run.conclusion).toLowerCase(), runId: verdict.run.id });
					break;
				// `pending` falls through: the replacement run is still going and
				// will report itself.
				case "absent":
					// A name the head carries no run or context for is not a check of
					// this head — except a suite that never started, which `gh monitor`
					// labels with its run URL. That one is news about this poll, and a
					// real red must never be hidden by a check the gate cannot resolve.
					if (isNeverStartedLabel(name)) failing.push(name);
					break;
			}
		}

		const label = n.pr_label ?? this.watchLabel;
		const notices: Notification[] = [];
		const freshFailures = failing.filter((name) => {
			const key = `${head.sha}\0${name}\0${runIdOf(verdictOfName(name, head))}`;
			return !this.sentFailures.has(key);
		});
		for (const name of freshFailures) {
			this.sentFailures.add(`${head.sha}\0${name}\0${runIdOf(verdictOfName(name, head))}`);
		}
		if (freshFailures.length > 0) {
			notices.push({
				...n,
				message: rebuildFailingMessage(n.message, label, wanted, freshFailures),
				failing_checks: freshFailures,
				head_sha: head.sha,
			});
		}

		const freshSuperseded = superseded.filter((s) => !this.sentSuperseded.has(`${head.sha}\0${s.name}\0${s.runId}`));
		for (const s of freshSuperseded) this.sentSuperseded.add(`${head.sha}\0${s.name}\0${s.runId}`);
		if (freshSuperseded.length > 0) {
			notices.push({
				type: "run-superseded",
				pr_label: n.pr_label,
				pr_url: n.pr_url,
				message: supersededMessage(label, freshSuperseded),
				superseded_checks: freshSuperseded.map((s) => s.name),
				head_sha: head.sha,
			});
		}

		return { notices, headSha: head.sha, resolved };
	}

	/** Keep only the annotation blocks the current head's runs still carry. */
	private async gateAnnotations(n: Notification, head: HeadReading): Promise<GateResult> {
		if (!n.detail) return { notices: [], headSha: head.sha, resolved: [] };

		const names = head.checkRuns.map((r) => r.name);
		const blocks = splitAnnotationBlocks(n.detail, names.length > 0 ? names : this.namesInDetail(n.detail));
		if (blocks.length === 0) return { notices: [], headSha: head.sha, resolved: [] };

		const kept: Array<{ check: string; text: string; runId: number }> = [];
		for (const block of blocks) {
			const verdict = verdictOfName(block.check, head);
			// A cancelled or skipped run never reached a verdict on the code, so
			// its annotation describes a run that did not finish, not a defect. A
			// pending run's annotation describes an unfinished attempt.
			if (verdict.kind === "superseded" || verdict.kind === "pending" || verdict.kind === "absent") continue;
			// The attempt the verdict rests on is the one GitHub reports
			// annotations for, whether it passed (a warning on a green check is
			// still this head's) or failed. A later cancellation carries no
			// verdict and no annotations, so it is not the run to ask.
			const run = verdict.kind === "failing" || verdict.kind === "passing" ? verdict.run : null;
			if (!run) continue;
			const known = await this.annotationsOf(run.id);
			// GitHub could not be read: keep the block rather than invent silence.
			// A zero-annotation count is a claim about the run, which a fresh read
			// confirms; an empty list contradicting it is a read that failed
			// quietly, so that block is kept too.
			if (known === null || (known.length === 0 && run.annotations > 0) || blockStillOnRun(block.text, known)) {
				kept.push({ check: block.check, text: block.text, runId: run.id });
			}
		}

		const fresh = kept.filter((b) => !this.sentAnnotations.has(`${head.sha}\0${b.runId}\0${b.text}`));
		for (const b of fresh) this.sentAnnotations.add(`${head.sha}\0${b.runId}\0${b.text}`);

		const resolved = blocks
			.filter((b) => verdictOfName(b.check, head).kind === "passing")
			.map((b) => b.check);
		if (fresh.length === 0) return { notices: [], headSha: head.sha, resolved };

		const detail = fresh.map((b) => b.text).join("\n");
		const message = fresh.length === blocks.length
			? n.message
			: rebuildAnnotationMessage(n.message, n.pr_label ?? "", blocks, fresh.map((b) => b.text));
		return { notices: [{ ...n, message, detail }], headSha: head.sha, resolved };
	}

	/** Check names named by a detail's blocks, for a head that lists no runs. */
	private namesInDetail(detail: string): string[] {
		const names = new Set<string>();
		for (const line of detail.split("\n")) {
			const match = line.match(/^(.+?) \[(?:failure|warning|notice|error)\]/i);
			const name = match?.[1]?.trim();
			if (name) names.add(name);
		}
		return [...names];
	}
}

function sameCommit(a: string, b: string): boolean {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	if (x === y) return true;
	// A short SHA is a prefix of the full one, and either side may be short.
	return x.length >= 7 && y.length >= 7 && (x.startsWith(y) || y.startsWith(x));
}

/** The failing-checks notice with only the names that are still failing. */
function rebuildFailingMessage(message: string, prLabel: string, original: string[], failing: string[]): string {
	if (failing.length === original.length) return message;
	const before = original.join(", ");
	const after = failing.join(", ");
	if (before && message.includes(before)) return message.replace(before, after);
	const idx = message.lastIndexOf(":");
	return idx >= 0 ? `${message.slice(0, idx)}: ${after}` : `❌ Failing CI checks on ${prLabel}: ${after}`;
}

/** The annotation notice, with its count and names recounting what it carries. */
function rebuildAnnotationMessage(
	message: string,
	prLabel: string,
	blocks: Array<{ check: string; text: string }>,
	fresh: string[],
): string {
	const names = [...new Set(fresh.map((text) => blocks.find((b) => b.text === text)!.check))].join(", ");
	const match = message.match(/^(.*?)(\d+)(\D*annotation\(s\) from )(.*?)( on )(.*)$/);
	if (match) {
		return `${match[1]}${fresh.length}${match[3]}${names}${match[5]}${match[6]}`;
	}
	return `📋 ${fresh.length} annotation(s) from ${names} on ${prLabel}`;
}

/** The superseded notice: what was cancelled, and what it means. */
function supersededMessage(prLabel: string, superseded: Array<{ name: string; conclusion: string }>): string {
	const list = superseded.map((s) => `${s.name} (${s.conclusion})`).join(", ");
	return `⏭️ Run superseded on ${prLabel}: ${list}. A newer run replaced it, so the check never reached a verdict.`;
}

// ---------------------------------------------------------------------------
// The gh-backed reader
// ---------------------------------------------------------------------------

interface GhResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

function runGh(args: string[]): Promise<GhResult> {
	return new Promise((resolve) => {
		const { spawn } = require("node:child_process") as typeof import("node:child_process");
		const host = process.env.GH_HOST;
		const full = host && host !== "github.com" ? ["--hostname", host, ...args] : args;
		const proc = spawn("gh", full, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		proc.stdout.on("data", (d: Buffer) => (stdout += d.toString()));
		proc.stderr.on("data", (d: Buffer) => (stderr += d.toString()));
		proc.on("error", () => resolve({ stdout: "", stderr: "gh spawn failed", exitCode: 1 }));
		proc.on("close", (code: number | null) => resolve({ stdout, stderr, exitCode: code ?? 1 }));
	});
}

/** Parse `gh api --paginate --jq '.check_runs[]'` output: one JSON object per line. */
export function parseCheckRuns(ndjson: string): HeadCheckRun[] {
	const out: HeadCheckRun[] = [];
	for (const line of ndjson.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const run = JSON.parse(trimmed) as Record<string, unknown>;
			const app = run.app as { slug?: unknown } | undefined;
			const name = typeof run.name === "string" && run.name
				? run.name
				: app && typeof app.slug === "string" ? app.slug : "";
			if (!name || typeof run.id !== "number") continue;
			out.push({
				id: run.id,
				name,
				status: String(run.status ?? ""),
				conclusion: typeof run.conclusion === "string" ? run.conclusion : null,
				startedAt: typeof run.started_at === "string" ? run.started_at : null,
				annotations: typeof run.output === "object" && run.output !== null && typeof (run.output as { annotations_count?: unknown }).annotations_count === "number"
					? (run.output as { annotations_count: number }).annotations_count
					: 0,
			});
		} catch {
			continue;
		}
	}
	return out;
}

/** Parse the combined commit status payload into old-style contexts. */
export function parseStatuses(json: string): HeadStatus[] {
	try {
		const parsed = JSON.parse(json) as { statuses?: Array<{ context?: unknown; state?: unknown }> };
		const contexts = Array.isArray(parsed.statuses) ? parsed.statuses : [];
		const out: HeadStatus[] = [];
		for (const c of contexts) {
			if (typeof c.context !== "string" || typeof c.state !== "string") continue;
			out.push({ context: c.context, state: c.state });
		}
		return out;
	} catch {
		return [];
	}
}

/**
 * Read a pull request's current head and check state through `gh`.
 *
 * Three calls: the PR itself for the head and its state, the head's check runs,
 * and its old-style commit statuses. The gate caches the reading briefly, so a
 * poll's several check events share one read rather than one each.
 */
export async function readHead(config: MonitorConfig): Promise<HeadReading | null> {
	if (config.resourceType !== "pr") return null;
	const repo = `${config.owner}/${config.repo}`;
	const view = await runGh([
		"pr", "view", String(config.number), "-R", repo,
		"--json", "headRefOid,state,mergedAt",
		"--jq", "{sha: .headRefOid, state: .state, merged: (.mergedAt != null)}",
	]);
	if (view.exitCode !== 0 || !view.stdout.trim()) return null;
	let meta: { sha?: unknown; state?: unknown; merged?: unknown };
	try {
		meta = JSON.parse(view.stdout);
	} catch {
		return null;
	}
	const sha = typeof meta.sha === "string" ? meta.sha : "";
	if (!sha) return null;
	const state = String(meta.state ?? "").toUpperCase();
	const ended = ENDED_STATES.has(state) || meta.merged === true;

	const [runs, statuses] = await Promise.all([
		runGh([
			"api", "--paginate",
			`repos/${repo}/commits/${sha}/check-runs`,
			"--jq", ".check_runs[]",
		]),
		runGh(["api", `repos/${repo}/commits/${sha}/status`]),
	]);

	return {
		sha,
		ended,
		checkRuns: runs.exitCode === 0 ? parseCheckRuns(runs.stdout) : [],
		statuses: statuses.exitCode === 0 ? parseStatuses(statuses.stdout) : [],
	};
}

/** Read one check run's annotations through `gh`. */
export async function readAnnotations(config: MonitorConfig, runId: number): Promise<AnnotationReading[] | null> {
	const repo = `${config.owner}/${config.repo}`;
	const res = await runGh([
		"api", "--paginate",
		`repos/${repo}/check-runs/${runId}/annotations`,
		"--jq", ".[]",
	]);
	if (res.exitCode !== 0) return null;
	const out: AnnotationReading[] = [];
	for (const line of res.stdout.split("\n")) {
		const trimmed = line.trim();
		if (!trimmed) continue;
		try {
			const a = JSON.parse(trimmed) as Record<string, unknown>;
			out.push({
				path: String(a.path ?? ""),
				line: typeof a.start_line === "number" ? a.start_line : 0,
				level: String(a.annotation_level ?? "").toLowerCase(),
				title: String(a.title ?? ""),
				message: String(a.message ?? ""),
			});
		} catch {
			continue;
		}
	}
	return out;
}

/** A {@link HeadSource} that reads through `gh`, for one monitored pull request. */
export function ghHeadSource(config: MonitorConfig): HeadSource {
	return {
		head: () => readHead(config),
		annotations: (runId) => readAnnotations(config, runId),
	};
}
