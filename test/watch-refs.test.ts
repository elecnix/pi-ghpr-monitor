/**
 * Short, clickable refs for the watched resources in the status area.
 *
 * Each watch renders as `owner/repo#number` (a run as `owner/repo run #id`)
 * inside an OSC 8 hyperlink whose target is the full GitHub URL, so the text
 * is short and a terminal that supports OSC 8 still opens the right page.
 *
 * Pi joins every extension status into one footer line and truncates it to
 * the terminal width, so several watches cannot wrap there. Two or more
 * watches therefore render in a widget just above the footer, which wraps
 * whole refs and stops at WATCH_REF_MAX_LINES lines with a plain-text
 * `+N more`. A single watch stays in the footer status, as before.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { visibleWidth } from "@earendil-works/pi-tui";

import type { MonitorConfig } from "../src/keys";
import {
	emptyMonitorState,
	formatFooterStatus,
	formatWatchRef,
	layoutWatchRefs,
	linkifyPRRefs,
	watchRefLabel,
	WATCH_REF_MAX_LINES,
} from "../src/render";

vi.mock("@earendil-works/pi-tui", async () => {
	const actual = await import("@earendil-works/pi-tui");
	return { ...actual };
});

vi.mock("../src/gh-monitor-bridge", () => ({
	spawnMonitor: () => ({ abort: () => {}, child: {} }),
	spawnOnce: async () => [],
	resetInstance: () => {},
	prefsGet: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsSet: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsReset: async () => ({ templates: {}, ignoredBots: [], retriggerComments: false }),
	prefsPath: async () => "/dev/null",
}));

import ghprMonitorExtension from "../src/index";

function cfg(over: Partial<MonitorConfig> = {}): MonitorConfig {
	return {
		owner: "elecnix",
		repo: "pi-ghpr-monitor",
		number: 135,
		host: "github.com",
		resourceType: "pr",
		mode: "all",
		intervalSec: 60,
		...over,
	};
}

const OPEN = (url: string) => `\x1b]8;;${url}\x1b\\`;
const CLOSE = "\x1b]8;;\x1b\\";

/** The visible text of a line, with every escape sequence removed. */
function visible(s: string): string {
	return s.replace(/\x1b\]8;[^\x1b\x07]*(?:\x1b\\|\x07)/g, "").replace(/\x1b\[[0-9;]*m/g, "");
}

/**
 * balancedLinks is true when every hyperlink a line opens is closed before a
 * second one opens, and nothing is left open at the end. Counting open and
 * close sequences is not enough: a stray close followed by an opener with no
 * close has one of each and would read as balanced, and a line that split a
 * ref would leak its link into whatever the terminal renders next.
 */
function balancedLinks(line: string): boolean {
	let open: string | null = null;
	const sequence = /\x1b\]8;;([^\x1b]*)\x1b\\/g;
	for (const match of line.matchAll(sequence)) {
		const url = match[1]!;
		if (url === "") {
			// A close with no link open closes nothing.
			if (open === null) return false;
			open = null;
		} else {
			// A link opened while another is still open is never closed.
			if (open !== null) return false;
			open = url;
		}
	}
	if (open !== null) return false;
	// An introducer with no terminator is not a sequence a terminal can close.
	return !line.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "").includes("\x1b]8;;");
}

/** Every OSC 8 span on a line, as [target, display] pairs. */
function links(line: string): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	const re = /\x1b\]8;;([^\x1b]+)\x1b\\([^\x1b]*)\x1b\]8;;\x1b\\/g;
	for (const m of line.matchAll(re)) out.push([m[1]!, m[2]!]);
	return out;
}

