/**
 * A failure notice must describe the pull request's current head (#143).
 *
 * Two shapes of false failure are covered here. An annotation belongs to the
 * commit whose check run produced it, so once the head moves past that commit,
 * or the pull request merges or closes, the annotation is no longer news. A
 * check run that was cancelled or skipped never reached a verdict, so it is
 * superseded, not failing.
 *
 * The CheckGate tests drive the gate directly with a fake head reader. The
 * extension tests drive the real extension with a fake Pi API, a fake bridge
 * and a fake head reader, and read what reached the session.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

import type { MonitorConfig } from "../src/keys";
import type { Notification } from "../src/render";
import type { AnnotationReading, HeadReading } from "../src/check-gate";

// --- fakes -----------------------------------------------------------------

vi.mock("@earendil-works/pi-tui", () => {
	class Text { constructor(public text: string) {} }
	class Box { children: unknown[] = []; addChild(c: unknown) { this.children.push(c); } }
	const visibleWidth = (s: string) => s.replace(/\x1b\][^\x1b\x07]*(?:\x1b\\|\x07)/g, "").length;
	const truncateToWidth = (s: string, w: number) => (visibleWidth(s) <= w ? s : s.slice(0, w));
	return { Text, Box, visibleWidth, truncateToWidth };
});

interface SpawnCall {
	onNotification: (n: Notification) => void;
	onExit: (code: number | null, stderr: string) => void;
}
const spawnCalls: SpawnCall[] = [];
let onceEvents: Notification[] = [];

vi.mock("../src/gh-monitor-bridge", () => ({
	spawnMonitor: (_config: MonitorConfig, handlers: SpawnCall) => {
		spawnCalls.push({ onNotification: handlers.onNotification, onExit: handlers.onExit });
		return { abort: () => {}, child: {} };
	},
	spawnOnce: async () => onceEvents,
	resetInstance: () => {},
	prefsGet: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsSet: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsReset: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsPath: async () => "/dev/null",
}));

vi.mock("../src/failure-logs", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/failure-logs")>();
	return {
		...actual,
		headCommitOid: async () => liveHead?.sha ?? null,
		fetchFailureLogsForCommit: async () => [],
	};
});

/** What the fake GitHub API answers for the pull request's head right now. */
let liveHead: HeadReading | null = null;
let liveAnnotations: Record<number, AnnotationReading[]> = {};
let headReads = 0;
/** When set, the fake head read waits on it, so a test can act mid-read. */
let headGate: Promise<void> | null = null;

vi.mock("../src/check-gate", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../src/check-gate")>();
	return {
		...actual,
		// The extension asks ghHeadSource for a reader; this one answers from
		// the head the fake API serves. Everything the gate does with the
		// reading is the real implementation.
		ghHeadSource: () => ({
			head: async () => {
				headReads++;
				if (headGate) await headGate;
				return liveHead;
			},
			annotations: async (runId: number) => liveAnnotations[runId] ?? null,
		}),
	};
});

import ghprMonitorExtension from "../src/index";
import { CheckGate } from "../src/check-gate";

type Handler = (event: any, ctx: any) => unknown;

class FakePi {
	handlers = new Map<string, Handler[]>();
	tools = new Map<string, { execute: (...a: any[]) => Promise<any> }>();
	sent: Array<{ message: any; options: any }> = [];
	status: string | undefined;

	constructor() {
		ghprMonitorExtension(this.api() as any);
	}

	api() {
		return {
			on: (name: string, h: Handler) => {
				const list = this.handlers.get(name) ?? [];
				list.push(h);
				this.handlers.set(name, list);
			},
			registerCommand: () => {},
			registerTool: (def: any) => this.tools.set(def.name, def),
			registerMessageRenderer: () => {},
			sendMessage: (message: any, options?: any) => this.sent.push({ message, options }),
			sendUserMessage: () => {},
			appendEntry: () => {},
		};
	}

