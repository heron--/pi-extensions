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
	resolveListenTokenFile,
} from "./config.ts";
import {
	EVENT_CHECK_SUITE_STATUS_CHANGED,
	EVENT_COMMENT_CREATED,
	EVENT_HEAD_CHANGED,
	EVENT_REVIEW_SUBMITTED,
	EVENT_STATE_CHANGED,
	buildPrSnapshot,
	detectPrActionCommand,
	detectPrActionCommands,
	detectPrCommand,
	extractActionPrNumber,
	countPrCreateInvocations,
	extractPrsFromCommandResult,
	formatEventBatchMessage,
	formatPrStateBadge,
	isReviewRunningPlaceholder,
	makePullRequestRef,
	parseBotReviewState,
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

test("listenTokenFiles expands paths, matches gh accounts case-insensitively, and rejects bad entries", () => {
	const { config, problems } = parsePrWatchConfig(
		{
			ghUsers: { work: "Alice-Work" },
			listenTokenFiles: { "Alice-Work": "~/.config/pi-pr-watch/listen-tokens/alice-work" },
		},
		"/Users/tester",
	);
	assert.deepEqual(problems, []);
	const file = "/Users/tester/.config/pi-pr-watch/listen-tokens/alice-work";
	assert.equal(resolveListenTokenFile(config, resolveGhUser(config, "work")), file);
	assert.equal(resolveListenTokenFile(config, "alice-work"), file);
	assert.equal(resolveListenTokenFile(config, "someone-else"), undefined);
	assert.equal(resolveListenTokenFile(config, undefined), undefined);

	assert.equal(parsePrWatchConfig({ listenTokenFiles: ["/tmp/token"] }).problems.length, 1);
	assert.equal(parsePrWatchConfig({ listenTokenFiles: { alice: "" } }).problems.length, 1);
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
	assert.deepEqual(extractPrsFromCommandResult("create", outputWithHookLink, "gh pr create --fill"), [
		makePullRequestRef("alice", "demo", 42),
	]);

	const readyOutput = '✓ Pull request alice/demo#77 is marked as "ready for review"\n';
	assert.deepEqual(extractPrsFromCommandResult("ready", readyOutput, "gh pr ready 77"), [makePullRequestRef("alice", "demo", 77)]);
	assert.deepEqual(extractPrsFromCommandResult("ready", "", "gh pr ready https://github.com/alice/demo/pull/78"), [
		makePullRequestRef("alice", "demo", 78),
	]);
	assert.deepEqual(extractPrsFromCommandResult("create", "no url here", "gh pr create --fill"), []);
});

test("one command that opens or readies several PRs yields each of them", () => {
	const twoCreates = [
		'EXT_URL=$(gh pr create --draft --title "One" --body "$(cat <<EOF',
		"Mentions gh pr create in a body",
		"EOF",
		')"); echo "$EXT_URL"',
		'cd ../other && gh pr create --draft --title "Two" --body "Body"',
	].join("\n");
	assert.equal(countPrCreateInvocations(twoCreates), 2);
	assert.equal(countPrCreateInvocations("git commit -m 'gh pr create later'"), 0);

	const output = [
		"https://github.com/alice/hooked/pull/5",
		"hint: if you need to wait for this pull request to be reviewed, use this instead of polling:",
		"    gh event listen --resource https://github.com/alice/one/pull/79 --event x",
		"https://github.com/alice/one/pull/79",
		"https://github.com/alice/two/pull/53",
	].join("\n");
	assert.deepEqual(extractPrsFromCommandResult("create", output, twoCreates), [
		makePullRequestRef("alice", "one", 79),
		makePullRequestRef("alice", "two", 53),
	]);
	// A single create still ignores an earlier standalone link printed by a hook.
	assert.deepEqual(extractPrsFromCommandResult("create", output, "gh pr create --fill"), [makePullRequestRef("alice", "two", 53)]);

	const readyBoth = [
		'✓ Pull request alice/one#79 is marked as "ready for review"',
		'✓ Pull request alice/two#53 is marked as "ready for review"',
	].join("\n");
	assert.deepEqual(extractPrsFromCommandResult("ready", readyBoth, "for p in 79 53; do gh pr ready $p; done"), [
		makePullRequestRef("alice", "one", 79),
		makePullRequestRef("alice", "two", 53),
	]);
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
	assert.match(msg, /Review submitted/);
	assert.match(msg, /CI check failed/);
	assert.match(msg, /gh api/);

	const enrichedReview = {
		...review,
		detail: {
			kind: "review",
			author: "chatgpt-codex-connector[bot]",
			state: "COMMENTED",
			body: "One small finding",
			comments: [{ path: "src/app.ts", line: 12, body: "Avoid shadowing `x`." }],
		},
	};
	const enrichedMsg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [enrichedReview]);
	assert.match(enrichedMsg, /- Review by chatgpt-codex-connector\[bot\] \(1 inline comment\)/);
	assert.match(enrichedMsg, /Reviewer: chatgpt-codex-connector\[bot\] \| State: COMMENTED/);
	assert.match(enrichedMsg, /src\/app\.ts:12:/);
	assert.match(enrichedMsg, /Avoid shadowing `x`/);
	assert.doesNotMatch(enrichedMsg, /Some event payloads were not pre-fetched/);

	const enrichedComment = {
		id: "evt-comment",
		type: EVENT_COMMENT_CREATED,
		detail: { kind: "comment", author: "bob", body: "Looks good, one quick question" },
		raw: {},
	};
	const enrichedCheck = {
		id: "evt-check",
		type: EVENT_CHECK_SUITE_STATUS_CHANGED,
		conclusion: "failure",
		detail: { kind: "check_suite", conclusion: "failure", failedRuns: [{ name: "typecheck", conclusion: "failure" }] },
		raw: {},
	};
	const readableMsg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [enrichedComment, enrichedCheck]);
	assert.match(readableMsg, /- Comment from bob: Looks good, one quick question/);
	assert.match(readableMsg, /- CI failed: typecheck/);

	const partialReview = {
		...review,
		detail: {
			kind: "review",
			author: "chatgpt-codex-connector[bot]",
			state: "COMMENTED",
			body: "See inline comments",
			comments: [],
			commentsUnavailable: true,
		},
	};
	const partialMsg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [partialReview]);
	assert.match(partialMsg, /Inline comments could not be pre-fetched \(api_url: .*\/reviews\/1\/comments\)/);
	assert.match(partialMsg, /Some event payloads were not pre-fetched/);

	const truncatedReview = {
		...review,
		detail: {
			kind: "review",
			author: "chatgpt-codex-connector[bot]",
			state: "COMMENTED",
			comments: [{ path: "a.ts", line: 1, body: "First" }],
			totalComments: 25,
		},
	};
	const truncatedMsg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [truncatedReview]);
	assert.match(truncatedMsg, /Inline comments \(showing 1 of 25\):/);
	assert.match(truncatedMsg, /24 more inline comment\(s\) omitted \(api_url: .*\/reviews\/1\/comments\)/);
	assert.match(truncatedMsg, /Some event payloads were not pre-fetched/);

	const clippedBodyReview = {
		...review,
		detail: {
			kind: "review",
			author: "chatgpt-codex-connector[bot]",
			state: "COMMENTED",
			comments: [{ path: "a.ts", line: 1, body: "Long body…" }],
			bodyTruncated: true,
		},
	};
	const clippedMsg = formatEventBatchMessage(makePullRequestRef("alice", "demo", 42), [clippedBodyReview]);
	assert.match(clippedMsg, /One or more review\/comment bodies were truncated \(api_url: .*\/reviews\/1, comments: .*\/reviews\/1\/comments\)/);
	assert.match(clippedMsg, /Some event payloads were not pre-fetched/);
});