describe("watchRefLabel / formatWatchRef", () => {
	it("shortens a pull request to owner/repo#number, linked to the /pull/ URL", () => {
		expect(watchRefLabel(cfg())).toBe("elecnix/pi-ghpr-monitor#135");
		expect(formatWatchRef(cfg())).toBe(
			`${OPEN("https://github.com/elecnix/pi-ghpr-monitor/pull/135")}elecnix/pi-ghpr-monitor#135${CLOSE}`,
		);
	});

	it("shortens an issue to owner/repo#number, linked to the /issues/ URL", () => {
		const issue = cfg({ repo: "pi-schedule", number: 3, resourceType: "issue" });
		expect(watchRefLabel(issue)).toBe("elecnix/pi-schedule#3");
		expect(formatWatchRef(issue)).toBe(
			`${OPEN("https://github.com/elecnix/pi-schedule/issues/3")}elecnix/pi-schedule#3${CLOSE}`,
		);
	});

	it("keeps the run label and links it to the Actions run", () => {
		const run = cfg({ resourceType: "run", number: 0, runId: 99 });
		expect(watchRefLabel(run)).toBe("elecnix/pi-ghpr-monitor run #99");
		expect(links(formatWatchRef(run))).toEqual([
			["https://github.com/elecnix/pi-ghpr-monitor/actions/runs/99", "elecnix/pi-ghpr-monitor run #99"],
		]);
	});

	it("links to the monitor's own host on GitHub Enterprise", () => {
		const ghe = cfg({ host: "ghe.example.com", resourceType: "issue", number: 7 });
		expect(links(formatWatchRef(ghe))).toEqual([
			["https://ghe.example.com/elecnix/pi-ghpr-monitor/issues/7", "elecnix/pi-ghpr-monitor#7"],
		]);
	});

});

describe("formatFooterStatus", () => {
	it("shows an issue as a short ref, not as its URL", () => {
		const out = formatFooterStatus(cfg({ repo: "pi-schedule", number: 3, resourceType: "issue" }), null);
		expect(visible(out)).toBe("📡 elecnix/pi-schedule#3");
		expect(links(out)).toEqual([["https://github.com/elecnix/pi-schedule/issues/3", "elecnix/pi-schedule#3"]]);
	});

	// The footer used to be built as a bare URL and linkified afterwards. A
	// pull request and a run must come out byte for byte as they did then.
	it("renders a pull request exactly as the old URL-then-linkify pipeline did", () => {
		const s = emptyMonitorState();
		s.hasConflict = true;
		s.unresolvedThreads = 1;
		s.generalComments = 2;
		s.failingChecks = ["CI"];
		const before = linkifyPRRefs("📡 https://github.com/elecnix/pi-ghpr-monitor/pull/135 ⚠️💬💭❌", "github.com");
		expect(formatFooterStatus(cfg(), s)).toBe(before);
		const clean = linkifyPRRefs("📡 https://github.com/elecnix/pi-ghpr-monitor/pull/135", "github.com");
		expect(formatFooterStatus(cfg(), null)).toBe(clean);
	});

	it("renders a run exactly as the old URL-then-linkify pipeline did", () => {
		const run = cfg({ resourceType: "run", number: 0, runId: 99 });
		const s = { ...emptyMonitorState(), runStatus: "completed", runConclusion: "failure" };
		const before = linkifyPRRefs("📡 https://github.com/elecnix/pi-ghpr-monitor/actions/runs/99 ❌ failure", "github.com");
		expect(formatFooterStatus(run, s)).toBe(before);
	});
});

describe("balancedLinks", () => {
	it("accepts a well-formed link and rejects one left open", () => {
		const good = formatWatchRef(cfg());
		expect(balancedLinks(good)).toBe(true);
		// Cutting a ref inside its span leaves the open sequence with no close,
		// which is what a split ref would do.
		const cut = good.slice(0, good.indexOf(CLOSE));
		expect(balancedLinks(cut)).toBe(false);
		// A line that opens a second link and never closes it is unbalanced too.
		expect(balancedLinks(good + OPEN("https://github.com/octo/demo/pull/43") + "octo/demo#43")).toBe(false);
		// One close and one open is not balanced: the stray close comes first,
		// so counting them would call this line closed.
		expect(balancedLinks(CLOSE + OPEN("https://github.com/octo/demo/pull/43") + "octo/demo#43")).toBe(false);
		// An introducer without its terminator is not a link a terminal closes.
		expect(balancedLinks("\x1b]8;;https://github.com/octo/demo/pull/43")).toBe(false);
	});
});