	ctx() {
		return {
			sessionManager: {
				getSessionId: () => "sess-ff",
				getSessionFile: () => "/tmp/sess-ff.jsonl",
				getBranch: () => [],
				getEntries: () => [],
			},
			ui: {
				notify: () => {},
				setStatus: (_k: string, v: string | undefined) => { this.status = v; },
				setWidget: () => {},
			},
			hasUI: true,
		};
	}

	async emit(name: string, event: any = {}) {
		for (const h of this.handlers.get(name) ?? []) await h({ type: name, ...event }, this.ctx());
	}

	async tool(params: Record<string, unknown>) {
		return this.tools.get("ghpr-monitor")!.execute("call-1", params, undefined, undefined, this.ctx());
	}

	/** Every message body that reached the session, in order. */
	bodies(): string[] {
		return this.sent.map((s) => String(s.message.content));
	}
}

/** Let the gate's reads and the delivery chain finish. */
async function settle(): Promise<void> {
	for (let i = 0; i < 20; i++) await new Promise((r) => setImmediate(r));
}

const SHA_A = "8f32433aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const SHA_B = "4b89708dbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const ANNOTATION_25 = "typecheck [FAILURE] test/unit/test-timeout.test.ts:25:  — Argument of type 'string | undefined' is not assignable to parameter of type 'string'.";
const ANNOTATION_29 = "typecheck [FAILURE] test/unit/test-timeout.test.ts:29:  — Argument of type 'string | undefined' is not assignable to parameter of type 'string'.";
const ANNOTATION_REST: AnnotationReading[] = [
	{ path: "test/unit/test-timeout.test.ts", line: 25, level: "failure", title: "", message: "Argument of type 'string | undefined' is not assignable to parameter of type 'string'." },
	{ path: "test/unit/test-timeout.test.ts", line: 29, level: "failure", title: "", message: "Argument of type 'string | undefined' is not assignable to parameter of type 'string'." },
];

function headA(): HeadReading {
	return {
		sha: SHA_A,
		ended: false,
		checkRuns: [{ id: 101, name: "typecheck", status: "completed", conclusion: "failure", startedAt: "2026-11-29T22:00:00Z", annotations: 2 }],
		statuses: [],
	};
}

function headB(): HeadReading {
	return {
		sha: SHA_B,
		ended: false,
		checkRuns: [{ id: 201, name: "typecheck", status: "completed", conclusion: "success", startedAt: "2026-11-29T22:10:00Z", annotations: 0 }],
		statuses: [],
	};
}

function failing(checks: string[]): Notification {
	return {
		type: "new-failing-checks",
		pr_label: "octo/demo#42",
		message: `❌ Failing CI checks on octo/demo#42: ${checks.join(", ")}`,
		failing_checks: checks,
		pr_url: "https://github.com/octo/demo/pull/42",
	};
}

function annotations(lines: string[], checks = "typecheck"): Notification {
	return {
		type: "check-annotations",
		pr_label: "octo/demo#42",
		message: `📋 ${lines.length} annotation(s) from ${checks} on octo/demo#42`,
		detail: lines.join("\n"),
		pr_url: "https://github.com/octo/demo/pull/42",
	};
}

function commit(sha: string): Notification {
	return {
		type: "new-commit",
		pr_label: "octo/demo#42",
		message: `📝 New commit ${sha.slice(0, 7)} pushed to octo/demo#42`,
		commit_short_oid: sha.slice(0, 7),
		commit_url: `https://github.com/octo/demo/commit/${sha.slice(0, 7)}`,
	};
}

function gateOver(read: () => HeadReading | null, notes: Record<number, AnnotationReading[]> = {}): CheckGate {
	return new CheckGate({ head: async () => read(), annotations: async (id) => notes[id] ?? [] }, { ttlMs: 0 });
}

beforeEach(() => {
	spawnCalls.length = 0;
	onceEvents = [];
	headGate = null;
	liveHead = null;
	liveAnnotations = {};
	headReads = 0;
});

// --- the gate ----------------------------------------------------------------