test("bot review state, GraphQL snapshot parsing, and compact footer badges cover every PR state", () => {
	const runningBody =
		'<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"abc1234","has_any_findings":null,"has_unresolved_findings":null,"status":"running"}} -->';
	const cleanBody =
		'<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"abc1234","has_any_findings":false,"has_unresolved_findings":false,"status":"completed"}} -->';

	assert.equal(isReviewRunningPlaceholder({ kind: "comment", author: "chatgpt-codex-connector[bot]", body: runningBody }), true);
	assert.equal(isReviewRunningPlaceholder({ kind: "comment", author: "alice", body: runningBody }), false);
	assert.equal(isReviewRunningPlaceholder({ kind: "comment", author: "chatgpt-codex-connector[bot]", body: cleanBody }), false);
	assert.deepEqual(parseBotReviewState([{ body: runningBody }], "abc1234567"), {
		running: true,
		completedClean: false,
		hasUnresolvedFindings: false,
	});
	// Stale commit SHA does not match a newer headRefOid.
	assert.deepEqual(parseBotReviewState([{ body: cleanBody }], "deadbeef"), {
		running: false,
		completedClean: false,
		hasUnresolvedFindings: false,
	});
	// Unresolved findings in another summary comment veto clean approval on the same head.
	const unresolvedBody =
		'<!-- codex-review-state:v1 {"code_review":{"commit_sha":"abc1234","has_any_findings":true,"has_unresolved_findings":true,"status":"completed"}} -->';
	assert.deepEqual(parseBotReviewState([{ body: cleanBody }, { body: unresolvedBody }], "abc1234567"), {
		running: false,
		completedClean: false,
		hasUnresolvedFindings: true,
	});

	const baseNode = {
		state: "OPEN",
		isDraft: false,
		merged: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		reviewDecision: null,
		headRefOid: "abc1234567",
		reviewThreads: { nodes: [] },
		commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
		reactions: { nodes: [{ content: "THUMBS_UP", user: { login: "chatgpt-codex-connector[bot]" } }] },
		comments: { nodes: [{ body: cleanBody, author: { __typename: "Bot", login: "chatgpt-codex-connector" } }] },
	};

	const readySnap = buildPrSnapshot(baseNode);
	assert.equal(readySnap?.botApprovedClean, true);
	assert.equal(readySnap?.botCommentApprovedClean, true);
	assert.equal(formatPrStateBadge(readySnap), "ready");

	// Human THUMBS_UP, EYES reactions, and human-quoted Codex markers do not count as bot review state.
	const humanReactionSnap = buildPrSnapshot({
		...baseNode,
		mergeStateStatus: "BLOCKED",
		reactions: {
			nodes: [
				{ content: "THUMBS_UP", user: { login: "alice" } },
				{ content: "EYES", user: { login: "bob" } },
			],
		},
		comments: { nodes: [{ body: cleanBody, author: { __typename: "User", login: "alice" } }] },
	});
	assert.equal(humanReactionSnap?.reviewInProgress, false);
	assert.equal(humanReactionSnap?.botApprovedClean, false);
	assert.equal(humanReactionSnap?.botCommentApprovedClean, false);
	assert.equal(formatPrStateBadge(humanReactionSnap), undefined);

	assert.equal(formatPrStateBadge(buildPrSnapshot({ ...baseNode, isDraft: true })), "draft");
	assert.equal(formatPrStateBadge(buildPrSnapshot({ ...baseNode, mergeable: "CONFLICTING" })), "conflict");
	assert.equal(
		formatPrStateBadge(buildPrSnapshot({ ...baseNode, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } })),
		"ci ✗",
	);
	assert.equal(
		formatPrStateBadge(
			buildPrSnapshot({
				...baseNode,
				reviewThreads: {
					nodes: [
						{ isResolved: false, isOutdated: false },
						{ isResolved: true, isOutdated: false },
						{ isResolved: false, isOutdated: false },
					],
				},
			}),
		),
		"2 comments",
	);
	assert.equal(
		formatPrStateBadge(
			buildPrSnapshot({
				...baseNode,
				reactions: { nodes: [{ content: "EYES", user: { login: "chatgpt-codex-connector[bot]" } }] },
				comments: { nodes: [{ body: runningBody, author: { __typename: "Bot", login: "chatgpt-codex-connector" } }] },
			}),
		),
		"reviewing",
	);
	assert.equal(
		formatPrStateBadge(
			buildPrSnapshot({
				...baseNode,
				mergeStateStatus: "BLOCKED",
				reactions: { nodes: [] },
				comments: { nodes: [] },
				commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING" } } }] },
			}),
		),
		"ci …",
	);
});

