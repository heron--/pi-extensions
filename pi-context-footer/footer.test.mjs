import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { visibleWidth } from "@earendil-works/pi-tui";
import { testTheme } from "../lib/test-theme.mjs";
import { plain, scratch, startFooter } from "./harness.mjs";

let loads = 0;
/** A fresh copy of the extension per test, so no module state carries over. */
const start = (options) => startFooter(new URL(`./index.ts?footer=${loads++}`, import.meta.url).href, options);

const topRule = (lines) => plain(lines[1]);
const bottomRule = (lines) => plain(lines.at(-2));

async function waitFor(predicate, ms = 2_000) {
	for (const end = Date.now() + ms; Date.now() < end; await delay(20)) if (predicate()) return true;
	return predicate();
}

test("built-in items are selected, omitted and reordered by configuration alone", async () => {
	const host = await start({
		config: { layout: { topLeft: ["tokens", "model"], topRight: [], bottomLeft: [], bottomRight: ["directory"] } },
	});
	try {
		const lines = host.renderEditor(100);
		assert.match(topRule(lines), /^╭── ⇡1\.7k ⇣300 ── 󰚌 Synthetic Model ─+╮$/);
		assert.match(bottomRule(lines), /^╰─+ \S demo-repo ──╯$/);
		assert.doesNotMatch(lines.map(plain).join("\n"), /thinking|feature\/demo/);
	} finally {
		await host.shutdown();
	}
});

test("an empty region keeps its border", async () => {
	const host = await start({ config: { layout: { bottomLeft: [], bottomRight: [] } } });
	try {
		const lines = host.renderEditor(60);
		assert.equal(bottomRule(lines), `╰${"─".repeat(58)}╯`);
	} finally {
		await host.shutdown();
	}
});

test("plain mode uses the same selection and order", async () => {
	const host = await start({ config: { layout: { topLeft: ["context", "model"], topRight: [], bottomLeft: [], bottomRight: ["tokens"] } } });
	try {
		const rows = host.renderFooter(23).map(plain);
		// The context item fills the row, so the model after it is hidden.
		assert.match(rows[0], /^\S ░░░░░░░░ 5%\/200k$/);
		assert.equal(rows[1], "⇡1.7k ⇣300");
		for (const row of host.renderFooter(23)) assert.ok(visibleWidth(row) <= 23);
	} finally {
		await host.shutdown();
	}
});

test("an invalid layout at startup warns once and uses the default", async () => {
	const host = await start({ config: { layout: { topLeft: ["cost"] } } });
	try {
		assert.equal(host.state.notifications.length, 1);
		assert.match(host.state.notifications[0].message, /unknown built-in item "cost".*default layout/);
		assert.match(topRule(host.renderEditor(120)), /Synthetic Model ── thinking:high/);
	} finally {
		await host.shutdown();
	}
});

test("configuration reload applies a valid layout and keeps the last valid one otherwise", async () => {
	const host = await start({ config: { layout: { topLeft: ["model"] } } });
	try {
		assert.doesNotMatch(topRule(host.renderEditor(120)), /thinking/);

		writeFileSync(host.dirs.configFile, JSON.stringify({ layout: { topLeft: ["thinking", "model"] } }));
		await host.command("reload");
		assert.match(topRule(host.renderEditor(120)), /^╭── thinking:high ── 󰚌 Synthetic Model/);

		writeFileSync(host.dirs.configFile, JSON.stringify({ layout: { topLeft: ["model", "model"] } }));
		await host.command("reload");
		assert.match(host.state.notifications.at(-2).message, /already selected.*Kept the previous layout/);
		assert.match(topRule(host.renderEditor(120)), /^╭── thinking:high ── 󰚌 Synthetic Model/);

		writeFileSync(host.dirs.configFile, "{ half-edited");
		await host.command("reload");
		assert.match(host.state.notifications.at(-2).message, /not valid JSON.*Kept the previous layout/);
		assert.match(topRule(host.renderEditor(120)), /^╭── thinking:high ── 󰚌 Synthetic Model/);
	} finally {
		await host.shutdown();
	}
});