describe("CheckGate pins an annotation to the head it came from", () => {
	it("delivers an annotation of the current head once", async () => {
		const gate = gateOver(headA, { 101: ANNOTATION_REST });
		const n = annotations([ANNOTATION_25, ANNOTATION_29]);
		const out = await gate.pass(n);
		expect(out.notices).toEqual([n]);
		expect(out.headSha).toBe(SHA_A);
	});

	it("sends no new failure notice for an annotation of the previous head", async () => {
		let head = headA();
		const gate = gateOver(() => head, { 101: ANNOTATION_REST });
		expect((await gate.pass(annotations([ANNOTATION_25, ANNOTATION_29]))).notices).toHaveLength(1);

		// The fix lands as a new head, where typecheck passes with no annotations.
		head = headB();
		gate.observe(commit(SHA_B));
		const second = await gate.pass(annotations([ANNOTATION_25, ANNOTATION_29]));
		expect(second.notices).toEqual([]);
		const again = await gate.pass(failing(["typecheck"]));
		expect(again.notices).toEqual([]);
	});

	it("never re-emits an annotation already sent for that head", async () => {
		const gate = gateOver(headA, { 101: ANNOTATION_REST });
		expect((await gate.pass(annotations([ANNOTATION_25, ANNOTATION_29]))).notices).toHaveLength(1);
		expect((await gate.pass(annotations([ANNOTATION_25, ANNOTATION_29]))).notices).toEqual([]);
		expect((await gate.pass(failing(["typecheck"]))).notices).toHaveLength(1);
		expect((await gate.pass(failing(["typecheck"]))).notices).toEqual([]);
	});

	it("keeps only the annotations the current head still carries, and recounts them", async () => {
		const gate = gateOver(headA, { 101: [ANNOTATION_REST[0]!] });
		const out = await gate.pass(annotations([ANNOTATION_25, ANNOTATION_29]));
		expect(out.notices).toHaveLength(1);
		expect(out.notices[0]!.detail).toBe(ANNOTATION_25);
		expect(out.notices[0]!.message).toBe("📋 1 annotation(s) from typecheck on octo/demo#42");
	});

	it("stops emitting once the pull request merged or closed", async () => {
		const gate = gateOver(headA, { 101: ANNOTATION_REST });
		gate.observe({ type: "merged", message: "🔀 PR octo/demo#42 was merged. Monitoring stopped." });
		expect(gate.ended).toBe(true);
		expect((await gate.pass(failing(["typecheck"]))).notices).toEqual([]);
		expect((await gate.pass(annotations([ANNOTATION_25]))).notices).toEqual([]);
	});

	it("stops emitting when the API reads the pull request as merged", async () => {
		const gate = gateOver(() => ({ ...headA(), ended: true }), { 101: ANNOTATION_REST });
		expect((await gate.pass(failing(["typecheck"]))).notices).toEqual([]);
		expect(gate.ended).toBe(true);
	});

	it("drops a green whose head the read head has moved past", async () => {
		const gate = gateOver(headB);
		const out = await gate.pass({
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 8f32433: 1 checks passed (typecheck), none failing or pending",
			head_sha: SHA_A,
		});
		expect(out.notices).toEqual([]);
	});

	it("reads the newest commit status for a context, not the first in the payload", async () => {
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [],
			// Payload order and update time disagree, so reading the first entry
			// would decide on the old success and hide the failure.
			statuses: [
				{ context: "ci/legacy", state: "success", updatedAt: "2026-11-29T22:00:00Z" },
				{ context: "ci/legacy", state: "failure", updatedAt: "2026-11-29T22:10:00Z" },
			],
		}));
		const out = await gate.pass(failing(["ci/legacy"]));
		expect(out.notices.map((n) => n.type)).toEqual(["new-failing-checks"]);
	});

	it("does not fold an annotation line for another check into the block before it", async () => {
		const gate = gateOver(headA, { 101: [ANNOTATION_REST[0]!] });
		const out = await gate.pass(annotations([
			ANNOTATION_25,
			"oldcheck [FAILURE] src/gone.ts:3:  — from a check this head does not have",
		]));
		expect(out.notices).toHaveLength(1);
		expect(out.notices[0]!.detail).toBe(ANNOTATION_25);
	});

	it("matches an annotation against the attempt that decided the check, not a later cancellation", async () => {
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [
				{ id: 801, name: "typecheck", status: "completed", conclusion: "failure", startedAt: "2026-11-29T22:00:00Z", annotations: 1 },
				{ id: 802, name: "typecheck", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:05:00Z", annotations: 0 },
			],
			statuses: [],
		}), { 801: [ANNOTATION_REST[0]!], 802: [] });
		const out = await gate.pass(annotations([ANNOTATION_25]));
		expect(out.notices).toHaveLength(1);
	});

	it("delivers a warning annotation carried by a passing check of this head", async () => {
		const warn: AnnotationReading[] = [{ path: "src/a.ts", line: 7, level: "warning", title: "", message: "Prefer const over let" }];
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [{ id: 601, name: "lint", status: "completed", conclusion: "success", startedAt: "2026-11-29T22:00:00Z", annotations: 1 }],
			statuses: [],
		}), { 601: warn });
		const out = await gate.pass(annotations(["lint [WARNING] src/a.ts:7:  — Prefer const over let"], "lint"));
		expect(out.notices).toHaveLength(1);
	});

	it("keeps a failure whose check the head cannot resolve, so a real red is never hidden", async () => {
		const gate = gateOver(headA);
		const out = await gate.pass(failing(["deploy-please (workflow never started: startup_failure, so its checks and comments will not arrive; run https://github.com/octo/demo/actions/runs/9)"]));
		expect(out.notices.map((n) => n.type)).toEqual(["new-failing-checks"]);
	});

	it("passes an event through unchanged when the head cannot be read", async () => {
		const gate = gateOver(() => null);
		const n = failing(["typecheck"]);
		const out = await gate.pass(n);
		expect(out.notices).toEqual([n]);
		expect(out.headSha).toBeNull();
	});
});

