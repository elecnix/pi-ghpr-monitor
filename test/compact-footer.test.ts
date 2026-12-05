/**
 * The status area lists the watched resources, and it wrote `owner/repo` on
 * every one of them. Five watches over two repositories therefore read:
 *
 *   📡 elecnix/bellwether#552 📡 elecnix/bellwether-topology#45 📡 elecnix/bellwether#593
 *   📡 elecnix/bellwether#622 📡 elecnix/bellwether#639
 *
 * which is 132 visible characters and two lines above the transcript. The
 * operator asked for a compact list; #142 shortened a URL to a label and left
 * the repetition in place.
 *
 * The rule these tests pin: `owner/repo` is written once per repository, each
 * following ref in that repository is its number alone, `📡` opens the list
 * instead of each item, and every ref keeps its own hyperlink and its own
 * indicators. A single watch reads exactly as it did before.
 */
import { describe, it, expect } from "vitest";
import {
	compactWatchRef,
	formatCompactFooterRefs,
	groupWatches,
	emptyMonitorState,
	type WatchRefEntry,
} from "../src/render";
import type { MonitorConfig } from "../src/keys";

function cfg(over: Partial<MonitorConfig> = {}): MonitorConfig {
	return {
		owner: "elecnix",
		repo: "bellwether",
		number: 638,
		host: "github.com",
		resourceType: "pr",
		mode: "all",
		intervalSec: 60,
		...over,
	};
}

function entry(over: Partial<MonitorConfig> = {}, state = emptyMonitorState()): WatchRefEntry {
	return { config: cfg(over), state };
}

/** What a reader sees, with the OSC 8 escapes removed, so a width assertion measures text and not escapes. */
function visible(s: string): string {
	return s.replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "");
}

describe("groupWatches", () => {
	it("keeps the first-seen repository order and sorts by number inside a group", () => {
		const groups = groupWatches([entry({ number: 639 }), entry({ repo: "bellwether-topology", number: 45 }), entry({ number: 552 })]);
		expect(groups.map((g) => `${g.owner}/${g.repo}`)).toEqual(["elecnix/bellwether", "elecnix/bellwether-topology"]);
		expect(groups[0]!.watches.map((w) => w.config.number)).toEqual([552, 639]);
	});

	it("treats the same repository on another host as another group", () => {
		const groups = groupWatches([entry({ number: 1 }), entry({ number: 2, host: "github.example.com" })]);
		expect(groups).toHaveLength(2);
	});

	it("keeps a workflow run and a pull request of one repository in one group", () => {
		const groups = groupWatches([entry({ number: 7 }), entry({ resourceType: "run", number: 0, runId: 9 })]);
		expect(groups).toHaveLength(1);
		expect(groups[0]!.watches).toHaveLength(2);
	});
});

describe("compactWatchRef", () => {
	it("writes the repository on the first ref of a group", () => {
		expect(visible(compactWatchRef(entry({ number: 638 }), true))).toBe("elecnix/bellwether#638");
	});

	it("writes only the number on the refs that follow", () => {
		expect(visible(compactWatchRef(entry({ number: 639 }), false))).toBe("#639");
	});

	it("keeps its own hyperlink when the repository is omitted", () => {
		expect(compactWatchRef(entry({ number: 639 }), false)).toContain(
			"\x1b]8;;https://github.com/elecnix/bellwether/pull/639\x1b\\",
		);
	});

	it("keeps the indicators of the state it was given", () => {
		const state = { ...emptyMonitorState(), hasConflict: true, unresolvedThreads: 2, failingChecks: ["test"] };
		expect(visible(compactWatchRef(entry({ number: 639 }, state), false))).toBe("#639 ⚠️💬❌");
	});

	it("compacts a workflow run to its id", () => {
		const state = { ...emptyMonitorState(), runStatus: "in_progress" };
		expect(visible(compactWatchRef(entry({ resourceType: "run", number: 0, runId: 9 }, state), false))).toBe("run #9 🏃");
	});
});

describe("formatCompactFooterRefs", () => {
	it("names each repository once across five watches over two repositories", () => {
		const refs = formatCompactFooterRefs([
			entry({ number: 638 }),
			entry({ number: 639 }),
			entry({ number: 552 }),
			entry({ repo: "bellwether-topology", number: 45 }),
			entry({ repo: "bellwether-topology", number: 48 }),
		]).map(visible);

		expect(refs.join(" ")).toBe(
			"📡 elecnix/bellwether#552 #638 #639 elecnix/bellwether-topology#45 #48",
		);
	});

	it("fits the five watches that used two lines into one, at 100 columns", () => {
		const watched = [
			entry({ number: 552 }),
			entry({ repo: "bellwether-topology", number: 45 }),
			entry({ number: 593 }),
			entry({ number: 622 }),
			entry({ number: 639 }),
		];
		const compact = formatCompactFooterRefs(watched).map(visible).join(" ");

		expect(compact.length).toBeLessThanOrEqual(100);
		expect(compact).toBe("📡 elecnix/bellwether#552 #593 #622 #639 elecnix/bellwether-topology#45");
	});

	it("leaves one watch reading exactly as before, indicator and link included", () => {
		const refs = formatCompactFooterRefs([entry({ number: 42 })]);
		expect(refs).toHaveLength(1);
		expect(visible(refs[0]!)).toBe("📡 elecnix/bellwether#42");
		expect(refs[0]).toContain("\x1b]8;;https://github.com/elecnix/bellwether/pull/42\x1b\\");
	});

	it("keeps one item per watch, so a narrow terminal wraps whole refs", () => {
		const refs = formatCompactFooterRefs([entry({ number: 1 }), entry({ number: 2 })]);
		expect(refs).toHaveLength(2);
	});
});