test("the directory item names the repository, and below its root only the current directory", async () => {
	const FOLDER = "";
	const STAR = "\u{f0ae3}";
	const dirs = scratch({ config: { layout: { topLeft: ["directory"], topRight: [], bottomLeft: [], bottomRight: [] }, colors: { repo: "mdLink", directory: "#ff0000" } } });
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
	git(dirs.cwd, "init", "-q");
	git(dirs.cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
	const nested = join(dirs.cwd, "packages", "core");
	mkdirSync(nested, { recursive: true });
	const worktree = join(dirs.root, "feature--1234");
	git(dirs.cwd, "worktree", "add", "-q", worktree);
	const outside = join(dirs.root, "outside");
	mkdirSync(outside);

	const cases = [
		{ cwd: outside, repo: null, folder: "outside" },
		{ cwd: dirs.cwd, repo: "demo-repo", folder: null },
		{ cwd: nested, repo: "demo-repo", folder: "core" },
		{ cwd: worktree, repo: "demo-repo", folder: null },
	];
	for (const { cwd, repo, folder } of cases) {
		const theme = testTheme();
		const host = await start({ dirs: { ...dirs, cwd }, theme });
		try {
			if (repo) assert.ok(await waitFor(() => host.state.renderRequests > 0), `repaints once git answers in ${cwd}`);
			else await delay(200);
			const top = host.renderEditor(100)[1];
			const parts = [repo && theme.fg("mdLink", `${STAR} ${repo}`), folder && `\x1b[38;5;196m${FOLDER} ${folder}\x1b[39m`];
			const label = parts.filter(Boolean).join(" ");
			assert.ok(top.includes(label), `${cwd}: ${JSON.stringify(plain(top))}`);
			assert.match(plain(top), /^╭── \S+ [^─]+ ─+╮$/u);
		} finally {
			await host.shutdown();
		}
	}
});

test("an unselected pull-request item never runs gh", async () => {
	const layout = { bottomRight: ["branch", "tokens"] };
	const host = await start({ config: { layout }, pullRequest: { number: 4, url: "https://example.com/pull/4" } });
	try {
		host.renderEditor(120);
		host.changeBranch("other");
		await delay(200);
		assert.deepEqual(host.ghCalls, []);
	} finally {
		await host.shutdown();
	}
});

test("a disabled footer never runs gh, and enabling it starts the lookup", async () => {
	const dirs = scratch({ pullRequest: { number: 4, url: "https://example.com/pull/4" } });
	// Disable before anything else: the first lookup has already started, so
	// wait for it, clear the log and then check that nothing more runs.
	const host = await start({ dirs });
	await waitFor(() => host.ghCalls.length === 1);
	host.ghCalls.length = 0;
	try {
		await host.command("off");
		assert.equal(host.hasFooter(), false);
		host.changeBranch("other");
		await delay(200);
		assert.deepEqual(host.ghCalls, []);

		await host.command("on");
		assert.ok(await waitFor(() => host.ghCalls.length === 1));
		assert.match(host.ghCalls[0], /pr view other --json number,url$/);
	} finally {
		await host.shutdown();
	}
});

test("a selected pull-request item is looked up even while clipped, and shown when there is room", async () => {
	const host = await start({ pullRequest: { number: 4, url: "https://example.com/pull/4" } });
	try {
		host.renderEditor(26);
		assert.ok(await waitFor(() => host.state.renderRequests > 0));
		assert.deepEqual(host.ghCalls, [`${host.dirs.cwd} pr view feature/demo --json number,url`]);
		assert.doesNotMatch(bottomRule(host.renderEditor(26)), /#4/);
		const wide = host.renderEditor(120);
		assert.match(bottomRule(wide), /feature\/demo ── #4 ──/);
		assert.ok(wide.at(-2).includes("\x1b]8;;https://example.com/pull/4\x07"));

		// Another branch never shows the first branch's pull request.
		host.changeBranch("other");
		assert.doesNotMatch(bottomRule(host.renderEditor(120)), /#4/);
	} finally {
		await host.shutdown();
	}
});

test("configuration writes keep unrelated keys and follow a symlinked file", async () => {
	const dirs = scratch();
	const shared = join(dirs.root, "dotfiles", "config.json");
	mkdirSync(join(dirs.root, "dotfiles"));
	writeFileSync(shared, JSON.stringify({ layout: { topLeft: ["model"] }, unrelated: { keep: true } }));
	symlinkSync(shared, dirs.configFile);
	const host = await start({ dirs });
	try {
		await host.command("host on");
		const written = JSON.parse(readFileSync(shared, "utf8"));
		assert.deepEqual(written, { layout: { topLeft: ["model"] }, unrelated: { keep: true }, hostname: { show: true } });

		writeFileSync(shared, "{ half-edited");
		await host.command("animate off");
		assert.equal(readFileSync(shared, "utf8"), "{ half-edited");
	} finally {
		await host.shutdown();
	}
});

test("the shimmer ticker runs only while the thinking item is on screen", async () => {
	const host = await start({ thinkingLevel: "max" });
	try {
		host.renderEditor(120);
		const before = host.state.renderRequests;
		await delay(250);
		assert.ok(host.state.renderRequests - before >= 2, "ticking while visible");

		// Clipped out of the upper rule: no ticker.
		host.state.sessionName = "a session name wide enough to push everything else out";
		host.renderEditor(60);
		let settled = host.state.renderRequests;
		await delay(250);
		assert.equal(host.state.renderRequests, settled, "still while clipped");

		// Unselected: no ticker either.
		host.state.sessionName = null;
		writeFileSync(host.dirs.configFile, JSON.stringify({ layout: { topLeft: ["model"] } }));
		await host.command("reload");
		host.renderEditor(120);
		settled = host.state.renderRequests;
		await delay(250);
		assert.equal(host.state.renderRequests, settled, "still while unselected");

		// Plain mode and animation off never tick.
		writeFileSync(host.dirs.configFile, "{}");
		await host.command("reload");
		host.renderEditor(20);
		settled = host.state.renderRequests;
		await delay(250);
		assert.equal(host.state.renderRequests, settled, "still in plain mode");
		await host.command("animate off");
		host.renderEditor(120);
		settled = host.state.renderRequests;
		await delay(250);
		assert.equal(host.state.renderRequests, settled, "still with animation off");
	} finally {
		await host.shutdown();
	}
});

test("shutdown stops the ticker", async () => {
	const host = await start({ thinkingLevel: "max" });
	host.renderEditor(120);
	await host.shutdown();
	const settled = host.state.renderRequests;
	await delay(250);
	assert.equal(host.state.renderRequests, settled);
});

test("a second session_start does not wrap the editor twice", async () => {
	const host = await start({});
	try {
		const once = host.renderEditor(80);
		await host.emit("session_start", { reason: "startup" });
		assert.deepEqual(host.renderEditor(80), once);
	} finally {
		await host.shutdown();
	}
});

test("the footer disabled leaves pi's editor rows alone", async () => {
	const host = await start({});
	try {
		await host.command("off");
		assert.deepEqual(host.renderEditor(40).map(plain), ["─".repeat(40), "hello".padEnd(40), "─".repeat(40)]);
	} finally {
		await host.shutdown();
	}
});

test("token totals follow new entries and the current session", async () => {
	const host = await start({});
	try {
		assert.match(bottomRule(host.renderEditor(120)), /⇡1\.7k ⇣300/);
		host.state.entries = [...host.state.entries, {
			type: "compaction", id: "c1", parentId: "a1", timestamp: "", summary: "", firstKeptEntryId: "a1", tokensBefore: 0,
			usage: { input: 2000, output: 700, cacheRead: 0, cacheWrite: 0, totalTokens: 2700, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		}];
		host.state.leafId = "c1";
		assert.match(bottomRule(host.renderEditor(120)), /⇡3\.7k ⇣1\.0k/);
	} finally {
		await host.shutdown();
	}
});

test("an invalid color warns and keeps its default", async () => {
	const host = await start({
		config: { colors: { branch: "chartreuse" }, layout: { bottomRight: ["branch"] } },
	});
	try {
		assert.match(host.state.notifications.map((n) => n.message).join("\n"), /"colors.branch" must be a theme color name/);
		const success = host.ctx.ui.theme.getFgAnsi("success");
		assert.match(host.renderEditor(80).at(-2), new RegExp(`${success.replace("[", "\\[")}\\S+ feature/demo`));
	} finally {
		await host.shutdown();
	}
});

test("token totals count every usage pi records, and tolerate older sessions", async () => {
	const { tokenTotals } = await import("./items.ts");
	const entries = [
		{ type: "message", id: "a1", parentId: null, timestamp: "", message: { role: "assistant", usage: { input: 100, output: 10, cacheRead: 50, cacheWrite: 5 } } },
		// Pi 1.0's standalone usage entries, such as cache warming.
		{ type: "usage", id: "w1", parentId: "a1", timestamp: "", kind: "cache_warm", provider: "p", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 400 } },
		// Older or partial records: missing usage or fields count as zero.
		{ type: "message", id: "a2", parentId: "w1", timestamp: "", message: { role: "assistant" } },
		{ type: "message", id: "a3", parentId: "a2", timestamp: "", message: { role: "assistant", usage: { input: 7, output: 3 } } },
		{ type: "compaction", id: "k1", parentId: "a3", timestamp: "" },
	];
	assert.deepEqual(tokenTotals(entries), { input: 155 + 400 + 7, output: 13 });
});

/** Nerd Font glyphs live in the Private Use Areas; plain icons never do. */
const PRIVATE_USE = /[\u{E000}-\u{F8FF}\u{F0000}-\u{FFFFD}\u{100000}-\u{10FFFD}]/u;

test("plain icons, chosen by config or by NERD_FONT, keep every Nerd Font glyph out of the footer", async () => {
	const everything = { topLeft: ["model", "thinking", "directory", "session-name"], topRight: ["context"], bottomLeft: ["hostname"], bottomRight: ["branch", "tokens", { remainingStatuses: true }] };
	const dirs = scratch({ config: { layout: everything, hostname: { show: true } } });
	const git = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "ignore" });
	git(dirs.cwd, "init", "-q");
	git(dirs.cwd, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "--allow-empty", "-m", "init");
	const nested = join(dirs.cwd, "core");
	mkdirSync(nested);
	const iconConfig = join(dirs.agentDir, "pi-icons", "config.json");
	mkdirSync(join(dirs.agentDir, "pi-icons"));

	const render = async () => {
		const host = await start({ dirs: { ...dirs, cwd: nested }, sessionName: "notes" });
		try {
			assert.ok(await waitFor(() => host.state.renderRequests > 0), "repaints once git answers");
			return [40, 60, 100, 160].map((width) => host.renderEditor(width).map(plain));
		} finally {
			await host.shutdown();
		}
	};

	writeFileSync(iconConfig, JSON.stringify({ icons: "nerd-font" }));
	assert.match((await render()).at(-1).join("\n"), PRIVATE_USE, "Nerd Font glyphs by default");

	writeFileSync(iconConfig, JSON.stringify({ icons: "plain" }));
	const byConfig = await render();
	for (const lines of byConfig) assert.doesNotMatch(lines.join("\n"), PRIVATE_USE);
	const wide = byConfig.at(-1).join("\n");
	for (const label of ["▸ Synthetic Model", "* demo-repo / core", "# notes", "⎇ feature/demo", "▤ "]) assert.ok(wide.includes(label), label);
	assert.match(wide, /@ \S/);
	for (const [index, width] of [40, 60, 100, 160].entries()) {
		for (const line of byConfig[index]) assert.ok(visibleWidth(line) <= width, `${width}: ${line}`);
	}

	writeFileSync(iconConfig, JSON.stringify({ icons: "auto" }));
	process.env.NERD_FONT = "0";
	try {
		for (const lines of await render()) assert.doesNotMatch(lines.join("\n"), PRIVATE_USE);
	} finally {
		delete process.env.NERD_FONT;
	}
});

test("an invalid icon setting warns and falls back to the environment", async () => {
	const dirs = scratch();
	mkdirSync(join(dirs.agentDir, "pi-icons"));
	writeFileSync(join(dirs.agentDir, "pi-icons", "config.json"), JSON.stringify({ icons: "emoji" }));
	const host = await start({ dirs });
	try {
		assert.deepEqual(host.state.notifications.map((n) => n.type), ["warning"]);
		assert.match(host.state.notifications[0].message, /"icons" must be one of "auto", "nerd-font", "plain"/);
		assert.match(plain(host.renderEditor(100)[1]), /\u{f068c} Synthetic Model/u);
	} finally {
		await host.shutdown();
	}
});
