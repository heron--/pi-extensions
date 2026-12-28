import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { refreshIcons } from "../lib/icons.ts";
import { testTheme } from "../lib/test-theme.mjs";
import {
	DEFAULT_AUTO_WATCH,
	DEFAULT_EVENTS,
	DEFAULT_TIMEOUT,
	DEFAULT_WAKE_ON_PASSING_CHECKS,
	defaultConfig,
	findMainRepoRoot,
	loadPrWatchConfig,
	matchesAutoWatchScope,
	parsePrWatchConfig,
	resolveGhUser,
} from "./config.ts";
import {
	EVENT_CHECK_SUITE_STATUS_CHANGED,
	EVENT_COMMENT_CREATED,
	EVENT_REVIEW_SUBMITTED,
	EVENT_STATE_CHANGED,
	detectPrCommand,
	extractPrFromCommandResult,
	formatEventBatchMessage,
	makePullRequestRef,
	parseCloudEventLine,
	parsePullRequestUrl,
	shouldWakeForEvent,
} from "./events.ts";
import {
	CUSTOM_MESSAGE_TYPE,
	STATE_ENTRY_TYPE,
	STATUS_ID,
	createPrWatchExtension,
	extractWatchesFromBranch,
	formatPrLink,
	prWatchStatusText,
	renderPrEventCard,
} from "./index.ts";
import { GH_EVENT_TIMEOUT_EXIT_CODE, buildListenArgs } from "./watcher.ts";

const PR_ICON = String.fromCodePoint(0xf407);

class FakeChild extends EventEmitter {
	stdout = new PassThrough();
	stderr = new PassThrough();
	killed = [];

	kill(signal = "SIGTERM") {
		this.killed.push(signal);
		return true;
	}

	emitEvent(obj) {
		this.stdout.write(`${JSON.stringify(obj)}\n`);
	}

	close(code = 0, signal = null) {
		this.stdout.end();
		this.stderr.end();
		this.emit("close", code, signal);
	}
}

function flushMicrotasks() {
	return new Promise((resolve) => setTimeout(resolve, 15));
}