describe("layoutWatchRefs", () => {
	const items = (n: number) =>
		Array.from({ length: n }, (_, i) => formatFooterStatus(cfg({ repo: `repo-${i}`, number: 100 + i }), null));

	it("puts every ref on one line when they fit", () => {
		const refs = items(3);
		expect(layoutWatchRefs(refs, 200, visibleWidth, 3)).toEqual([refs.join(" ")]);
	});

	it("wraps whole refs at a narrow width, in order, within the width", () => {
		const refs = items(5);
		const lines = layoutWatchRefs(refs, 60, visibleWidth, 3);
		expect(lines.length).toBeGreaterThan(1);
		expect(lines.length).toBeLessThanOrEqual(3);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(60);
			expect(balancedLinks(line)).toBe(true);
		}
		const shown = lines.flatMap(links).map(([, display]) => display);
		expect(shown).toEqual(refs.map((r) => links(r)[0]![1]));
	});

	it("stops at the line bound with a plain-text +N more that fits", () => {
		const refs = items(12);
		const lines = layoutWatchRefs(refs, 60, visibleWidth, 3);
		expect(lines).toHaveLength(3);
		const last = lines[2]!;
		const m = visible(last).match(/\+(\d+) more$/);
		expect(m).not.toBeNull();
		expect(links(last).every(([, d]) => !d.includes("more"))).toBe(true);
		const shown = lines.flatMap(links).length;
		expect(shown + Number(m![1])).toBe(12);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
	});

	it("returns no lines for a line bound of zero or less", () => {
		const refs = items(3);
		expect(layoutWatchRefs(refs, 60, visibleWidth, 0)).toEqual([]);
		expect(layoutWatchRefs(refs, 60, visibleWidth, -1)).toEqual([]);
	});

	it("gives a ref wider than the line a line of its own", () => {
		const refs = items(2);
		const lines = layoutWatchRefs(refs, 20, visibleWidth, 3);
		expect(lines).toEqual(refs);
	});
});

// --- the extension's status area -------------------------------------------

type Handler = (event: any, ctx: any) => unknown;
type Factory = (tui: unknown, theme: unknown) => { render(width: number): string[] };

/** A Pi process whose UI records the footer status and the widgets. */
class FakePi {
	handlers = new Map<string, Handler[]>();
	tools = new Map<string, { execute: (...a: any[]) => Promise<any> }>();
	status: string | undefined;
	widget: Factory | string[] | undefined;
	widgetPlacement: string | undefined;

	/** tui: the TUI calls a widget factory at once; RPC mode never calls it. */
	constructor(public mode: "tui" | "rpc" = "tui") {
		ghprMonitorExtension({
			on: (name: string, h: Handler) => this.handlers.set(name, [...(this.handlers.get(name) ?? []), h]),
			registerCommand: () => {},
			registerTool: (def: any) => this.tools.set(def.name, def),
			registerMessageRenderer: () => {},
			sendMessage: () => {},
			sendUserMessage: () => {},
			appendEntry: () => {},
		} as any);
	}

	ctx() {
		return {
			sessionManager: {
				getSessionId: () => "sess-refs",
				getSessionFile: () => "/tmp/sess-refs.jsonl",
				getBranch: () => [],
				getEntries: () => [],
			},
			ui: {
				notify: () => {},
				setStatus: (_k: string, v: string | undefined) => { this.status = v; },
				setWidget: (_k: string, content: Factory | string[] | undefined, opts?: { placement?: string }) => {
					this.widget = content;
					this.widgetPlacement = opts?.placement;
					if (this.mode === "tui" && typeof content === "function") content({}, {});
				},
			},
			hasUI: true,
		};
	}

	async emit(name: string) {
		for (const h of this.handlers.get(name) ?? []) await h({ type: name, reason: "startup" }, this.ctx());
	}

	async watch(url: string) {
		await this.tools.get("ghpr-monitor")!.execute("c", { action: "start", url }, undefined, undefined, this.ctx());
	}

	widgetLines(width: number): string[] {
		expect(typeof this.widget).toBe("function");
		return (this.widget as Factory)({}, {}).render(width);
	}
}