describe("CheckGate reads a cancelled run as superseded, not failing", () => {
	const CANCEL_TEXT = "pr-body [FAILURE] .github:1:  — Canceling since a higher priority waiting request for pr-body-format-refs/pull/314/merge exists";

	function cancelledHead(): HeadReading {
		return {
			sha: SHA_A,
			ended: false,
			checkRuns: [
				{ id: 301, name: "pr-body", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:00:00Z", annotations: 1 },
				{ id: 302, name: "lint", status: "completed", conclusion: "skipped", startedAt: "2026-11-29T22:00:00Z", annotations: 0 },
				{ id: 303, name: "test", status: "completed", conclusion: "failure", startedAt: "2026-11-29T22:00:00Z", annotations: 0 },
			],
			statuses: [],
		};
	}

	it("turns a cancelled or skipped check into a run-superseded notice that never says failure", async () => {
		const gate = gateOver(cancelledHead);
		const out = await gate.pass(failing(["pr-body", "lint"]));
		expect(out.notices.map((n) => n.type)).toEqual(["run-superseded"]);
		const notice = out.notices[0]!;
		expect(notice.superseded_checks).toEqual(["pr-body", "lint"]);
		expect(notice.failing_checks).toBeUndefined();
		expect(notice.message).not.toMatch(/fail/i);
		expect(notice.message).toContain("never reached a verdict");
		expect(notice.message).toContain("pr-body (cancelled)");
		expect(notice.message).toContain("lint (skipped)");
	});

	it("splits a mixed event: the real failure stays a failure, the cancellation is superseded", async () => {
		const gate = gateOver(cancelledHead);
		const out = await gate.pass(failing(["pr-body", "test"]));
		expect(out.notices.map((n) => n.type)).toEqual(["new-failing-checks", "run-superseded"]);
		expect(out.notices[0]!.failing_checks).toEqual(["test"]);
		expect(out.notices[0]!.message).toBe("❌ Failing CI checks on octo/demo#42: test");
		expect(out.notices[1]!.superseded_checks).toEqual(["pr-body"]);
	});

	it("drops the concurrency cancellation's own annotation", async () => {
		const gate = gateOver(cancelledHead, { 301: [{ path: ".github", line: 1, level: "failure", title: "", message: "Canceling since a higher priority waiting request for pr-body-format-refs/pull/314/merge exists" }] });
		expect((await gate.pass(annotations([CANCEL_TEXT], "pr-body"))).notices).toEqual([]);
	});

	it("keeps a real verdict over a newer cancellation of the same check", async () => {
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [
				{ id: 401, name: "test", status: "completed", conclusion: "failure", startedAt: "2026-11-29T22:00:00Z", annotations: 0 },
				{ id: 402, name: "test", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:05:00Z", annotations: 0 },
			],
			statuses: [],
		}));
		const out = await gate.pass(failing(["test"]));
		expect(out.notices.map((n) => n.type)).toEqual(["new-failing-checks"]);
	});

	it("lets a passing rerun decide over an older failing attempt", async () => {
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [
				{ id: 701, name: "test", status: "completed", conclusion: "failure", startedAt: "2026-11-29T22:00:00Z", annotations: 0 },
				{ id: 702, name: "test", status: "completed", conclusion: "success", startedAt: "2026-11-29T22:05:00Z", annotations: 0 },
			],
			statuses: [],
		}));
		const out = await gate.pass(failing(["test"]));
		expect(out.notices).toEqual([]);
		expect(out.resolved).toEqual(["test"]);
	});

	it("says nothing about a check whose replacement run is still in progress", async () => {
		const gate = gateOver(() => ({
			sha: SHA_A,
			ended: false,
			checkRuns: [
				{ id: 501, name: "pr-body", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:00:00Z", annotations: 1 },
				{ id: 502, name: "pr-body", status: "in_progress", conclusion: null, startedAt: "2026-11-29T22:01:00Z", annotations: 0 },
			],
			statuses: [],
		}));
		expect((await gate.pass(failing(["pr-body"]))).notices).toEqual([]);
	});
});

