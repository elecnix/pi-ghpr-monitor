/**
 * Unit tests for render.ts — state folding from the event stream and the
 * footer/status display derived from it.
 */
import { describe, it, expect } from "vitest";
import {
	emptyMonitorState,
	updateStateFromNotification,
	formatFooterStatus,
	formatMonitorStatusLine,
	linkifyPRRefs,
	runStatusEmoji,
	type Notification,
} from "../src/render";
import type { MonitorConfig } from "../src/keys";

function cfg(over: Partial<MonitorConfig> = {}): MonitorConfig {
	return {
		owner: "octo",
		repo: "demo",
		number: 42,
		host: "github.com",
		resourceType: "pr",
		mode: "all",
		intervalSec: 60,
		...over,
	};
}

function n(over: Partial<Notification> = {}): Notification {
	return { type: "new-unresolved-threads", message: "m", pr_label: "octo/demo#42", ...over };
}

describe("updateStateFromNotification", () => {
	it("emptyMonitorState initializes lastCommitOid to null", () => {
		const s = emptyMonitorState();
		expect(s.lastCommitOid).toBeNull();
	});

	it("carries the current thread/comment counts", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ unresolved_threads: 3, general_comments: 1 }));
		expect(s.unresolvedThreads).toBe(3);
		expect(s.generalComments).toBe(1);
		expect(s.lastChecked).not.toBeNull();
	});

	it("sets failing checks on new-failing-checks and clears on ci-all-green", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ type: "new-failing-checks", failing_checks: ["CI"] }));
		expect(s.failingChecks).toEqual(["CI"]);
		updateStateFromNotification(s, n({ type: "ci-all-green" }));
		expect(s.failingChecks).toEqual([]);
	});

	it("sets conflict flag (sticky)", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ type: "conflict" }));
		expect(s.hasConflict).toBe(true);
	});

	it("tracks run status transitions", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ type: "run-queued" }));
		expect(s.runStatus).toBe("queued");
		updateStateFromNotification(s, n({ type: "run-in-progress" }));
		expect(s.runStatus).toBe("in_progress");
		updateStateFromNotification(s, n({ type: "run-completed", conclusion: "success" }));
		expect(s.runStatus).toBe("completed");
		expect(s.runConclusion).toBe("success");
	});
});

/** The old status pipeline: a bare URL, linkified afterwards by linkifyPRRefs. */
const asBefore = (text: string): string => linkifyPRRefs(text, "github.com");

describe("formatFooterStatus", () => {
	it("shows a pull request as its short ref inside a hyperlink, with no emojis when clean", () => {
		expect(formatFooterStatus(cfg(), emptyMonitorState())).toBe(
			asBefore("📡 https://github.com/octo/demo/pull/42"),
		);
		expect(formatFooterStatus(cfg(), emptyMonitorState())).toContain("octo/demo#42\x1b]8;;\x1b\\");
	});
	it("shows emojis for each issue type", () => {
		const s = emptyMonitorState();
		s.hasConflict = true;
		s.unresolvedThreads = 2;
		s.generalComments = 1;
		s.failingChecks = ["CI"];
		expect(formatFooterStatus(cfg(), s)).toBe(asBefore("📡 https://github.com/octo/demo/pull/42 ⚠️💬💭❌"));
	});
	it("uses the run ref with a status emoji for run monitors", () => {
		const s = emptyMonitorState();
		s.runStatus = "in_progress";
		expect(formatFooterStatus(cfg({ resourceType: "run", number: 0, runId: 9 }), s)).toBe(
			asBefore("📡 https://github.com/octo/demo/actions/runs/9 🏃"),
		);
	});
	it("shows the queued emoji for queued runs", () => {
		const s = emptyMonitorState();
		s.runStatus = "queued";
		expect(formatFooterStatus(cfg({ resourceType: "run", number: 0, runId: 9 }), s)).toBe(
			asBefore("📡 https://github.com/octo/demo/actions/runs/9 ⏳"),
		);
	});
	it("shows the conclusion emoji + word for completed runs", () => {
		const s = emptyMonitorState();
		s.runStatus = "completed";
		s.runConclusion = "success";
		expect(formatFooterStatus(cfg({ resourceType: "run", number: 0, runId: 9 }), s)).toBe(
			asBefore("📡 https://github.com/octo/demo/actions/runs/9 ✅ success"),
		);
		s.runConclusion = "failure";
		expect(formatFooterStatus(cfg({ resourceType: "run", number: 0, runId: 9 }), s)).toBe(
			asBefore("📡 https://github.com/octo/demo/actions/runs/9 ❌ failure"),
		);
	});
	it("shows an issue as its short ref, linked to the issue page", () => {
		expect(formatFooterStatus(cfg({ resourceType: "issue" }), null)).toBe(
			"📡 \x1b]8;;https://github.com/octo/demo/issues/42\x1b\\octo/demo#42\x1b]8;;\x1b\\",
		);
	});
});