test("detectPrActionCommand recognizes mutating gh actions and ignores read-only gh api calls", () => {
	assert.equal(detectPrActionCommand("gh pr ready 52"), "state");
	assert.equal(extractActionPrNumber("gh pr ready 52"), 52);
	assert.equal(detectPrActionCommand("gh pr comment 76 --body 'thanks'"), "comment");
	assert.equal(detectPrActionCommand("gh api repos/o/r/pulls/76/comments/12/replies -f body='hi'"), "review");
	assert.equal(extractActionPrNumber("gh api repos/o/r/pulls/76/comments/12/replies -f body='hi'"), 76);
	assert.equal(detectPrActionCommand("gh api repos/o/r/pulls/76/reviews --jq '.[]'"), null);
	assert.equal(detectPrActionCommand("gh api repos/o/r/issues/76/comments"), null);
	assert.deepEqual(
		detectPrActionCommands(
			"gh api repos/o/r/pulls/77/comments/1/replies -f body='a' && gh api repos/o/r/pulls/77/comments/2/replies -f body='b'",
		),
		[
			{ kind: "review", prNumber: 77 },
			{ kind: "review", prNumber: 77 },
		],
	);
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
	assert.match(h.sentMessages[0].message.content, /Review submitted/);

	await h.emit("session_shutdown");
	assert.deepEqual(h.spawned[0].child.killed, ["SIGTERM"]);
	assert.equal(h.statuses.get(STATUS_ID), undefined);
});