function createHarness({ config = {}, cwd = "/work/personal/demo", deps = {}, branch = [] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-watch-test-"));
	const cfgPath = join(dir, "config.json");
	writeFileSync(cfgPath, JSON.stringify({ debounceMs: 0, ...config }));

	const children = [];
	const spawned = [];
	const tokenRequests = [];
	const stateRequests = [];

	const mergedDeps = {
		spawnListener: (args, env) => {
			const child = new FakeChild();
			children.push(child);
			spawned.push({ args, env, child });
			return child;
		},
		resolveToken: async (user) => {
			tokenRequests.push(user);
			return `tok-${user}`;
		},
		fetchPrState: async (apiUrl, env) => {
			stateRequests.push({ apiUrl, token: env.GH_TOKEN });
			return { state: "open", merged: false, draft: false };
		},
		lookupPrUrl: async () => null,
		...deps,
	};

	const handlers = new Map();
	const commands = new Map();
	const renderers = new Map();
	const sentMessages = [];
	const statuses = new Map();
	const notifications = [];
	const branchEntries = [...branch];

	const pi = {
		on: (event, handler) => handlers.set(event, handler),
		registerCommand: (name, command) => commands.set(name, command),
		registerMessageRenderer: (customType, renderer) => renderers.set(customType, renderer),
		sendMessage: (message, options) => sentMessages.push({ message, options }),
		appendEntry: (customType, data) => branchEntries.push({ type: "custom", customType, data }),
	};

	const ctx = {
		cwd,
		hasUI: true,
		ui: {
			theme: { fg: (color, text) => `<${color}>${text}` },
			setStatus: (key, text) => statuses.set(key, text),
			notify: (message, type) => notifications.push({ message, type }),
		},
		sessionManager: {
			getBranch: () => branchEntries,
		},
	};

	createPrWatchExtension({ configPath: cfgPath, deps: mergedDeps })(pi);

	return {
		dir,
		cfgPath,
		ctx,
		children,
		spawned,
		tokenRequests,
		stateRequests,
		sentMessages,
		statuses,
		notifications,
		branchEntries,
		commands,
		renderers,
		emit: (event, payload = {}) => handlers.get(event)?.(payload, ctx),
		command: (name, args = "") => commands.get(name).handler(args, ctx),
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

test("package.json setting defaults match code defaults", () => {
	const manifest = JSON.parse(readFileSync(new URL("./package.json", import.meta.url), "utf8"));
	const byKey = new Map(manifest.settings.map((entry) => [entry.key, entry.default]));
	assert.equal(byKey.get("autoWatch"), DEFAULT_AUTO_WATCH);
	assert.equal(byKey.get("timeout"), DEFAULT_TIMEOUT);
	assert.equal(byKey.get("wakeOnPassingChecks"), DEFAULT_WAKE_ON_PASSING_CHECKS);
});

test("config parsing validates fields, expands home paths, and resolves gh users", () => {
	const { config, problems } = parsePrWatchConfig(
		{
			autoWatch: true,
			owners: ["Alice", "alice", "Bob"],
			paths: ["~/Projects/personal", "/tmp/extra"],
			ghUser: "alice-default",
			ghUsers: { Bob: "bob-work" },
			timeout: "2h30m",
			wakeOnPassingChecks: true,
			debounceMs: 500,
		},
		"/Users/tester",
	);
	assert.deepEqual(problems, []);
	assert.deepEqual(config.owners, ["alice", "bob"]);
	assert.deepEqual(config.paths, ["/Users/tester/Projects/personal", "/tmp/extra"]);
	assert.equal(resolveGhUser(config, "ALICE"), "alice-default");
	assert.equal(resolveGhUser(config, "bob"), "bob-work");
	assert.equal(config.timeout, "2h30m");
	assert.equal(config.wakeOnPassingChecks, true);
	assert.equal(config.debounceMs, 500);

	const invalid = parsePrWatchConfig({
		autoWatch: "yes",
		owners: [""],
		timeout: "forever",
		debounceMs: -1,
	});
	assert.equal(invalid.problems.length, 4);
	assert.equal(invalid.config.autoWatch, DEFAULT_AUTO_WATCH);
	assert.equal(invalid.config.timeout, DEFAULT_TIMEOUT);
});

test("loadPrWatchConfig handles missing files cleanly and reports malformed JSON", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-watch-cfg-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));

	const missing = loadPrWatchConfig(join(dir, "missing.json"));
	assert.equal(missing.problem, null);
	assert.deepEqual(missing.config, defaultConfig());

	const brokenPath = join(dir, "broken.json");
	writeFileSync(brokenPath, "{bad");
	const broken = loadPrWatchConfig(brokenPath);
	assert.match(broken.problem, /Could not parse/);
	assert.deepEqual(broken.config, defaultConfig());
});