const WATCHES = [
	"https://github.com/elecnix/pi-schedule/issues/3",
	"https://github.com/mattzcarey/everystate/issues/42",
	"https://github.com/elecnix/pi-ghpr-monitor/pull/135",
	"https://github.com/elecnix/pi-ghpr-monitor/issues/127",
];

describe("status area", () => {
	let pi: FakePi;
	beforeEach(async () => {
		pi = new FakePi();
		await pi.emit("session_start");
	});

	it("keeps a single watch in the footer status, rendered as before", async () => {
		await pi.watch("https://github.com/elecnix/pi-ghpr-monitor/pull/135");
		expect(pi.status).toBe(
			`📡 ${OPEN("https://github.com/elecnix/pi-ghpr-monitor/pull/135")}elecnix/pi-ghpr-monitor#135${CLOSE}`,
		);
		expect(pi.widget).toBeUndefined();
	});

	it("moves two or more watches to a wrapped widget above the footer", async () => {
		for (const url of WATCHES) await pi.watch(url);
		expect(pi.status).toBeUndefined();
		expect(pi.widgetPlacement).toBe("belowEditor");

		const wide = pi.widgetLines(200);
		expect(wide).toHaveLength(1);
		// Each repository is named once and its watches follow by number, so the
		// list reads as two repositories rather than as four repeated labels.
		expect(visible(wide[0]!)).toBe(
			"📡 elecnix/pi-schedule#3 mattzcarey/everystate#42 elecnix/pi-ghpr-monitor#127 #135",
		);
		// Sorted inside a repository, so 127 is linked before 135 even though it
		// was watched second.
		expect(links(wide[0]!).map(([url]) => url)).toEqual([
			"https://github.com/elecnix/pi-schedule/issues/3",
			"https://github.com/mattzcarey/everystate/issues/42",
			"https://github.com/elecnix/pi-ghpr-monitor/issues/127",
			"https://github.com/elecnix/pi-ghpr-monitor/pull/135",
		]);

		const narrow = pi.widgetLines(60);
		expect(narrow.length).toBeGreaterThan(1);
		expect(narrow.length).toBeLessThanOrEqual(WATCH_REF_MAX_LINES);
		for (const line of narrow) expect(visibleWidth(line)).toBeLessThanOrEqual(60);
		// The same sorted order at a narrow width: a wrap moves a whole ref to the
		// next line, it does not reorder one.
		expect(narrow.flatMap(links).map(([url]) => url)).toEqual([
			"https://github.com/elecnix/pi-schedule/issues/3",
			"https://github.com/mattzcarey/everystate/issues/42",
			"https://github.com/elecnix/pi-ghpr-monitor/issues/127",
			"https://github.com/elecnix/pi-ghpr-monitor/pull/135",
		]);
	});

	it("truncates rather than overflowing a terminal narrower than one ref", async () => {
		for (const url of WATCHES) await pi.watch(url);
		const lines = pi.widgetLines(12);
		expect(lines.length).toBeGreaterThan(0);
		expect(lines.length).toBeLessThanOrEqual(WATCH_REF_MAX_LINES);
		for (const line of lines) {
			expect(visibleWidth(line)).toBeLessThanOrEqual(12);
			// A cut ref must not leave a hyperlink open past the end of its line.
			expect(balancedLinks(line)).toBe(true);
		}
	});

	it("returns to the footer status when the watches drop back to one", async () => {
		for (const url of WATCHES.slice(0, 2)) await pi.watch(url);
		await pi.tools.get("ghpr-monitor")!.execute("c", { action: "stop", url: WATCHES[1] }, undefined, undefined, pi.ctx());
		expect(pi.widget).toBeUndefined();
		expect(visible(pi.status ?? "")).toBe("📡 elecnix/pi-schedule#3");
	});

	it("lists every watch in the footer status when the UI never renders widget factories (RPC)", async () => {
		const rpc = new FakePi("rpc");
		await rpc.emit("session_start");
		for (const url of WATCHES) await rpc.watch(url);
		expect(visible(rpc.status ?? "")).toBe(
			"📡 elecnix/pi-schedule#3 mattzcarey/everystate#42 elecnix/pi-ghpr-monitor#127 #135",
		);
	});
});