test("one bash command that opens two PRs watches both and notes each in the tool result", async (t) => {
	const h = createHarness({ config: { owners: ["alice"] } });
	t.after(h.cleanup);

	await h.emit("session_start");
	const command = 'A=$(gh pr create --fill); echo "$A"; cd ../two && gh pr create --fill';
	const output = "https://github.com/alice/one/pull/79\nhttps://github.com/alice/two/pull/53\n";
	const result = await h.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command },
		content: [{ type: "text", text: output }],
	});
	await flushMicrotasks();
	assert.equal(h.spawned.length, 2);
	assert.deepEqual(
		h.spawned.map((entry) => entry.args),
		[
			buildListenArgs(makePullRequestRef("alice", "one", 79), DEFAULT_EVENTS, DEFAULT_TIMEOUT),
			buildListenArgs(makePullRequestRef("alice", "two", 53), DEFAULT_EVENTS, DEFAULT_TIMEOUT),
		],
	);
	assert.equal(result.content.length, 3);
	assert.match(result.content[1].text, /alice\/one\/pull\/79/);
	assert.match(result.content[2].text, /alice\/two\/pull\/53/);
	assert.deepEqual(
		h.notifications.map((notice) => notice.message),
		["Watching alice/one#79 for GitHub PR events", "Watching alice/two#53 for GitHub PR events"],
	);

	// The same history restores both watches after a reload.
	const history = [
		{
			type: "message",
			message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command } }] },
		},
		{
			type: "message",
			message: { role: "toolResult", toolCallId: "c1", toolName: "bash", isError: false, content: [{ type: "text", text: output }] },
		},
	];
	const extracted = extractWatchesFromBranch(history, "/elsewhere", { autoWatch: true, owners: ["alice"], paths: [] });
	assert.deepEqual(
		extracted.prs.map((pr) => pr.number),
		[79, 53],
	);

	await h.emit("session_shutdown");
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
	assert.ok(
		!h.notifications.some((notice) => /merged/i.test(notice.message)),
		"the event card already reports the merge; no toast repeats it",
	);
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