test("scope matching checks owners, path boundaries, and linked git worktrees", (t) => {
	const root = mkdtempSync(join(tmpdir(), "pi-pr-watch-scope-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));

	const personalDir = join(root, "personal");
	const personalTwin = join(root, "personal-other");
	const mainRepo = join(personalDir, "repo-a");
	const mainGit = join(mainRepo, ".git");
	const wtGitDir = join(mainGit, "worktrees", "feat");
	const worktree = join(root, "tmp-worktree");

	mkdirSync(wtGitDir, { recursive: true });
	mkdirSync(personalTwin, { recursive: true });
	mkdirSync(worktree, { recursive: true });
	writeFileSync(join(wtGitDir, "commondir"), "../..\n");
	writeFileSync(join(worktree, ".git"), `gitdir: ${wtGitDir}\n`);

	assert.equal(findMainRepoRoot(worktree), mainRepo);

	const scope = { owners: ["alice"], paths: [personalDir] };
	assert.equal(matchesAutoWatchScope({ owner: "Alice" }, mainRepo, scope), true);
	assert.equal(matchesAutoWatchScope({ owner: "alice" }, worktree, scope), true);
	assert.equal(matchesAutoWatchScope({ owner: "alice" }, personalTwin, scope), false);
	assert.equal(matchesAutoWatchScope({ owner: "other-org" }, mainRepo, scope), false);
});

test("detectPrCommand recognizes real invocations and ignores quoted mentions", () => {
	assert.equal(detectPrCommand("gh pr create --title 'Fix bug' --body 'Details'"), "create");
	assert.equal(detectPrCommand("cd repo && GH_TOKEN=$(gh auth token --user alice) gh pr create --fill"), "create");
	assert.equal(detectPrCommand('PR_URL="$(gh pr create --draft)" && echo "$PR_URL"'), "create");
	assert.equal(detectPrCommand("gh pr ready 42"), "ready");
	assert.equal(detectPrCommand('git commit -m "Auto-subscribe on gh pr create"'), null);
	assert.equal(detectPrCommand("gh pr comment 42 --body 'ran gh pr create earlier'"), null);
	assert.equal(detectPrCommand("gh pr view 42"), null);
	assert.equal(detectPrCommand("# gh pr create --fill\necho done"), null);
});

test("PR URL parsing and extraction pick the newly created PR and reject non-github.com hosts", () => {
	assert.deepEqual(
		parsePullRequestUrl("https://github.com/alice/demo/pull/42/files?w=1#diff"),
		makePullRequestRef("alice", "demo", 42),
	);
	assert.equal(parsePullRequestUrl("https://ghe.example.com/alice/demo/pull/42"), null);

	const outputWithHookLink = [
		"Hook note: supersedes https://github.com/alice/demo/pull/10",
		"Creating pull request for feat into main in alice/demo",
		"",
		"https://github.com/alice/demo/pull/42",
	].join("\n");
	assert.deepEqual(extractPrFromCommandResult("create", outputWithHookLink), makePullRequestRef("alice", "demo", 42));

	const readyOutput = '✓ Pull request alice/demo#77 is marked as "ready for review"\n';
	assert.deepEqual(extractPrFromCommandResult("ready", readyOutput), makePullRequestRef("alice", "demo", 77));
});

test("CloudEvent parsing and check-suite wake filtering work as documented", () => {
	const review = parseCloudEventLine(
		JSON.stringify({
			id: "evt-1",
			type: EVENT_REVIEW_SUBMITTED,
			time: "2026-12-26T10:00:00Z",
			data: { api_url: "https://api.github.com/repos/alice/demo/pulls/42/reviews/1" },
		}),
	);
	assert.equal(review?.id, "evt-1");
	assert.equal(review?.apiUrl, "https://api.github.com/repos/alice/demo/pulls/42/reviews/1");
	assert.equal(shouldWakeForEvent(review, { wakeOnPassingChecks: false }), true);

	const passingCheck = parseCloudEventLine(
		JSON.stringify({
			id: "evt-2",
			type: EVENT_CHECK_SUITE_STATUS_CHANGED,
			data: { conclusion: "success", api_url: "https://api.github.com/repos/alice/demo/check-suites/9" },
		}),
	);
	assert.equal(shouldWakeForEvent(passingCheck, { wakeOnPassingChecks: false }), false);
	assert.equal(shouldWakeForEvent(passingCheck, { wakeOnPassingChecks: true }), true);

	const failingCheck = parseCloudEventLine(
		JSON.stringify({
			id: "evt-3",
			type: EVENT_CHECK_SUITE_STATUS_CHANGED,
			data: { conclusion: "failure", api_url: "https://api.github.com/repos/alice/demo/check-suites/10" },
		}),
	);
	assert.equal(shouldWakeForEvent(failingCheck, { wakeOnPassingChecks: false }), true);
	assert.equal(parseCloudEventLine("not json"), null);

	const msg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [review, failingCheck]);
	assert.match(msg, /alice\/demo#42/);
	assert.match(msg, /review\.submitted/);
	assert.match(msg, /check_suite\.status\.changed \(failure\)/);
	assert.match(msg, /gh api/);
});

test("auto-subscribes on gh pr create in scope, passes per-owner GH_TOKEN, and ignores out-of-scope PRs", async (t) => {
	const h = createHarness({
		config: {
			owners: ["alice"],
			ghUsers: { alice: "alice-personal" },
			timeout: "3h",
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start");
	assert.equal(h.statuses.get(STATUS_ID), undefined);

	// Out-of-scope org PR does not spawn a listener, and falls back to a linked #N status.
	const outOfScope = await h.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command: "gh pr create --fill" },
		content: [{ type: "text", text: "https://github.com/work-org/app/pull/99\n" }],
	});
	assert.equal(outOfScope, undefined);
	assert.equal(h.spawned.length, 0);
	const workPr = makePullRequestRef("work-org", "app", 99);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(workPr, "#99")}`);

	// In-scope PR triggers auto-subscribe and appends a note to the tool result.
	const inScope = await h.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command: "gh pr create --title 'Test' --body 'Body'" },
		content: [{ type: "text", text: "https://github.com/alice/demo/pull/42\n" }],
	});
	assert.ok(inScope);
	assert.equal(inScope.content.length, 2);
	assert.match(inScope.content[1].text, /\[pi-pr-watch\] Subscribed to GitHub Event Stream/);
	const alicePr = makePullRequestRef("alice", "demo", 42);
	assert.equal(
		h.statuses.get(STATUS_ID),
		`<mdLink>${formatPrLink(alicePr, `${PR_ICON} watching #42`)} ${formatPrLink(workPr, "#99")}`,
	);

	await flushMicrotasks();
	assert.deepEqual(h.tokenRequests, ["alice-personal"]);
	assert.equal(h.spawned.length, 1);
	assert.deepEqual(
		h.spawned[0].args,
		buildListenArgs(makePullRequestRef("alice", "demo", 42), DEFAULT_EVENTS, "3h"),
	);
	assert.equal(h.spawned[0].env.GH_TOKEN, "tok-alice-personal");

	// Duplicate event IDs are deduplicated; unique events trigger a follow-up turn.
	const reviewPayload = {
		id: "dup-1",
		type: EVENT_REVIEW_SUBMITTED,
		time: "2026-12-26T12:00:00Z",
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/42/reviews/7" },
	};
	h.spawned[0].child.emitEvent(reviewPayload);
	h.spawned[0].child.emitEvent(reviewPayload);
	await flushMicrotasks();

	assert.equal(h.sentMessages.length, 1);
	assert.equal(h.sentMessages[0].message.customType, CUSTOM_MESSAGE_TYPE);
	assert.deepEqual(h.sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.match(h.sentMessages[0].message.content, /review\.submitted/);

	await h.emit("session_shutdown");
	assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);
	assert.equal(h.statuses.get(STATUS_ID), undefined);
});

test("state.changed keeps watching when open, stops automatically when merged", async (t) => {
	let prState = { state: "open", merged: false, draft: false };
	const h = createHarness({
		config: { owners: ["alice"] },
		deps: {
			fetchPrState: async () => prState,
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start");
	await h.command("watch-pr", "https://github.com/alice/demo/pull/12");
	await flushMicrotasks();
	assert.equal(h.spawned.length, 1);

	// Transition from draft -> ready keeps the subscription alive.
	h.spawned[0].child.emitEvent({
		id: "state-1",
		type: EVENT_STATE_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/12" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 1);
	assert.match(h.sentMessages[0].message.content, /Current PR state: open \(ready\)/);
	assert.equal(h.spawned[0].child.killed.length, 0);
	const pr12 = makePullRequestRef("alice", "demo", 12);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr12, `${PR_ICON} watching #12`)}`);

	// Merging stops the watch and terminates the child process.
	prState = { state: "closed", merged: true, draft: false };
	h.spawned[0].child.emitEvent({
		id: "state-2",
		type: EVENT_STATE_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/12" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 2);
	assert.match(h.sentMessages[1].message.content, /Pull request merged — stopped watching automatically/);
	assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);
	assert.equal(h.statuses.get(STATUS_ID), undefined);
});

test("timeout exit code 8 and missing event subcommand report clear notifications", async (t) => {
	const h = createHarness({ config: { timeout: "30m" } });
	t.after(h.cleanup);

	await h.emit("session_start");
	await h.command("watch-pr", "https://github.com/alice/demo/pull/5");
	await flushMicrotasks();
	h.spawned[0].child.close(GH_EVENT_TIMEOUT_EXIT_CODE);
	await flushMicrotasks();
	assert.match(h.notifications.at(-1).message, /timed out|timeout \(30m\)/i);
	assert.equal(h.statuses.get(STATUS_ID), undefined);

	await h.command("watch-pr", "https://github.com/alice/demo/pull/6");
	await flushMicrotasks();
	h.spawned[1].child.stderr.write('unknown command "event" for "gh"\n');
	h.spawned[1].child.close(1);
	await flushMicrotasks();
	// Lack of Event Streams support falls back to linked #6 in mdLink blue.
	const pr6 = makePullRequestRef("alice", "demo", 6);
	assert.equal(h.notifications.at(-1).type, "info");
	assert.match(h.notifications.at(-1).message, /unavailable.*#6 link only/i);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr6, "#6")}`);
	assert.match(h.sentMessages.at(-1).message.content, /gh >= 2\.105\.0/);

	// 403 account without Event Streams access also falls back to linked #N.
	await h.command("watch-pr", "https://github.com/alice/demo/pull/7");
	await flushMicrotasks();
	h.spawned[2].child.stderr.write("HTTP 403: Resource not accessible by integration (event subscriptions not enabled)\n");
	h.spawned[2].child.close(1);
	await flushMicrotasks();
	const pr7 = makePullRequestRef("alice", "demo", 7);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr6, "#6")} ${formatPrLink(pr7, "#7")}`);
});

test("cancelling while resolving GH_TOKEN prevents spawning a stray listener", async (t) => {
	let resolvePendingToken;
	const h = createHarness({
		config: { ghUser: "alice" },
		deps: {
			resolveToken: () => new Promise((resolve) => {
				resolvePendingToken = resolve;
			}),
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start");
	await h.command("watch-pr", "https://github.com/alice/demo/pull/8");
	await h.command("unwatch-pr", "#8");
	resolvePendingToken("tok-late");
	await flushMicrotasks();

	assert.equal(h.spawned.length, 0);
	assert.equal(h.statuses.get(STATUS_ID), undefined);
});

test("manual commands, completions, status count, and session replacement cleanup work", async (t) => {
	const h = createHarness({
		deps: {
			lookupPrUrl: async () => makePullRequestRef("alice", "demo", 21),
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "");
	await h.command("watch-pr", "https://github.com/alice/other/pull/22");
	await flushMicrotasks();
	const pr21 = makePullRequestRef("alice", "demo", 21);
	const pr22 = makePullRequestRef("alice", "other", 22);
	assert.equal(
		h.statuses.get(STATUS_ID),
		`<mdLink>${PR_ICON} watching ${formatPrLink(pr21, "#21")} ${formatPrLink(pr22, "#22")}`,
	);

	const completions = h.commands.get("unwatch-pr").getArgumentCompletions("alice/other");
	assert.deepEqual(completions.map((item) => item.value), ["alice/other#22"]);

	await h.command("watch-pr", "list");
	assert.match(h.notifications.at(-1).message, /alice\/demo#21/);
	assert.match(h.notifications.at(-1).message, /alice\/other#22/);

	await h.command("unwatch-pr", "alice/demo#21");
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr22, `${PR_ICON} watching #22`)}`);

	// Switching to a fresh session branch clears the previous session's watches.
	h.branchEntries.length = 0;
	await h.emit("session_start", { reason: "new" });
	assert.equal(h.statuses.get(STATUS_ID), undefined);
	assert.deepEqual(h.spawned[1].child.killed, ["SIGTERM"]);
});

test("watches persist across reload/resume and prune already-closed PRs", async (t) => {
	const statesByUrl = new Map([
		["https://api.github.com/repos/alice/demo/pulls/10", { state: "open", merged: false, draft: false }],
		["https://api.github.com/repos/alice/demo/pulls/11", { state: "closed", merged: true, draft: false }],
	]);
	const h = createHarness({
		config: { owners: ["alice"] },
		deps: {
			fetchPrState: async (apiUrl) => statesByUrl.get(apiUrl),
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "https://github.com/alice/demo/pull/10");
	await h.command("watch-pr", "https://github.com/alice/demo/pull/11");
	await flushMicrotasks();
	assert.equal(h.spawned.length, 2);

	// Reload tears down running listeners without wiping persisted state, then restores only open PRs.
	await h.emit("session_shutdown", { reason: "reload" });
	assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);
	assert.deepEqual(h.spawned[1].child.killed, ["SIGTERM"]);

	await h.emit("session_start", { reason: "reload" });
	await flushMicrotasks();
	assert.equal(h.spawned.length, 3);
	const pr10 = makePullRequestRef("alice", "demo", 10);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr10, `${PR_ICON} watching #10`)}`);

	// Explicit /unwatch-pr persists an empty list so a subsequent reload stays unwatched.
	await h.command("unwatch-pr", "all");
	await h.emit("session_shutdown", { reason: "reload" });
	await h.emit("session_start", { reason: "reload" });
	await flushMicrotasks();
	assert.equal(h.spawned.length, 3);
	assert.equal(h.statuses.get(STATUS_ID), undefined);
});

test("session_start recovers open in-scope PRs from prior branch bash history when no state entry exists", async (t) => {
	const history = [
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "gh pr create --fill" } }],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "https://github.com/alice/demo/pull/76\n" }],
			},
		},
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "call-2", name: "bash", arguments: { command: "gh pr create --fill" } }],
			},
		},
		{
			type: "message",
			message: {
				role: "toolResult",
				toolCallId: "call-2",
				toolName: "bash",
				isError: false,
				content: [{ type: "text", text: "https://github.com/other-org/app/pull/99\n" }],
			},
		},
	];

	const extracted = extractWatchesFromBranch(history, "/elsewhere", { autoWatch: true, owners: ["alice"], paths: [] });
	assert.equal(extracted.source, "history");
	assert.deepEqual(extracted.prs, [makePullRequestRef("alice", "demo", 76)]);

	const h = createHarness({ config: { owners: ["alice"] }, cwd: "/elsewhere", branch: history });
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "reload" });
	await flushMicrotasks();
	assert.equal(h.spawned.length, 1);
	const pr76 = makePullRequestRef("alice", "demo", 76);
	const pr99 = makePullRequestRef("other-org", "app", 99);
	assert.equal(
		h.statuses.get(STATUS_ID),
		`<mdLink>${formatPrLink(pr76, `${PR_ICON} watching #76`)} ${formatPrLink(pr99, "#99")}`,
	);
	const stateEntries = h.branchEntries.filter((e) => e.type === "custom" && e.customType === STATE_ENTRY_TYPE);
	assert.deepEqual(stateEntries.at(-1).data.urls, ["https://github.com/alice/demo/pull/76"]);
	assert.deepEqual(stateEntries.at(-1).data.fallbackUrls, ["https://github.com/other-org/app/pull/99"]);
});

test("branch PR lookup shows a linked #N fallback when not actively watching", async (t) => {
	const repoDir = mkdtempSync(join(tmpdir(), "pi-pr-watch-git-"));
	mkdirSync(join(repoDir, ".git"));
	t.after(() => rmSync(repoDir, { recursive: true, force: true }));

	const branchPr = makePullRequestRef("alice", "demo", 88);
	const h = createHarness({
		cwd: repoDir,
		deps: {
			lookupPrUrl: async () => branchPr,
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await flushMicrotasks();
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(branchPr, "#88")}`);

	// Promoting to an active watch deduplicates the branch PR so #88 appears once.
	await h.command("watch-pr", branchPr.url);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(branchPr, `${PR_ICON} watching #88`)}`);

	// Unwatching drops back to the linked #88 branch PR.
	await h.command("unwatch-pr", "#88");
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(branchPr, "#88")}`);
});