describe("runStatusEmoji", () => {
	it("maps statuses to emojis", () => {
		expect(runStatusEmoji("queued")).toBe("⏳");
		expect(runStatusEmoji("in_progress")).toBe("🏃");
		expect(runStatusEmoji()).toBe("");
	});
	it("maps conclusions to emojis", () => {
		expect(runStatusEmoji("completed", "success")).toBe("✅");
		expect(runStatusEmoji("completed", "failure")).toBe("❌");
		expect(runStatusEmoji("completed", "startup_failure")).toBe("❌");
		expect(runStatusEmoji("completed", "timed_out")).toBe("❌");
		expect(runStatusEmoji("completed", "cancelled")).toBe("🚫");
		expect(runStatusEmoji("completed", "skipped")).toBe("⏭️");
		expect(runStatusEmoji("completed", "neutral")).toBe("➖");
		expect(runStatusEmoji("completed")).toBe("🏁");
	});
});

describe("formatMonitorStatusLine", () => {
	it("reports all-clear when nothing actionable", () => {
		const line = formatMonitorStatusLine(cfg(), emptyMonitorState());
		expect(line).toContain("Monitoring https://github.com/octo/demo/pull/42");
		expect(line).toContain("all clear");
	});
	it("lists actionable items", () => {
		const s = emptyMonitorState();
		s.unresolvedThreads = 2;
		s.failingChecks = ["CI"];
		const line = formatMonitorStatusLine(cfg(), s);
		expect(line).toContain("2 unresolved thread(s)");
		expect(line).toContain("Failing CI: CI");
	});
	it("includes the auto-merge tag for PR monitors", () => {
		const line = formatMonitorStatusLine(cfg({ autoMerge: true }), emptyMonitorState());
		expect(line).toContain("🔀auto-merge");
	});
});
describe("linkifyPRRefs ref kind (issue vs PR)", () => {
	const ACK = "📡 Monitoring patty-io/pi-patty-bg-tasks#32 (polling every 60s)";

	it("links a bare ref on a PR monitor to /pull/ (default)", () => {
		expect(linkifyPRRefs(ACK, "github.com", "markdown")).toContain(
			"[patty-io/pi-patty-bg-tasks#32](https://github.com/patty-io/pi-patty-bg-tasks/pull/32)",
		);
		expect(linkifyPRRefs(ACK, "github.com", "markdown", "pr")).toContain("/pull/32");
	});

	it("links a bare ref on an issue monitor to /issues/ (regression: ack pointed at /pull/)", () => {
		const md = linkifyPRRefs(ACK, "github.com", "markdown", "issue");
		expect(md).toContain(
			"[patty-io/pi-patty-bg-tasks#32](https://github.com/patty-io/pi-patty-bg-tasks/issues/32)",
		);
		expect(md).not.toContain("/pull/");
	});

	it("uses the issue URL in the OSC-8 target for issue monitors", () => {
		const osc = linkifyPRRefs(ACK, "github.com", "osc8", "issue");
		expect(osc).toContain("\x1b]8;;https://github.com/patty-io/pi-patty-bg-tasks/issues/32\x1b\\patty-io/pi-patty-bg-tasks#32\x1b]8;;\x1b\\");
		expect(osc).not.toContain("/pull/");
	});

	it("keeps a genuine PR URL a /pull/ link on an issue monitor", () => {
		// refKind only governs bare owner/repo#n refs; an explicit full URL is
		// whatever it says it is.
		const md = linkifyPRRefs("see https://github.com/octo/demo/pull/7", "github.com", "markdown", "issue");
		expect(md).toContain("[octo/demo#7](https://github.com/octo/demo/pull/7)");
	});
});