test("a listen token file authenticates only gh event listen and falls back when missing", async (t) => {
	const tokens = mkdtempSync(join(tmpdir(), "pi-pr-watch-tokens-"));
	t.after(() => rmSync(tokens, { recursive: true, force: true }));
	writeFileSync(join(tokens, "alice-work"), "listen-tok\n");
	mkdirSync(join(tokens, "carol-work"));

	const h = createHarness({
		config: {
			ghUsers: { alice: "alice-work", bob: "bob-work", carol: "carol-work" },
			listenTokenFiles: {
				"alice-work": join(tokens, "alice-work"),
				"bob-work": join(tokens, "missing"),
				"carol-work": join(tokens, "carol-work"),
			},
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start");
	await h.command("watch-pr", "https://github.com/alice/demo/pull/1");
	await flushMicrotasks();
	assert.equal(h.spawned.length, 1);
	assert.equal(h.spawned[0].env.GH_TOKEN, "listen-tok");
	assert.ok(h.stateRequests.length > 0);
	assert.ok(h.stateRequests.every((request) => request.token === "tok-alice-work"));

	// A configured file that does not exist leaves the account's own token in place.
	await h.command("watch-pr", "https://github.com/bob/demo/pull/2");
	await flushMicrotasks();
	assert.equal(h.spawned.length, 2);
	assert.equal(h.spawned[1].env.GH_TOKEN, "tok-bob-work");

	// An unreadable file stops the watch with its own error instead of an Event Streams notice.
	await h.command("watch-pr", "https://github.com/carol/demo/pull/3");
	await flushMicrotasks();
	assert.equal(h.spawned.length, 2);
	assert.equal(h.notifications.at(-1).type, "warning");
	assert.match(h.notifications.at(-1).message, /Could not read listen token file .*carol-work/);

	await h.emit("session_shutdown");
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

test("pre-fetching, placeholder suppression, self-echo suppression, and bounded clean-review detection work end to end", async (t) => {
	let snapshot = {
		state: "open",
		merged: false,
		draft: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		headRefOid: "sha-1",
		unresolvedThreads: 0,
		reviewInProgress: true,
		botApprovedClean: false,
		botHasUnresolvedFindings: false,
	};
	let snapshotCalls = 0;

	const runningCommentBody =
		'<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 {"code_review":{"commit_sha":"sha-1","has_any_findings":null,"has_unresolved_findings":null,"status":"running"}} -->';

	const h = createHarness({
		config: {
			owners: ["alice"],
			ghUsers: { alice: "alice" },
			reviewCheckIntervalMs: 30,
			reviewCheckMaxAttempts: 5,
		},
		deps: {
			fetchPrSnapshot: async () => {
				snapshotCalls++;
				return snapshot;
			},
			fetchEventDetail: async (event) => {
				if (event.id === "placeholder-1") {
					return { kind: "comment", author: "chatgpt-codex-connector[bot]", body: runningCommentBody };
				}
				if (event.id === "self-reply-1") {
					return {
						kind: "review",
						author: "alice",
						state: "COMMENTED",
						comments: [{ path: "index.ts", line: 10, body: "Fixed" }],
					};
				}
				if (event.id === "alice-real-comment") {
					return { kind: "comment", author: "alice", body: "Real comment from web UI" };
				}
				if (event.id === "other-user-comment-1") {
					return { kind: "comment", author: "bob", body: "Can you check this?" };
				}
				if (event.id === "human-review-1") {
					return { kind: "review", author: "bob", state: "COMMENTED", body: "LGTM", comments: [] };
				}
				if (event.id === "bot-finding-1") {
					return {
						kind: "review",
						author: "chatgpt-codex-connector[bot]",
						state: "COMMENTED",
						body: "Found one issue",
						comments: [{ path: "index.ts", line: 42, body: "Check null." }],
					};
				}
				return undefined;
			},
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "https://github.com/alice/demo/pull/52");
	await flushMicrotasks();

	const pr52 = makePullRequestRef("alice", "demo", 52);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr52, `${PR_ICON} #52 · reviewing`)}`);

	// 1) Bot "Review Summary: Running" placeholder comment is suppressed (no LLM turn).
	h.spawned[0].child.emitEvent({
		id: "placeholder-1",
		type: EVENT_COMMENT_CREATED,
		data: { api_url: "https://api.github.com/repos/alice/demo/issues/comments/1" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 0);

	// 2) Agent dispatches `gh pr ready 52` -> self-echo arriving BEFORE tool_result finishes
	// is still suppressed because actions are recorded at tool_call time, and errored calls clean up.
	await h.emit("tool_call", {
		toolCallId: "tc-ready-1",
		toolName: "bash",
		input: { command: "gh pr ready 52 && sleep 5" },
	});
	h.spawned[0].child.emitEvent({
		id: "self-ready-1",
		type: EVENT_STATE_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 0);
	await h.emit("tool_result", {
		toolCallId: "tc-ready-1",
		toolName: "bash",
		isError: false,
		input: { command: "gh pr ready 52 && sleep 5" },
		content: [{ type: "text", text: "marked ready\n" }],
	});

	// Failed bash command discards its pending action so a subsequent comment is not suppressed.
	await h.emit("tool_call", {
		toolCallId: "tc-fail-1",
		toolName: "bash",
		input: { command: "gh pr comment 52 --body 'failed'" },
	});
	await h.emit("tool_result", {
		toolCallId: "tc-fail-1",
		toolName: "bash",
		isError: true,
		input: { command: "gh pr comment 52 --body 'failed'" },
		content: [{ type: "text", text: "error\n" }],
	});
	h.spawned[0].child.emitEvent({
		id: "alice-real-comment",
		type: EVENT_COMMENT_CREATED,
		data: { api_url: "https://api.github.com/repos/alice/demo/issues/comments/99" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 1);

	// 3) Agent replies to a review comment -> confirmed self-author review echo is suppressed,
	// while another user's comment or an unknown-author fetch failure is NEVER suppressed.
	await h.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command: "gh api repos/alice/demo/pulls/52/comments/9/replies -f body='Fixed'" },
		content: [{ type: "text", text: "{}\n" }],
	});
	h.spawned[0].child.emitEvent({
		id: "self-reply-1",
		type: EVENT_REVIEW_SUBMITTED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52/reviews/1" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 1);

	await h.emit("tool_result", {
		toolName: "bash",
		isError: false,
		input: { command: "gh pr comment 52 --body 'mine'" },
		content: [{ type: "text", text: "ok\n" }],
	});
	h.spawned[0].child.emitEvent({
		id: "other-user-comment-1",
		type: EVENT_COMMENT_CREATED,
		data: { api_url: "https://api.github.com/repos/alice/demo/issues/comments/2" },
	});
	h.spawned[0].child.emitEvent({
		id: "unknown-author-comment-1",
		type: EVENT_COMMENT_CREATED,
		data: { api_url: "https://api.github.com/repos/alice/demo/issues/comments/3" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 3);

	// 4) Unrelated human review while bot review is running still wakes, and does NOT block
	// subsequent clean bot review completion!
	h.spawned[0].child.emitEvent({
		id: "human-review-1",
		type: EVENT_REVIEW_SUBMITTED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52/reviews/human" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 4);

	// 5) Bounded review monitor sees bot finish clean (THUMBS_UP / completed) -> updates footer to `ready` and wakes once!
	snapshot = {
		...snapshot,
		reviewInProgress: false,
		botApprovedClean: true,
	};
	await new Promise((resolve) => setTimeout(resolve, 90));
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr52, `${PR_ICON} #52 · ready`)}`);
	assert.equal(h.sentMessages.length, 5);
	assert.equal(h.sentMessages[4].message.details.cleanReview, true);
	assert.match(h.sentMessages[4].message.content, /Automated review completed with no findings/);

	// Timer stopped after clean completion: snapshotCalls should not keep growing.
	const callsAfterClean = snapshotCalls;
	await new Promise((resolve) => setTimeout(resolve, 80));
	assert.equal(snapshotCalls, callsAfterClean);

	// 6) Pushing a new commit (head.changed) with a leftover bot THUMBS_UP from sha-1
	// still arms bounded probes (without falsely announcing clean).
	snapshot = {
		...snapshot,
		headRefOid: "sha-2",
		reviewInProgress: false,
		botApprovedClean: true,
		botCommentApprovedClean: false,
	};
	const callsBeforePush = snapshotCalls;
	h.spawned[0].child.emitEvent({
		id: "head-stale-thumbs",
		type: EVENT_HEAD_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52" },
	});
	await new Promise((resolve) => setTimeout(resolve, 110));
	// Bounded monitor actually ran probes (more than just the single head-change refresh)
	// and did NOT falsely announce clean from the stale thumbs-up.
	assert.ok(snapshotCalls >= callsBeforePush + 2);
	assert.equal(h.sentMessages.length, 5);

	// 7) Real bot review finding wakes with pre-fetched inline comment content and updates footer badge.
	snapshot = { ...snapshot, unresolvedThreads: 1, botApprovedClean: false };
	h.spawned[0].child.emitEvent({
		id: "bot-finding-1",
		type: EVENT_REVIEW_SUBMITTED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52/reviews/2" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 6);
	assert.match(h.sentMessages[5].message.content, /index\.ts:42:/);
	assert.match(h.sentMessages[5].message.content, /Check null\./);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr52, `${PR_ICON} #52 · 1 comment`)}`);

	// 8) head.changed refreshes state quietly without waking the model.
	snapshot = { ...snapshot, headRefOid: "sha-3", unresolvedThreads: 0, checkRollup: "PENDING" };
	h.spawned[0].child.emitEvent({
		id: "head-1",
		type: EVENT_HEAD_CHANGED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/52" },
	});
	await flushMicrotasks();
	assert.equal(h.sentMessages.length, 6);
	assert.equal(h.statuses.get(STATUS_ID), `<mdLink>${formatPrLink(pr52, `${PR_ICON} #52 · ci …`)}`);

	await h.emit("session_shutdown");
});

test("initial attach arms optimistic review checks and stale-commit bot reviews do not block current head", async (t) => {
	// Start before the bot has reacted (reviewInProgress: false), simulating immediate attach after gh pr create.
	let phase = 0;
	let snapshot = {
		state: "open",
		merged: false,
		draft: false,
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		headRefOid: "sha-2",
		unresolvedThreads: 0,
		reviewInProgress: false,
		botApprovedClean: false,
		botCommentApprovedClean: false,
	};

	const h = createHarness({
		config: {
			owners: ["alice"],
			reviewCheckIntervalMs: 25,
			reviewCheckMaxAttempts: 6,
		},
		deps: {
			fetchPrSnapshot: async () => {
				phase++;
				// On the second snapshot (first monitor tick), the bot has added EYES.
				if (phase === 2) {
					snapshot = { ...snapshot, reviewInProgress: true };
				} else if (phase >= 4) {
					snapshot = { ...snapshot, reviewInProgress: false, botApprovedClean: true };
				}
				return snapshot;
			},
			fetchEventDetail: async (event) => {
				if (event.id === "stale-bot-review") {
					return {
						kind: "review",
						author: "chatgpt-codex-connector[bot]",
						state: "COMMENTED",
						commitId: "sha-1",
						body: "Old commit review",
						comments: [],
					};
				}
				return undefined;
			},
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "https://github.com/alice/demo/pull/88");

	// Wait for tick 1 (bot starts reviewing sha-2), then deliver a late bot review for sha-1.
	await new Promise((resolve) => setTimeout(resolve, 40));
	h.spawned[0].child.emitEvent({
		id: "stale-bot-review",
		type: EVENT_REVIEW_SUBMITTED,
		data: { api_url: "https://api.github.com/repos/alice/demo/pulls/88/reviews/1" },
	});

	// Wait for subsequent ticks where sha-2 finishes clean with reaction-only THUMBS_UP.
	await new Promise((resolve) => setTimeout(resolve, 120));
	assert.equal(h.sentMessages.length, 2);
	assert.equal(h.sentMessages[0].message.details.events[0].detail.commitId, "sha-1");
	assert.equal(h.sentMessages[1].message.details.cleanReview, true);
	await h.emit("session_shutdown");
});

test("reaction-only approval appearing between probes wakes even when the eyes phase was missed", async (t) => {
	let phase = 0;
	const h = createHarness({
		config: {
			owners: ["alice"],
			reviewCheckIntervalMs: 25,
			reviewCheckMaxAttempts: 5,
		},
		deps: {
			fetchPrSnapshot: async () => {
				phase++;
				// Initial attach sees an unapproved PR; by tick 1 the bot already finished with 👍 (never caught 👀).
				return {
					state: "open",
					merged: false,
					draft: false,
					mergeable: "MERGEABLE",
					mergeStateStatus: "CLEAN",
					headRefOid: "sha-fast",
					unresolvedThreads: 0,
					reviewInProgress: false,
					botApprovedClean: phase >= 2,
					botCommentApprovedClean: false,
				};
			},
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "https://github.com/alice/demo/pull/89");
	await new Promise((resolve) => setTimeout(resolve, 90));
	assert.equal(h.sentMessages.length, 1);
	assert.equal(h.sentMessages[0].message.details.cleanReview, true);
	await h.emit("session_shutdown");
});

test("in-flight snapshot checks from a previous head are discarded after head.changed", async (t) => {
	let resolveStaleTick;
	let call = 0;
	const h = createHarness({
		config: {
			owners: ["alice"],
			reviewCheckIntervalMs: 50,
			reviewCheckMaxAttempts: 5,
		},
		deps: {
			fetchPrSnapshot: async () => {
				call++;
				if (call === 1) {
					return { state: "open", merged: false, draft: false, headRefOid: "sha-A", reviewInProgress: true, botApprovedClean: false };
				}
				if (call === 2) {
					// Slow in-flight monitor tick for sha-A; head.changed will arrive before this resolves.
					return new Promise((resolve) => {
						resolveStaleTick = resolve;
					});
				}
				return {
					state: "open",
					merged: false,
					draft: false,
					mergeStateStatus: "CLEAN",
					headRefOid: "sha-B",
					reviewInProgress: call === 3,
					botApprovedClean: call >= 4,
					botCommentApprovedClean: false,
				};
			},
		},
	});
	t.after(h.cleanup);

	await h.emit("session_start", { reason: "startup" });
	await h.command("watch-pr", "https://github.com/alice/demo/pull/90");
	// Wait until call #2 (sha-A monitor tick) is in flight.
	await new Promise((resolve) => setTimeout(resolve, 75));
	assert.equal(typeof resolveStaleTick, "function");

	// Push sha-B while sha-A's snapshot fetch is still pending, then resolve sha-A as clean.
	h.spawned[0].child.emitEvent({ id: "head-B", type: EVENT_HEAD_CHANGED, data: {} });
	await flushMicrotasks();
	resolveStaleTick({
		state: "open",
		merged: false,
		draft: false,
		mergeStateStatus: "CLEAN",
		headRefOid: "sha-A",
		reviewInProgress: false,
		botApprovedClean: true,
		botCommentApprovedClean: true,
	});
	await flushMicrotasks();
	// Stale sha-A completion must be ignored; sha-B's own clean completion fires on the next tick.
	assert.equal(h.sentMessages.length, 0);

	await new Promise((resolve) => setTimeout(resolve, 75));
	assert.equal(h.sentMessages.length, 1);
	assert.equal(h.sentMessages[0].message.details.prState.headRefOid, "sha-B");
	await h.emit("session_shutdown");
});

test("PR event card fits every terminal width without overflowing", () => {
	const theme = testTheme();
	const cases = [
		{
			pr: makePullRequestRef("alice", "very-long-repository-name", 42),
			events: [
				{
					id: "1",
					type: EVENT_REVIEW_SUBMITTED,
					time: "2026-12-26T12:00:00Z",
					apiUrl: "https://api.github.com/repos/alice/very-long-repository-name/pulls/42/reviews/123456789",
					detail: {
						kind: "review",
						author: "chatgpt-codex-connector[bot]",
						state: "COMMENTED",
						comments: [{ path: "src/very/deep/path/component.ts", line: 108, body: "Consider handling undefined input cleanly." }],
					},
					raw: {},
				},
				{
					id: "2",
					type: EVENT_COMMENT_CREATED,
					apiUrl: "https://api.github.com/repos/alice/very-long-repository-name/issues/comments/987654321",
					detail: { kind: "comment", author: "bob", body: "Looks great overall!" },
					raw: {},
				},
			],
			prState: { state: "open", merged: false, draft: false, unresolvedThreads: 1 },
		},
		{
			pr: makePullRequestRef("alice", "demo", 52),
			events: [],
			prState: { state: "open", merged: false, draft: false, mergeStateStatus: "CLEAN", botApprovedClean: true },
			cleanReview: true,
		},
	];

	for (const details of cases) {
		for (const expanded of [false, true]) {
			const card = renderPrEventCard(details, expanded, theme);
			for (const width of [14, 20, 40, 80, 120]) {
				const lines = card.render(width);
				assert.ok(lines.length >= 1);
				if (width >= 40) {
					// House box ground (userMessageBg), mdLink blue border, clickable PR title link, and clean bottom rule (no ctrl+o hint).
					assert.ok(lines[0].includes(theme.getBgAnsi("userMessageBg")), "top rule uses userMessageBg");
					assert.ok(lines[0].includes(theme.fg("mdLink", "╭")), "border uses mdLink blue");
					assert.ok(lines[0].includes(`\x1b]8;;${details.pr.url}\x07`), "title links to PR URL");
					assert.ok(lines[0].includes(`PR #${details.pr.number}`), "title stays visible at width 40");
					assert.doesNotMatch(lines.at(-1), /to expand/i, "bottom border carries no ctrl+o hint");
				}
				for (const line of lines) {
					assert.ok(
						visibleWidth(line) <= width,
						`width=${width} expanded=${expanded}: visibleWidth=${visibleWidth(line)} exceeded width`,
					);
				}
			}
		}
	}
});