test("auto-subscribed startup failures wake the agent and in-flight flushes after stopAll are dropped", async (t) => {
	// 1) Auto-subscribed failure wakes the model so it knows not to wait blindly.
	const hErr = createHarness({
		config: { owners: ["alice"], ghUser: "alice" },
		deps: {
			resolveToken: async () => {
				throw new Error("not logged in");
			},
		},
	});
	t.after(hErr.cleanup);

	await hErr.emit("session_start", { reason: "startup" });
	await hErr.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command: "gh pr create --fill" },
		content: [{ type: "text", text: "https://github.com/alice/demo/pull/55\n" }],
	});
	await flushMicrotasks();
	assert.equal(hErr.sentMessages.length, 1);
	assert.equal(hErr.sentMessages[0].message.display, false);
	assert.deepEqual(hErr.sentMessages[0].options, { triggerTurn: true, deliverAs: "followUp" });
	assert.match(hErr.sentMessages[0].message.content, /stopped with an error: .*not logged in/);

	// 2) Listener closing while fetchPrState is pending followed by session_shutdown drops the stale batch.
	let resolveState;
	const hRace = createHarness({
		config: { owners: ["alice"] },
		deps: {
			fetchPrState: () => new Promise((resolve) => {
				resolveState = resolve;
			}),
		},
	});
	t.after(hRace.cleanup);

	await hRace.emit("session_start", { reason: "startup" });
	await hRace.command("watch-pr", "https://github.com/alice/demo/pull/56");
	await flushMicrotasks();
	hRace.spawned[0].child.emitEvent({
		id: "race-1",
		type: EVENT_STATE_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/56" },
	});
	hRace.spawned[0].child.close(0);
	await hRace.emit("session_shutdown", { reason: "quit" });
	resolveState({ state: "open", merged: false, draft: false });
	await flushMicrotasks();
	assert.equal(hRace.sentMessages.length, 0);
});