describe("a reconnecting watch reports a stale reading as stale (gh-monitor#246)", () => {
	// The notice the gh monitor CLI raises when its stream ends, carrying the
	// fields this extension renders (gh-monitor#246).
	const lost = (over: Partial<Notification> = {}): Notification =>
		n({
			type: "degraded",
			message: "⚠️ API degraded (backend) on octo/demo#42: daemon: connection lost (stream ended without an end-of-stream frame); reconnecting",
			degraded_surface: "backend",
			connection: "lost",
			connection_cause: "broken",
			connection_since: "2026-11-28T21:47:33Z",
			timestamp: "2026-11-28T21:47:33Z",
			...over,
		});

	it("does not stamp the reading time from a notice about the stream", () => {
		const s = emptyMonitorState();
		const read = new Date("2026-11-28T21:45:00Z");
		updateStateFromNotification(s, n({ timestamp: read.toISOString() }));
		expect(s.lastChecked?.toISOString()).toBe(read.toISOString());

		updateStateFromNotification(s, lost());

		expect(s.lastChecked?.toISOString()).toBe(read.toISOString());
		expect(s.connection?.state).toBe("reconnecting");
		expect(s.connection?.since).toBe("2026-11-28T21:47:33Z");
		expect(s.connection?.cause).toBe("broken");
	});

	it("clears the reconnecting state when the stream is back", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, lost());
		updateStateFromNotification(
			s,
			n({
				type: "degraded",
				message: "✅ reconnected to daemon; resuming the watch from where it left off",
				connection: "restored",
				connection_cause: "broken",
				connection_since: "2026-11-28T21:47:33Z",
			}),
		);
		expect(s.connection).toBeNull();
	});

	it("says how old the reading is and when the stream dropped, in the status line", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ timestamp: "2026-11-28T21:45:00Z" }));
		updateStateFromNotification(s, lost());

		const line = formatMonitorStatusLine(cfg(), s, new Date("2026-11-28T21:49:00Z"));

		expect(line).toContain("all clear");
		expect(line).toContain("read 4 min ago");
		// The notice was produced at 21:47:33, two minutes before now. If the
		// age were taken from when the notice was formatted or stamped
		// instead of from the last reading at 21:45, the line would say two
		// minutes and a reader would trust a stale reading as fresh.
		expect(line).not.toContain("read 2 min ago");
		expect(line).toContain("reconnecting since");
		expect(line).not.toContain("Open, all clear (last checked:");
	});

	it("never calls an all-clear reading current without a time it was read", () => {
		const s = emptyMonitorState();
		const line = formatMonitorStatusLine(cfg(), s, new Date("2026-11-28T21:49:00Z"));
		expect(line).toContain("nothing read yet");
	});

	it("never renders an age from a timestamp it cannot parse", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ timestamp: "not a date" }));
		const line = formatMonitorStatusLine(cfg(), s, new Date("2026-11-28T21:49:00Z"));
		expect(line).not.toContain("NaN");
		expect(line).toContain("read just now");
	});

	it("clears a reconnecting state when the loss is final", () => {
		// A backend that cannot resume ends the watch with the stream: gh
		// monitor sends connection "gone", the watch exits, and no restored
		// notice follows. The line must not claim a reconnect that cannot
		// come (gh-monitor#246).
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ timestamp: "2026-11-28T21:45:00Z" }));
		// A reconnecting watch that then loses its last attempt: the state must
		// clear, or the line keeps claiming a reconnect after the watch ended.
		updateStateFromNotification(s, lost());
		expect(s.connection?.state).toBe("reconnecting");
		updateStateFromNotification(
			s,
			lost({
				connection: "gone",
				message: "⚠️ API degraded (backend) on octo/demo#42: relay: stream ended without an end-of-stream frame",
			}),
		);
		expect(s.lastChecked?.toISOString()).toBe("2026-11-28T21:45:00.000Z");
		expect(s.connection).toBeNull();
	});

	it("reports the age and the stream state for run monitors too", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ type: "run-in-progress", timestamp: "2026-11-28T21:45:00Z" }));
		updateStateFromNotification(s, lost());
		const line = formatMonitorStatusLine(
			cfg({ resourceType: "run", number: 0, runId: 9 }),
			s,
			new Date("2026-11-28T21:49:00Z"),
		);
		expect(line).toContain("read 4 min ago");
		expect(line).toContain("reconnecting since");
		expect(line).not.toContain("read 2 min ago");
	});

	it("names a stream the daemon closed on purpose, so the cause is not a crash", () => {
		const s = emptyMonitorState();
		updateStateFromNotification(s, n({ timestamp: "2026-11-28T21:45:00Z" }));
		updateStateFromNotification(
			s,
			lost({
				connection_cause: "closed",
				message: "⚠️ API degraded (backend) on octo/demo#42: daemon: connection lost (daemon closed the stream (handing the socket to its successor)); reconnecting",
			}),
		);
		const line = formatMonitorStatusLine(cfg(), s, new Date("2026-11-28T21:49:00Z"));
		expect(line).toContain("daemon closed the stream");
		expect(line).not.toContain("stream broke");
	});
});
