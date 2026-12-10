/**
 * A watch owns every process it starts (#151).
 *
 * `gh monitor` is `gh` running the gh-monitor extension binary as its own
 * child. Signalling `gh` alone leaves that binary running under pid 1, still
 * polling GitHub. These tests stand a mock in for `gh` that starts a
 * grandchild the same way, and check that no process of the watch survives
 * an abort, a SIGTERM the grandchild ignores, or the exit of the process
 * that started the watch.
 */
import { describe, it, expect, afterEach } from "vitest";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { spawnMonitor } from "../src/gh-monitor-bridge";
import type { MonitorConfig } from "../src/keys";

const savedBin = process.env.GH_MONITOR_BIN;
const started: number[] = [];

const config: MonitorConfig = {
	owner: "octo",
	repo: "demo",
	number: 42,
	host: "github.com",
	resourceType: "pr",
	mode: "all",
	intervalSec: 60,
};

interface Mock {
	bin: string;
	ghPidFile: string;
	childPidFile: string;
	/** Written once the grandchild has installed its SIGTERM handler. */
	readyFile: string;
}

/**
 * A stand-in for `gh`: it starts the extension binary as a child that shares
 * its stdout, records both pids, and then idles. Node, like Go, exits on
 * SIGTERM without passing the signal on, so the child outlives it.
 */
function mockGh(opts: { childIgnoresSigterm?: boolean } = {}): Mock {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ghmock-pgrp-"));
	const ghPidFile = path.join(dir, "gh.pid");
	const childPidFile = path.join(dir, "child.pid");
	const readyFile = path.join(dir, "child.ready");
	const childScript = `${opts.childIgnoresSigterm ? "process.on('SIGTERM', () => {});" : ""}require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "1"); setInterval(() => {}, 1000);`;
	const bin = path.join(dir, "mock-gh");
	fs.writeFileSync(
		bin,
		`#!/usr/bin/env node
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const child = spawn(process.execPath, ["-e", ${JSON.stringify(childScript)}], { stdio: "inherit" });
fs.writeFileSync(${JSON.stringify(ghPidFile)}, String(process.pid));
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
setInterval(() => {}, 1000);
`,
		{ mode: 0o755 },
	);
	return { bin, ghPidFile, childPidFile, readyFile };
}

function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (cond()) return true;
		await new Promise((r) => setTimeout(r, 25));
	}
	return cond();
}

/**
 * Wait for the mock to record both pids and for the grandchild to finish its
 * startup, so a signal sent next meets installed handlers. Remembers the pids
 * for cleanup.
 */
async function pidsOf(mock: Mock): Promise<{ gh: number; child: number }> {
	const ready = await waitFor(
		() => fs.existsSync(mock.ghPidFile) && fs.existsSync(mock.childPidFile) && fs.existsSync(mock.readyFile),
		5000,
	);
	expect(ready).toBe(true);
	const gh = Number(fs.readFileSync(mock.ghPidFile, "utf-8"));
	const child = Number(fs.readFileSync(mock.childPidFile, "utf-8"));
	started.push(gh, child);
	return { gh, child };
}

afterEach(() => {
	if (savedBin === undefined) delete process.env.GH_MONITOR_BIN;
	else process.env.GH_MONITOR_BIN = savedBin;
	// Clean up only the processes these tests started, if a test left one.
	for (const pid of started.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {
			/* already gone */
		}
	}
});

// The bridge signals process groups, which Windows does not have, and the mock
// is a `#!/usr/bin/env node` script that Windows cannot execute. These tests
// exercise the POSIX path the fix covers.
const describePosix = process.platform === "win32" ? describe.skip : describe;

describePosix("a watch's processes (#151)", () => {
	it("abort() stops the extension child that gh started, not only gh", async () => {
		const mock = mockGh();
		process.env.GH_MONITOR_BIN = mock.bin;
		let exited = false;
		const handle = spawnMonitor(config, { onNotification: () => {}, onExit: () => { exited = true; } });
		const pids = await pidsOf(mock);

		handle.abort();

		expect(await waitFor(() => !alive(pids.child), 3000)).toBe(true);
		expect(alive(pids.gh)).toBe(false);
		expect(await waitFor(() => exited, 3000)).toBe(true);
	});

	it("abort() kills the whole group once the grace period ends, when a process ignores SIGTERM", async () => {
		const mock = mockGh({ childIgnoresSigterm: true });
		process.env.GH_MONITOR_BIN = mock.bin;
		let exited = false;
		const handle = spawnMonitor(config, { onNotification: () => {}, onExit: () => { exited = true; } }, { killGraceMs: 200 });
		const pids = await pidsOf(mock);

		handle.abort();

		expect(await waitFor(() => !alive(pids.child), 3000)).toBe(true);
		expect(await waitFor(() => exited, 3000)).toBe(true);
	});

	/**
	 * Start a watch in a separate process, as pi does, and exit that process
	 * without aborting the watch, as any exit that skips `session_shutdown`
	 * does.
	 */
	async function exitWithLiveWatch(mock: Mock): Promise<void> {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ghmock-exit-"));
		const runner = path.join(dir, "runner.ts");
		const bridge = path.resolve(__dirname, "../src/gh-monitor-bridge.ts");
		fs.writeFileSync(
			runner,
			`import * as fs from "node:fs";
import { spawnMonitor } from ${JSON.stringify(bridge)};
spawnMonitor(${JSON.stringify(config)}, { onNotification: () => {}, onExit: () => {} });
setInterval(() => {
	if (fs.existsSync(${JSON.stringify(mock.readyFile)})) process.exit(0);
}, 25);
`,
		);
		const tsx = path.resolve(__dirname, "../node_modules/.bin/tsx");
		const code = await new Promise<number | null>((resolve) => {
			const p = spawn(tsx, [runner], { stdio: "ignore", env: { ...process.env, GH_MONITOR_BIN: mock.bin } });
			p.on("close", (c) => resolve(c));
		});
		expect(code).toBe(0);
	}

	it("the exit of the process that started a watch stops every process of it", async () => {
		const mock = mockGh();
		await exitWithLiveWatch(mock);
		const pids = await pidsOf(mock);

		expect(await waitFor(() => !alive(pids.child) && !alive(pids.gh), 3000)).toBe(true);
	});

	it("the exit of the process that started a watch kills a process that ignores SIGTERM", async () => {
		const mock = mockGh({ childIgnoresSigterm: true });
		await exitWithLiveWatch(mock);
		const pids = await pidsOf(mock);

		expect(await waitFor(() => !alive(pids.child), 3000)).toBe(true);
		expect(alive(pids.gh)).toBe(false);
	});
});