test("plain icon mode keeps Nerd Font glyphs out of status text", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "pi-pr-watch-icons-"));
	t.after(() => {
		refreshIcons(join(dir, "missing.json"), {});
		rmSync(dir, { recursive: true, force: true });
	});

	const sample = [{ pr: makePullRequestRef("alice", "demo", 42), events: [], timeout: "4h", startedAt: 0, attached: true }];
	const iconCfg = join(dir, "config.json");
	writeFileSync(iconCfg, JSON.stringify({ icons: "plain" }));
	refreshIcons(iconCfg, {});
	assert.equal(prWatchStatusText(sample), formatPrLink(sample[0].pr, "● watching #42"));
	assert.equal(prWatchStatusText([], [sample[0].pr]), formatPrLink(sample[0].pr, "#42"));
});

test("PR event card fits every terminal width without overflowing", () => {
	const theme = testTheme();
	const details = {
		pr: makePullRequestRef("alice", "very-long-repository-name", 42),
		events: [
			{
				id: "1",
				type: EVENT_REVIEW_SUBMITTED,
				time: "2026-12-26T12:00:00Z",
				apiUrl: "https://api.github.com/repos/alice/very-long-repository-name/pulls/42/reviews/123456789",
				raw: {},
			},
			{
				id: "2",
				type: EVENT_COMMENT_CREATED,
				apiUrl: "https://api.github.com/repos/alice/very-long-repository-name/issues/comments/987654321",
				raw: {},
			},
		],
		prState: { state: "open", merged: false, draft: false },
	};

	for (const expanded of [false, true]) {
		const card = renderPrEventCard(details, expanded, theme, "Ctrl+O to expand");
		for (const width of [14, 20, 40, 80, 120]) {
			const lines = card.render(width);
			assert.ok(lines.length >= 1);
			for (const line of lines) {
				assert.ok(
					visibleWidth(line) <= width,
					`width=${width} expanded=${expanded}: visibleWidth=${visibleWidth(line)} exceeded width`,
				);
			}
		}
	}
});