// --- the extension -------------------------------------------------------------

async function watch(): Promise<{ pi: FakePi; feed: (n: Notification) => Promise<void> }> {
	const pi = new FakePi();
	await pi.emit("session_start", { reason: "startup" });
	await pi.tool({ action: "start", url: "octo/demo#42" });
	const call = spawnCalls.at(-1)!;
	return {
		pi,
		feed: async (n) => {
			call.onNotification(n);
			await settle();
		},
	};
}

/** Deliver a failing-checks event and let it land, for tests that need history. */
async function feedFailing(pi: FakePi, check: string): Promise<void> {
	const call = spawnCalls.at(-1)!;
	call.onNotification(failing([check]));
	await settle();
	void pi;
}

describe("the extension relays only failures of the current head", () => {
	it("sends no failure notice for an annotation of the previous head on a second poll", async () => {
		liveHead = headA();
		liveAnnotations = { 101: ANNOTATION_REST };
		const { pi, feed } = await watch();

		await feed(failing(["typecheck"]));
		await feed(annotations([ANNOTATION_25, ANNOTATION_29]));
		const firstPoll = pi.sent.length;
		expect(pi.bodies().some((b) => b.includes("test-timeout.test.ts:25"))).toBe(true);

		liveHead = headB();
		// GitHub reports the new head's typecheck run with no annotations.
		liveAnnotations = { 101: ANNOTATION_REST, 201: [] };
		await feed(commit(SHA_B));
		const afterCommit = pi.sent.length;
		expect(afterCommit).toBe(firstPoll + 1);

		// The second poll repeats the first head's annotation and check.
		await feed(annotations([ANNOTATION_25, ANNOTATION_29]));
		await feed(failing(["typecheck"]));
		expect(pi.bodies().slice(afterCommit)).toEqual([]);
		expect(pi.status).not.toContain("❌");
	});

	it("stops emitting after the merge, even for an event already in flight", async () => {
		liveHead = headA();
		liveAnnotations = { 101: ANNOTATION_REST };
		const { pi } = await watch();
		const call = spawnCalls.at(-1)!;

		call.onNotification(failing(["typecheck"]));
		call.onNotification({ type: "merged", pr_label: "octo/demo#42", message: "🔀 PR octo/demo#42 was merged. Monitoring stopped." });
		call.onNotification(annotations([ANNOTATION_25]));
		await settle();

		expect(pi.bodies().some((b) => b.includes("was merged"))).toBe(true);
		expect(pi.bodies().some((b) => b.includes("Failing CI"))).toBe(false);
		expect(pi.bodies().some((b) => b.includes("annotation"))).toBe(false);
	});

	it("does not count a cancelled run as failing, and reads green once the real check finishes", async () => {
		liveHead = {
			sha: SHA_A,
			ended: false,
			checkRuns: [{ id: 301, name: "pr-body", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:00:00Z", annotations: 1 }],
			statuses: [],
		};
		const { pi, feed } = await watch();

		await feed(failing(["pr-body"]));
		expect(pi.bodies().some((b) => b.includes("Failing CI"))).toBe(false);
		const superseded = pi.sent.find((s) => String(s.message.content).includes("pr-body (cancelled)"));
		expect(superseded).toBeDefined();
		// A superseded run asks nothing of the agent, so it does not start a turn.
		expect(superseded!.options).toBeUndefined();
		expect(pi.status).not.toContain("❌");
		let status = await pi.tool({ action: "status" });
		expect(status.details.monitors[0].state.failingChecks).toEqual([]);

		// The replacement run finishes green.
		await feed({
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 8f32433: 1 checks passed (pr-body), none failing or pending",
			head_sha: SHA_A,
		});
		status = await pi.tool({ action: "status" });
		expect(status.details.monitors[0].state.failingChecks).toEqual([]);
		expect(status.content[0].text).toContain("✨ Open, all clear");
		expect(pi.status).not.toContain("❌");
	});

	it("drops a queued green notice when the pull request merges before the turn ends", async () => {
		liveHead = headB();
		const { pi } = await watch();
		const call = spawnCalls.at(-1)!;
		await pi.emit("turn_start");
		call.onNotification({
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 4b89708: 1 checks passed (typecheck), none failing or pending",
			head_sha: SHA_B,
		});
		// Let the green notice reach the queue first, then merge.
		await settle();
		call.onNotification({ type: "merged", pr_label: "octo/demo#42", message: "🔀 PR octo/demo#42 was merged. Monitoring stopped." });
		await settle();
		await pi.emit("turn_end");
		expect(pi.bodies().filter((b) => b.includes("CI green"))).toEqual([]);
		expect(pi.bodies().some((b) => b.includes("was merged"))).toBe(true);
	});

	it("drops a queued one-shot failure when the pull request merges before the turn ends", async () => {
		liveHead = headA();
		const { pi } = await watch();
		const call = spawnCalls.at(-1)!;
		await pi.emit("turn_start");
		onceEvents = [failing(["typecheck"])];
		await pi.tool({ action: "check", url: "octo/demo#42" });
		await settle();
		call.onNotification({ type: "merged", pr_label: "octo/demo#42", message: "🔀 PR octo/demo#42 was merged. Monitoring stopped." });
		await settle();
		await pi.emit("turn_end");
		expect(pi.bodies().filter((b) => b.includes("Failing CI"))).toEqual([]);
	});

	it("clears a check the manual check finds green", async () => {
		liveHead = headA();
		const { pi } = await watch();
		await feedFailing(pi, "typecheck");
		await settle();
		let status = await pi.tool({ action: "status" });
		expect(status.details.monitors[0].state.failingChecks).toEqual(["typecheck"]);

		// The stateless --once process re-emits the old failure; the head says
		// the check passes now, so the check leaves the failing list.
		liveHead = headB();
		onceEvents = [failing(["typecheck"])];
		await pi.tool({ action: "check", url: "octo/demo#42" });
		await settle();
		status = await pi.tool({ action: "status" });
		expect(status.details.monitors[0].state.failingChecks).toEqual([]);
	});

	it("keeps the auto-merge nudge on a gated green notice", async () => {
		liveHead = headB();
		const { pi, feed } = await watch();
		await pi.tool({ action: "merge", url: "octo/demo#42" });
		await feed({
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 4b89708: 1 checks passed (typecheck), none failing or pending",
			head_sha: SHA_B,
		});
		const green = pi.bodies().find((b) => b.includes("CI green"));
		expect(green).toContain("consider merging now");
	});

	it("checks a one-shot --once event against the live monitor's gate", async () => {
		liveHead = headA();
		const { pi } = await watch();
		await feedFailing(pi, "typecheck");
		await settle();
		const before = pi.sent.length;
		expect(before).toBeGreaterThan(0);
		// The stateless --once process re-reads the same failing check. A gate of
		// its own would send it again; the live monitor's gate has seen this head.
		onceEvents = [failing(["typecheck"])];
		await pi.tool({ action: "check", url: "octo/demo#42" });
		await settle();
		expect(pi.sent.length).toBe(before);
	});

	it("sends nothing when the watch is stopped while the head read is in flight", async () => {
		liveHead = headA();
		let release!: () => void;
		headGate = new Promise<void>((r) => { release = r; });
		const pi = new FakePi();
		await pi.emit("session_start", { reason: "startup" });
		await pi.tool({ action: "start", url: "octo/demo#42" });
		const call = spawnCalls.at(-1)!;
		call.onNotification(annotations([ANNOTATION_25]));
		// Let the chain reach the head read, so the stop lands mid-read.
		await settle();
		expect(headReads).toBe(1);
		await pi.tool({ action: "stop", url: "octo/demo#42" });
		release();
		await settle();
		expect(pi.bodies()).toEqual([]);
	});

	it("suppresses run-superseded when the events allowlist leaves it out", async () => {
		liveHead = {
			sha: SHA_A,
			ended: false,
			checkRuns: [{ id: 301, name: "pr-body", status: "completed", conclusion: "cancelled", startedAt: "2026-11-29T22:00:00Z", annotations: 1 }],
			statuses: [],
		};
		const pi = new FakePi();
		await pi.emit("session_start", { reason: "startup" });
		await pi.tool({ action: "start", url: "octo/demo#42", events: ["new-failing-checks", "merged"] });
		const call = spawnCalls.at(-1)!;
		call.onNotification(failing(["pr-body"]));
		await settle();
		// The event carries nothing the allowlist admits, so no message of any
		// wording may reach the session.
		expect(pi.sent).toEqual([]);
	});

	it("keeps the single-watch notice byte for byte for one failing check on the current head", async () => {
		liveHead = headA();
		const { pi, feed } = await watch();

		await feed(failing(["typecheck"]));
		const notices = pi.sent.filter((s) => s.message.customType === "ghpr-monitor");
		expect(notices).toHaveLength(1);
		const [notice] = notices;
		expect(notice!.message.content).toBe(
			"❌ Failing CI checks on [octo/demo#42](https://github.com/octo/demo/pull/42): typecheck",
		);
		expect(notice!.message.details.concise).toBe(
			"❌ Failing CI checks on \x1b]8;;https://github.com/octo/demo/pull/42\x1b\\octo/demo#42\x1b]8;;\x1b\\: typecheck",
		);
		expect(notice!.message.display).toBe(true);
		expect(notice!.options).toEqual({ deliverAs: "followUp", triggerTurn: true });
		expect(pi.status).toBe(
			"📡 \x1b]8;;https://github.com/octo/demo/pull/42\x1b\\octo/demo#42\x1b]8;;\x1b\\ ❌",
		);
	});
});

describe("a degraded notice", () => {
	it("never moves the reading time but still carries the counts it was sent with", async () => {
		const { emptyMonitorState, updateStateFromNotification } = await import("../src/render");
		const state = emptyMonitorState();
		state.lastChecked = new Date("2026-11-29T22:00:00Z");
		updateStateFromNotification(state, {
			type: "degraded",
			message: "⚠️ API degraded (rest): 502",
			degraded_surface: "rest",
			unresolved_threads: 5,
			general_comments: 2,
		});
		expect(state.lastChecked?.toISOString()).toBe("2026-11-29T22:00:00.000Z");
		expect(state.unresolvedThreads).toBe(5);
		expect(state.generalComments).toBe(2);
	});
});

// --- the gh-backed reader's parsing -----------------------------------------

describe("parsing what GitHub reports for a head", () => {
	it("reads check runs from the paginated NDJSON gh api emits", async () => {
		const { parseCheckRuns } = await import("../src/check-gate");
		const runs = parseCheckRuns([
			JSON.stringify({ id: 7, name: "ci", status: "completed", conclusion: "success", started_at: "2026-11-29T22:00:00Z", output: { annotations_count: 0 } }),
			JSON.stringify({ id: 8, name: "", status: "completed", conclusion: "cancelled", app: { slug: "GitHub Actions" }, output: { annotations_count: 1 } }),
			"not json",
		].join("\n"));
		expect(runs).toEqual([
			{ id: 7, name: "ci", status: "completed", conclusion: "success", startedAt: "2026-11-29T22:00:00Z", annotations: 0 },
			{ id: 8, name: "GitHub Actions", status: "completed", conclusion: "cancelled", startedAt: null, annotations: 1 },
		]);
	});

	it("reads old-style commit status contexts, and tolerates a broken payload", async () => {
		const { parseStatuses } = await import("../src/check-gate");
		expect(parseStatuses(JSON.stringify({ statuses: [{ context: "ci/legacy", state: "failure" }, { context: 3 }] }))).toEqual([
			{ context: "ci/legacy", state: "failure" },
		]);
		expect(parseStatuses("not json")).toEqual([]);
	});

	it("splits an annotation detail into blocks, one per check, keeping multi-line messages", async () => {
		const { splitAnnotationBlocks } = await import("../src/check-gate");
		const blocks = splitAnnotationBlocks([
			"test [FAILURE] a.test.ts:1:  — first line",
			"second line of the same message",
			"lint [WARNING] b.ts:2:  — prefer const",
			"⚠️  Annotation count may be incomplete — 2 shown here.",
		].join("\n"), ["test", "lint"]);
		expect(blocks).toEqual([
			{ check: "test", text: "test [FAILURE] a.test.ts:1:  — first line\nsecond line of the same message" },
			{ check: "lint", text: "lint [WARNING] b.ts:2:  — prefer const" },
		]);
	});
});

describe("a delivered notice carries the evidence its verdict was judged on", () => {
	it("keeps the head and the checks on a green", async () => {
		liveHead = headB();
		const { pi, feed } = await watch();
		await feed({
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 4b89708: 2 checks passed (typecheck, pr-body), none failing or pending",
			head_sha: SHA_B,
			passed_checks: ["typecheck", "pr-body"],
			timestamp: "2026-12-02T19:24:24Z",
		});
		const sent = pi.sent.find((s) => String(s.message.content).includes("CI green"));
		expect(sent?.message.details?.evidence).toEqual({
			type: "ci-all-green",
			head_sha: SHA_B,
			passed_checks: ["typecheck", "pr-body"],
			read_at: "2026-12-02T19:24:24Z",
		});
	});

	it("keeps the evidence on a check-triggered notice", async () => {
		liveHead = headB();
		const { pi } = await watch();
		onceEvents = [{
			type: "ci-all-green",
			pr_label: "octo/demo#42",
			message: "✅ CI green on octo/demo#42 at 4b89708: 1 checks passed (typecheck), none failing or pending",
			head_sha: SHA_B,
			passed_checks: ["typecheck"],
			timestamp: "2026-12-02T19:24:24Z",
		}];
		await pi.tool({ action: "check", url: "octo/demo#42" });
		await settle();
		const sent = pi.sent.find((s) => String(s.message.content).includes("CI green"));
		expect(sent?.message.details?.evidence).toMatchObject({
			type: "ci-all-green",
			head_sha: SHA_B,
			passed_checks: ["typecheck"],
		});
	});
});