test("clicking a PR event card toggles expansion while Ctrl+O resets per-card overrides", async (t) => {
	const theme = testTheme();
	const h = createHarness();
	t.after(h.cleanup);
	const renderer = h.renderers.get(CUSTOM_MESSAGE_TYPE);
	assert.equal(typeof renderer, "function");

	const details = {
		pr: makePullRequestRef("alice", "demo", 77),
		events: [
			{
				id: "1",
				type: EVENT_REVIEW_SUBMITTED,
				apiUrl: "https://api.github.com/repos/alice/demo/pulls/77/reviews/1",
				detail: {
					kind: "review",
					author: "chatgpt-codex-connector[bot]",
					state: "COMMENTED",
					comments: [{ path: "pi-pr-watch/index.ts", line: 42, body: "Click to reveal me" }],
				},
				raw: {},
			},
		],
	};
	const message = { customType: CUSTOM_MESSAGE_TYPE, content: "update", display: true, details };
	const click = {
		type: "click",
		button: "left",
		x: 5,
		y: 1,
		screenX: 5,
		screenY: 1,
		width: 80,
		height: 3,
		shift: false,
		alt: false,
		ctrl: false,
	};

	const card = renderer(message, { expanded: false, outputPad: 1 }, theme);
	assert.doesNotMatch(card.render(80).join("\n"), /Click to reveal me/);
	// Non-clicks and modified clicks are left unhandled (preserving selection/scroll/link modifiers).
	assert.equal(card.handleMouse({ ...click, type: "move" }), undefined);
	assert.equal(card.handleMouse({ ...click, ctrl: true }), undefined);
	assert.equal(card.handleMouse({ ...click, button: "right" }), undefined);

	// Plain left-click expands this card.
	assert.deepEqual(card.handleMouse(click), { handled: true, render: true });
	assert.match(card.render(80).join("\n"), /Click to reveal me/);

	// Rebuilding at the same base expanded state (e.g. theme/resize) preserves the clicked state.
	const rebuilt = renderer(message, { expanded: false, outputPad: 1 }, theme);
	assert.match(rebuilt.render(80).join("\n"), /Click to reveal me/);

	// Global Ctrl+O changing `renderOptions.expanded` overrides the per-card toggle.
	const afterCtrlO = renderer(message, { expanded: true, outputPad: 1 }, theme);
	assert.match(afterCtrlO.render(80).join("\n"), /Click to reveal me/);
	const afterCollapseAll = renderer(message, { expanded: false, outputPad: 1 }, theme);
	assert.doesNotMatch(afterCollapseAll.render(80).join("\n"), /Click to reveal me/);

	// A card without expandable metadata ignores clicks.
	const cleanCard = renderPrEventCard(
		{ pr: makePullRequestRef("alice", "demo", 77), events: [], cleanReview: true },
		false,
		theme,
	);
	assert.equal(cleanCard.handleMouse(click), undefined);
});
