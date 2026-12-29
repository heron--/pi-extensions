/**
 * Process manager for live `gh event listen --follow` subscriptions,
 * pre-fetching event payloads and tracking live PR state snapshots.
 *
 * All external `gh` invocations are injectable so tests can drive full
 * subscription lifecycles, pre-fetching, self-echo suppression, bounded
 * in-progress review checks, deduplication, debouncing, timeouts, and errors
 * without spawning real network processes.
 */

import { execFile, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import type { Readable } from "node:stream";
import { findMainRepoRoot, resolveGhUser, resolveListenTokenFile, type PrWatchConfig } from "./config.ts";
import {
	EVENT_CHECK_SUITE_STATUS_CHANGED,
	EVENT_COMMENT_CREATED,
	EVENT_HEAD_CHANGED,
	EVENT_REVIEW_SUBMITTED,
	EVENT_STATE_CHANGED,
	buildPrSnapshot,
	isBotAuthor,
	isNoAccessError,
	isPassingCheckConclusion,
	isReviewRunningPlaceholder,
	parseCloudEventLine,
	parsePullRequestUrl,
	shouldWakeForEvent,
	type EventDetail,
	type FailedCheckRun,
	type PrAgentActionKind,
	type PullRequestEvent,
	type PullRequestRef,
	type PullRequestSnapshot,
	type PullRequestStateSummary,
	type ReviewInlineComment,
} from "./events.ts";

/** Exit status `gh event listen` returns when `--timeout` expires before stopping. */
export const GH_EVENT_TIMEOUT_EXIT_CODE = 8;

const GH_HELPER_TIMEOUT_MS = 5_000;
const MAX_SEEN_EVENT_IDS = 500;
const MAX_STDERR_LINES = 8;
const SELF_ACTION_TTL_MS = 15_000;
const MAX_COMMENT_BODY_CHARS = 4_000;
const MAX_INLINE_COMMENT_CHARS = 2_000;
const MAX_INLINE_COMMENTS = 20;
const MAX_FAILED_CHECKS = 10;
const MAX_IDLE_PROBES = 2;

const PR_SNAPSHOT_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      state
      isDraft
      merged
      mergeable
      mergeStateStatus
      reviewDecision
      headRefOid
      reviewThreads(first: 50) { nodes { isResolved isOutdated } }
      commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
      reactions(first: 20) { nodes { content user { login } } }
      comments(last: 10) { nodes { body author { __typename login } } }
    }
  }
}`;

export interface ListenerProcess extends EventEmitter {
	stdout: Readable | null;
	stderr: Readable | null;
	kill(signal?: NodeJS.Signals | number): boolean;
	unref?(): void;
}

export type SpawnListener = (args: string[], env: NodeJS.ProcessEnv) => ListenerProcess;
export type ResolveToken = (ghUser: string) => Promise<string>;
/** Read a listen token file; resolves undefined when the file is missing or empty. */
export type ReadListenToken = (path: string) => Promise<string | undefined>;
export type FetchPrState = (apiUrl: string, env: NodeJS.ProcessEnv) => Promise<PullRequestStateSummary | undefined>;
export type FetchPrSnapshot = (pr: PullRequestRef, env: NodeJS.ProcessEnv) => Promise<PullRequestSnapshot | undefined>;
export type FetchEventDetail = (event: PullRequestEvent, env: NodeJS.ProcessEnv) => Promise<EventDetail | undefined>;
export type LookupPrUrl = (cwd: string, selector: string | undefined, env: NodeJS.ProcessEnv) => Promise<PullRequestRef | null>;

export interface WatcherDeps {
	spawnListener?: SpawnListener;
	resolveToken?: ResolveToken;
	readListenToken?: ReadListenToken;
	fetchPrState?: FetchPrState;
	fetchPrSnapshot?: FetchPrSnapshot;
	fetchEventDetail?: FetchEventDetail;
	lookupPrUrl?: LookupPrUrl;
	now?: () => number;
}

export interface EventBatchMeta {
	prState?: PullRequestSnapshot;
	stoppedReason?: string;
}

export interface WatchErrorMeta {
	/** True when the error indicates Event Streams is unavailable for this account/repo. */
	noAccess: boolean;
	/** True if the stream had attached before failing. */
	attached: boolean;
}

export interface WatcherCallbacks {
	onEventBatch(pr: PullRequestRef, events: PullRequestEvent[], meta: EventBatchMeta): void;
	onReviewCompletedClean?(pr: PullRequestRef, snapshot: PullRequestSnapshot): void;
	onQuietEvent?(pr: PullRequestRef, event: PullRequestEvent, note?: string): void;
	onTimeout?(pr: PullRequestRef, timeout: string): void;
	onError?(pr: PullRequestRef, message: string, meta: WatchErrorMeta): void;
	onEnded?(pr: PullRequestRef): void;
	onChange?(): void;
}

export interface WatchedPrInfo {
	pr: PullRequestRef;
	ghUser?: string;
	events: string[];
	timeout: string;
	startedAt: number;
	attached: boolean;
	snapshot?: PullRequestSnapshot;
}

interface RecordedAgentAction {
	kind: PrAgentActionKind;
	prNumber?: number;
	at: number;
	/** Tool call ID while the bash command is still running (exempt from TTL until settled). */
	toolCallId?: string;
	pending?: boolean;
}

interface ActiveWatch {
	key: string;
	pr: PullRequestRef;
	ghUser?: string;
	/** File holding the token `gh event listen` uses in place of `ghUser`'s token. */
	listenTokenFile?: string;
	events: string[];
	timeout: string;
	debounceMs: number;
	wakeOnPassingChecks: boolean;
	reviewCheckIntervalMs: number;
	reviewCheckMaxAttempts: number;
	startedAt: number;
	attached: boolean;
	cancelled: boolean;
	terminal: boolean;
	child: ListenerProcess | null;
	env: NodeJS.ProcessEnv;
	stdoutBuffer: string;
	stderrLines: string[];
	seenIds: Set<string>;
	pendingEvents: PullRequestEvent[];
	flushTimer: ReturnType<typeof setTimeout> | null;
	snapshot?: PullRequestSnapshot;
	reviewMonitorTimer: ReturnType<typeof setTimeout> | null;
	reviewMonitorAttempts: number;
	reviewMonitorSawRunning: boolean;
	/** True when we observed `!botApprovedClean` on the current head (so a new 👍 is a fresh transition). */
	reviewMonitorSawUnapproved: boolean;
	reviewMonitorExpectSoon: boolean;
	/** Incremented on `head.changed` so in-flight snapshot fetches from a superseded head are discarded. */
	reviewCycle: number;
	reviewSubmittedHeads: Set<string>;
	cleanReviewAnnouncedHeads: Set<string>;
}

function truncateText(text: string, limit: number): { text: string; truncated: boolean } {
	const trimmed = text.trim();
	if (trimmed.length <= limit) return { text: trimmed, truncated: false };
	return { text: `${trimmed.slice(0, limit - 1)}…`, truncated: true };
}

function ghApiJson(args: string[], env: NodeJS.ProcessEnv): Promise<unknown> {
	return new Promise((resolvePromise) => {
		execFile("gh", args, { env, timeout: GH_HELPER_TIMEOUT_MS }, (error, stdout) => {
			if (error) return resolvePromise(undefined);
			try {
				resolvePromise(JSON.parse(stdout));
			} catch {
				resolvePromise(undefined);
			}
		});
	});
}

function defaultSpawnListener(args: string[], env: NodeJS.ProcessEnv): ListenerProcess {
	return spawn("gh", args, {
		env,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

function defaultResolveToken(ghUser: string): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		execFile(
			"gh",
			["auth", "token", "--user", ghUser],
			{ timeout: GH_HELPER_TIMEOUT_MS },
			(error, stdout, stderr) => {
				if (error) {
					const detail = stderr.trim() || error.message;
					rejectPromise(new Error(`Could not resolve gh token for "${ghUser}": ${detail}`));
					return;
				}
				const token = stdout.trim();
				if (!token) {
					rejectPromise(new Error(`gh auth token --user ${ghUser} returned an empty token`));
					return;
				}
				resolvePromise(token);
			},
		);
	});
}

async function defaultReadListenToken(path: string): Promise<string | undefined> {
	try {
		return (await readFile(path, "utf8")).trim() || undefined;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
		throw error;
	}
}

async function defaultFetchPrState(apiUrl: string, env: NodeJS.ProcessEnv): Promise<PullRequestStateSummary | undefined> {
	const raw = await ghApiJson(["api", apiUrl], env);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const parsed = raw as { state?: unknown; merged?: unknown; draft?: unknown };
	return {
		state: typeof parsed.state === "string" ? parsed.state : undefined,
		merged: typeof parsed.merged === "boolean" ? parsed.merged : undefined,
		draft: typeof parsed.draft === "boolean" ? parsed.draft : undefined,
	};
}

async function defaultFetchPrSnapshot(pr: PullRequestRef, env: NodeJS.ProcessEnv): Promise<PullRequestSnapshot | undefined> {
	const raw = await ghApiJson(
		[
			"api",
			"graphql",
			"-f",
			`query=${PR_SNAPSHOT_QUERY}`,
			"-f",
			`owner=${pr.owner}`,
			"-f",
			`repo=${pr.repo}`,
			"-F",
			`number=${pr.number}`,
		],
		env,
	);
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const data = (raw as { data?: { repository?: { pullRequest?: unknown } } }).data;
	return buildPrSnapshot(data?.repository?.pullRequest);
}

async function defaultFetchEventDetail(event: PullRequestEvent, env: NodeJS.ProcessEnv): Promise<EventDetail | undefined> {
	if (!event.apiUrl) return undefined;

	if (event.type === EVENT_COMMENT_CREATED) {
		const raw = await ghApiJson(["api", event.apiUrl], env);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const obj = raw as { user?: { login?: unknown }; body?: unknown; html_url?: unknown };
		if (typeof obj.body !== "string") return undefined;
		const body = truncateText(obj.body, MAX_COMMENT_BODY_CHARS);
		return {
			kind: "comment",
			author: typeof obj.user?.login === "string" ? obj.user.login : undefined,
			body: body.text,
			htmlUrl: typeof obj.html_url === "string" ? obj.html_url : undefined,
			bodyTruncated: body.truncated || undefined,
		};
	}

	if (event.type === EVENT_REVIEW_SUBMITTED) {
		const [reviewRaw, commentsRaw] = await Promise.all([
			ghApiJson(["api", event.apiUrl], env),
			ghApiJson(["api", `${event.apiUrl.replace(/\/+$/, "")}/comments`], env),
		]);
		if (!reviewRaw || typeof reviewRaw !== "object" || Array.isArray(reviewRaw)) return undefined;
		const review = reviewRaw as {
			user?: { login?: unknown };
			state?: unknown;
			commit_id?: unknown;
			body?: unknown;
			html_url?: unknown;
		};
		const reviewBody =
			typeof review.body === "string" && review.body.trim()
				? truncateText(review.body, MAX_COMMENT_BODY_CHARS)
				: undefined;
		let bodyTruncated = reviewBody?.truncated ?? false;
		const commentsLoaded = Array.isArray(commentsRaw);
		const comments: ReviewInlineComment[] = [];
		let totalComments = 0;
		if (commentsLoaded) {
			for (const item of commentsRaw) {
				if (!item || typeof item !== "object") continue;
				const c = item as { path?: unknown; line?: unknown; original_line?: unknown; user?: { login?: unknown }; body?: unknown };
				if (typeof c.body !== "string" || !c.body.trim()) continue;
				totalComments++;
				if (comments.length >= MAX_INLINE_COMMENTS) continue;
				const line = typeof c.line === "number" ? c.line : typeof c.original_line === "number" ? c.original_line : undefined;
				const clipped = truncateText(c.body, MAX_INLINE_COMMENT_CHARS);
				if (clipped.truncated) bodyTruncated = true;
				comments.push({
					path: typeof c.path === "string" ? c.path : undefined,
					line,
					author: typeof c.user?.login === "string" ? c.user.login : undefined,
					body: clipped.text,
				});
			}
		}
		return {
			kind: "review",
			author: typeof review.user?.login === "string" ? review.user.login : undefined,
			state: typeof review.state === "string" ? review.state : undefined,
			commitId: typeof review.commit_id === "string" && review.commit_id ? review.commit_id : undefined,
			body: reviewBody?.text,
			htmlUrl: typeof review.html_url === "string" ? review.html_url : undefined,
			comments,
			totalComments: totalComments > comments.length ? totalComments : undefined,
			bodyTruncated: bodyTruncated || undefined,
			commentsUnavailable: !commentsLoaded,
		};
	}

	if (event.type === EVENT_CHECK_SUITE_STATUS_CHANGED && !isPassingCheckConclusion(event.conclusion)) {
		const raw = await ghApiJson(["api", `${event.apiUrl.replace(/\/+$/, "")}/check-runs`], env);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
		const runs = (raw as { check_runs?: unknown }).check_runs;
		if (!Array.isArray(runs)) return undefined;
		const failedRuns: FailedCheckRun[] = [];
		for (const item of runs) {
			if (!item || typeof item !== "object") continue;
			const run = item as { name?: unknown; conclusion?: unknown; html_url?: unknown; details_url?: unknown };
			if (typeof run.name !== "string") continue;
			const conclusion = typeof run.conclusion === "string" ? run.conclusion : undefined;
			if (isPassingCheckConclusion(conclusion)) continue;
			failedRuns.push({
				name: run.name,
				conclusion,
				detailsUrl:
					typeof run.html_url === "string"
						? run.html_url
						: typeof run.details_url === "string"
							? run.details_url
							: undefined,
			});
			if (failedRuns.length >= MAX_FAILED_CHECKS) break;
		}
		return {
			kind: "check_suite",
			conclusion: event.conclusion,
			failedRuns,
		};
	}

	return undefined;
}

function defaultLookupPrUrl(cwd: string, selector: string | undefined, env: NodeJS.ProcessEnv): Promise<PullRequestRef | null> {
	const args = ["pr", "view"];
	if (selector) args.push(selector);
	args.push("--json", "url,state");
	return new Promise((resolvePromise) => {
		execFile("gh", args, { cwd, env, timeout: GH_HELPER_TIMEOUT_MS }, (error, stdout) => {
			if (error) return resolvePromise(null);
			try {
				const parsed = JSON.parse(stdout) as { url?: unknown; state?: unknown };
				if (!selector && typeof parsed.state === "string" && parsed.state.toUpperCase() !== "OPEN") {
					return resolvePromise(null);
				}
				if (typeof parsed.url === "string") return resolvePromise(parsePullRequestUrl(parsed.url));
			} catch {
				// Ignore malformed JSON from gh.
			}
			resolvePromise(null);
		});
	});
}

/** Build the `gh event listen` argv for one subscription. */
export function buildListenArgs(pr: PullRequestRef, events: readonly string[], timeout: string): string[] {
	const args = [
		"event",
		"listen",
		"--resource",
		pr.url,
		"--follow",
		"--event",
		events.join(","),
	];
	if (timeout) args.push("--timeout", timeout);
	return args;
}

function canonicalKey(url: string): string {
	return url.toLowerCase();
}

function summarizeStderr(lines: string[], code: number | null, signal: NodeJS.Signals | null): string {
	const detail = lines.filter(Boolean).slice(-2).join(" — ").trim();
	const trimmed = detail.length > 260 ? `${detail.slice(0, 257)}...` : detail;
	if (/unknown command\s+"event"/i.test(trimmed)) {
		return `${trimmed} (gh >= 2.105.0 is required for GitHub Event Streams)`;
	}
	if (trimmed) return trimmed;
	if (signal) return `gh event listen terminated by signal ${signal}`;
	return `gh event listen exited with status ${code ?? "unknown"}`;
}

export class PrWatchManager {
	private readonly active = new Map<string, ActiveWatch>();
	private readonly recentActions: RecordedAgentAction[] = [];
	private readonly callbacks: WatcherCallbacks;
	private readonly spawnListener: SpawnListener;
	private readonly resolveToken: ResolveToken;
	private readonly readListenToken: ReadListenToken;
	private readonly fetchPrState: FetchPrState;
	private readonly fetchPrSnapshot?: FetchPrSnapshot;
	private readonly useDefaultSnapshot: boolean;
	private readonly fetchEventDetail: FetchEventDetail;
	private readonly lookupPrUrl: LookupPrUrl;
	private readonly now: () => number;
	/** Incremented on stopAll() so in-flight async flushes cannot deliver after cleanup. */
	private generation = 0;

	constructor(callbacks: WatcherCallbacks, deps: WatcherDeps = {}) {
		this.callbacks = callbacks;
		this.spawnListener = deps.spawnListener ?? defaultSpawnListener;
		this.resolveToken = deps.resolveToken ?? defaultResolveToken;
		this.readListenToken = deps.readListenToken ?? defaultReadListenToken;
		this.fetchPrState = deps.fetchPrState ?? defaultFetchPrState;
		this.fetchPrSnapshot = deps.fetchPrSnapshot;
		// When a caller overrides fetchPrState without fetchPrSnapshot (e.g. unit tests),
		// avoid calling real GraphQL so tests stay isolated.
		this.useDefaultSnapshot = deps.fetchPrSnapshot === undefined && deps.fetchPrState === undefined;
		this.fetchEventDetail =
			deps.fetchEventDetail ??
			(deps.spawnListener === undefined ? defaultFetchEventDetail : async () => undefined);
		this.lookupPrUrl = deps.lookupPrUrl ?? defaultLookupPrUrl;
		this.now = deps.now ?? Date.now;
	}

	/** Currently watched pull requests, in subscription order. */
	list(): WatchedPrInfo[] {
		return [...this.active.values()].map((watch) => ({
			pr: watch.pr,
			ghUser: watch.ghUser,
			events: [...watch.events],
			timeout: watch.timeout,
			startedAt: watch.startedAt,
			attached: watch.attached,
			snapshot: watch.snapshot,
		}));
	}

	isWatching(prUrl: string): boolean {
		return this.active.has(canonicalKey(prUrl));
	}

	/**
	 * Record an agent-initiated PR mutation from this session so its webhook
	 * echo is suppressed instead of looping.
	 *
	 * Pass `{ toolCallId, pending: true }` on `tool_call` so echoes arriving
	 * before a chained bash command finishes are still matched; then call
	 * `settleAgentActions(toolCallId, succeeded)` on `tool_result` / `tool_execution_end`.
	 */
	recordAgentAction(
		kind: PrAgentActionKind,
		prNumber?: number,
		opts?: { toolCallId?: string; pending?: boolean },
	): void {
		const timestamp = this.now();
		this.pruneRecentActions(timestamp);
		this.recentActions.push({
			kind,
			prNumber,
			at: timestamp,
			toolCallId: opts?.toolCallId,
			pending: opts?.pending ?? false,
		});
	}

	/**
	 * Finalize pending actions recorded for `toolCallId`: on success, start
	 * their post-completion TTL window; on failure/abort, discard unconsumed ones.
	 */
	settleAgentActions(toolCallId: string, succeeded: boolean): void {
		const timestamp = this.now();
		for (let i = this.recentActions.length - 1; i >= 0; i--) {
			const entry = this.recentActions[i];
			if (entry.toolCallId !== toolCallId) continue;
			if (!succeeded) {
				this.recentActions.splice(i, 1);
			} else {
				entry.pending = false;
				entry.at = timestamp;
				entry.toolCallId = undefined;
			}
		}
		this.pruneRecentActions(timestamp);
	}

	private pruneRecentActions(nowMs: number): void {
		for (let i = this.recentActions.length - 1; i >= 0; i--) {
			const entry = this.recentActions[i];
			if (!entry.pending && nowMs - entry.at > SELF_ACTION_TTL_MS) {
				this.recentActions.splice(i, 1);
			}
		}
	}

	private consumeAgentAction(kind: PrAgentActionKind, prNumber: number): boolean {
		const timestamp = this.now();
		this.pruneRecentActions(timestamp);
		const index = this.recentActions.findIndex(
			(entry) => entry.kind === kind && (entry.prNumber === undefined || entry.prNumber === prNumber),
		);
		if (index < 0) return false;
		this.recentActions.splice(index, 1);
		return true;
	}

	/**
	 * Whether `author` is a confirmed non-bot actor matching the watch's
	 * authenticated `gh` user (when configured). Unknown authorship never matches.
	 */
	private isConfirmedSelfAuthor(watch: ActiveWatch, author: string | undefined): boolean {
		if (!author || isBotAuthor(author)) return false;
		if (watch.ghUser && author.toLowerCase() !== watch.ghUser.toLowerCase()) return false;
		return true;
	}

	/** Resolve a branch's or PR number's canonical URL using `gh pr view`. */
	async resolvePr(cwd: string, selector: string | undefined, config: PrWatchConfig): Promise<PullRequestRef | null> {
		if (selector) {
			const direct = parsePullRequestUrl(selector);
			if (direct) return direct;
		}
		const ghUser = resolveGhUser(config);
		let env: NodeJS.ProcessEnv = { ...process.env };
		if (ghUser) {
			try {
				const token = await this.resolveToken(ghUser);
				env = { ...process.env, GH_TOKEN: token };
			} catch {
				// Fall back to default gh auth for lookup.
			}
		}
		const cleanedSelector = selector?.replace(/^#/, "");
		const resolved = await this.lookupPrUrl(cwd, cleanedSelector || undefined, env);
		if (resolved || !ghUser) return resolved;
		return this.lookupPrUrl(cwd, cleanedSelector || undefined, { ...process.env });
	}

	/** Look up an open PR for the current branch when `cwd` is inside a git repo. */
	async lookupBranchPr(cwd: string, config: PrWatchConfig): Promise<PullRequestRef | null> {
		if (!findMainRepoRoot(cwd)) return null;
		return this.resolvePr(cwd, undefined, config);
	}

	/** Fetch a rich snapshot for `pr`, falling back to REST state if GraphQL is unavailable. */
	private async getPrSnapshot(
		pr: PullRequestRef,
		env: NodeJS.ProcessEnv,
		fallbackApiUrl?: string,
	): Promise<PullRequestSnapshot | undefined> {
		if (this.fetchPrSnapshot) {
			const snapshot = await this.fetchPrSnapshot(pr, env);
			if (snapshot) return snapshot;
		} else if (this.useDefaultSnapshot) {
			const snapshot = await defaultFetchPrSnapshot(pr, env);
			if (snapshot) return snapshot;
		}
		const apiUrl = fallbackApiUrl ?? `https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`;
		return this.fetchPrState(apiUrl, env);
	}

	/**
	 * Check whether `pr` is still open before restoring a watch across reload/resume.
	 * Returns false only when GitHub explicitly reports it merged or closed.
	 */
	async checkPrOpen(pr: PullRequestRef, config: PrWatchConfig): Promise<boolean> {
		const ghUser = resolveGhUser(config, pr.owner);
		let env: NodeJS.ProcessEnv = { ...process.env };
		if (ghUser) {
			try {
				const token = await this.resolveToken(ghUser);
				env = { ...process.env, GH_TOKEN: token };
			} catch {
				// Fall back to default gh auth for the state check.
			}
		}
		const state = await this.getPrSnapshot(pr, env);
		if (!state) return true;
		if (state.merged || state.state?.toLowerCase() === "closed") return false;
		return true;
	}

	/**
	 * Start watching `pr` using `gh event listen --follow`.
	 * Returns `"already-watching"` if this PR is already subscribed.
	 */
	watch(pr: PullRequestRef, config: PrWatchConfig): "started" | "already-watching" {
		const key = canonicalKey(pr.url);
		if (this.active.has(key)) return "already-watching";

		const ghUser = resolveGhUser(config, pr.owner);
		const watch: ActiveWatch = {
			key,
			pr,
			ghUser,
			listenTokenFile: resolveListenTokenFile(config, ghUser),
			events: [...config.events],
			timeout: config.timeout,
			debounceMs: config.debounceMs,
			wakeOnPassingChecks: config.wakeOnPassingChecks,
			reviewCheckIntervalMs: config.reviewCheckIntervalMs,
			reviewCheckMaxAttempts: config.reviewCheckMaxAttempts,
			startedAt: this.now(),
			attached: false,
			cancelled: false,
			terminal: false,
			child: null,
			env: { ...process.env },
			stdoutBuffer: "",
			stderrLines: [],
			seenIds: new Set(),
			pendingEvents: [],
			flushTimer: null,
			snapshot: undefined,
			reviewMonitorTimer: null,
			reviewMonitorAttempts: 0,
			reviewMonitorSawRunning: false,
			reviewMonitorSawUnapproved: false,
			reviewMonitorExpectSoon: false,
			reviewCycle: 0,
			reviewSubmittedHeads: new Set(),
			cleanReviewAnnouncedHeads: new Set(),
		};

		this.active.set(key, watch);
		this.callbacks.onChange?.();
		void this.startProcess(watch);
		return "started";
	}

	/**
	 * Stop watching a PR by canonical URL, `owner/repo#number`, `#number`, or
	 * bare number (when unambiguous). Returns the stopped PR, or null if none matched.
	 */
	unwatch(target: string): PullRequestRef | null {
		const trimmed = target.trim();
		const byUrl = parsePullRequestUrl(trimmed);
		if (byUrl) {
			return this.cancelWatch(canonicalKey(byUrl.url));
		}

		const lowered = trimmed.toLowerCase();
		const numberMatch = trimmed.match(/^#?(\d+)$/);
		const matches: ActiveWatch[] = [];
		for (const watch of this.active.values()) {
			if (watch.pr.short.toLowerCase() === lowered) {
				matches.push(watch);
			} else if (numberMatch && watch.pr.number === Number.parseInt(numberMatch[1], 10)) {
				matches.push(watch);
			}
		}
		if (matches.length === 1) {
			return this.cancelWatch(matches[0].key);
		}
		return null;
	}

	/** Stop every active subscription and clear timers. Returns stopped PRs. */
	stopAll(): PullRequestRef[] {
		this.generation++;
		this.recentActions.length = 0;
		const stopped: PullRequestRef[] = [];
		for (const key of [...this.active.keys()]) {
			const pr = this.cancelWatch(key, false);
			if (pr) stopped.push(pr);
		}
		if (stopped.length > 0) this.callbacks.onChange?.();
		return stopped;
	}

	private cancelWatch(key: string, notifyChange = true): PullRequestRef | null {
		const watch = this.active.get(key);
		if (!watch) return null;
		watch.cancelled = true;
		if (watch.flushTimer) {
			clearTimeout(watch.flushTimer);
			watch.flushTimer = null;
		}
		this.stopReviewMonitor(watch);
		watch.pendingEvents.length = 0;
		this.active.delete(key);
		this.terminateChild(watch);
		if (notifyChange) this.callbacks.onChange?.();
		return watch.pr;
	}

	private stopReviewMonitor(watch: ActiveWatch): void {
		if (watch.reviewMonitorTimer) {
			clearTimeout(watch.reviewMonitorTimer);
			watch.reviewMonitorTimer = null;
		}
		watch.reviewMonitorAttempts = 0;
		watch.reviewMonitorExpectSoon = false;
	}

	private armReviewMonitor(watch: ActiveWatch, opts: { sawRunning?: boolean; expectSoon?: boolean } = {}): void {
		if (watch.cancelled || watch.terminal) return;
		if (watch.reviewCheckIntervalMs <= 0 || watch.reviewCheckMaxAttempts <= 0) return;
		if (opts.sawRunning) watch.reviewMonitorSawRunning = true;
		if (opts.expectSoon) watch.reviewMonitorExpectSoon = true;
		if (watch.reviewMonitorTimer) return;

		const scheduleNext = () => {
			if (watch.cancelled || watch.terminal) return;
			if (watch.reviewMonitorAttempts >= watch.reviewCheckMaxAttempts) {
				this.stopReviewMonitor(watch);
				return;
			}
			watch.reviewMonitorTimer = setTimeout(() => {
				watch.reviewMonitorTimer = null;
				void this.runReviewMonitorTick(watch, scheduleNext);
			}, watch.reviewCheckIntervalMs);
			watch.reviewMonitorTimer.unref?.();
		};

		scheduleNext();
	}

	private async runReviewMonitorTick(watch: ActiveWatch, scheduleNext: () => void): Promise<void> {
		const gen = this.generation;
		const cycle = watch.reviewCycle;
		if (watch.cancelled || watch.terminal || this.active.get(watch.key) !== watch) return;
		watch.reviewMonitorAttempts++;

		const snapshot = await this.getPrSnapshot(watch.pr, watch.env);
		if (
			watch.cancelled ||
			watch.terminal ||
			this.generation !== gen ||
			watch.reviewCycle !== cycle ||
			this.active.get(watch.key) !== watch
		) {
			return;
		}
		if (!snapshot) {
			scheduleNext();
			return;
		}

		watch.snapshot = snapshot;
		this.callbacks.onChange?.();

		if (snapshot.merged || snapshot.state?.toLowerCase() === "closed") {
			this.stopReviewMonitor(watch);
			return;
		}

		if (snapshot.reviewInProgress) {
			watch.reviewMonitorSawRunning = true;
			scheduleNext();
			return;
		}

		const headKey = snapshot.headRefOid ?? "__head__";
		// For reaction-only approvals (without a head-pinned structured bot comment),
		// require that we observed either the review running OR an unapproved baseline
		// on this head (a false -> true transition), so a leftover thumbs-up from an
		// earlier commit cannot falsely approve a newly pushed head while fast bots
		// that finish between probes still wake the session.
		const freshApproval =
			snapshot.botApprovedClean &&
			(snapshot.botCommentApprovedClean === true ||
				watch.reviewMonitorSawRunning ||
				watch.reviewMonitorSawUnapproved);
		if (
			freshApproval &&
			!watch.reviewSubmittedHeads.has(headKey) &&
			!watch.cleanReviewAnnouncedHeads.has(headKey)
		) {
			watch.cleanReviewAnnouncedHeads.add(headKey);
			watch.reviewMonitorSawRunning = false;
			watch.reviewMonitorSawUnapproved = false;
			this.stopReviewMonitor(watch);
			this.callbacks.onReviewCompletedClean?.(watch.pr, snapshot);
			return;
		}
		if (!snapshot.botApprovedClean) {
			watch.reviewMonitorSawUnapproved = true;
		}

		// If we probed optimistically (e.g. after gh pr ready or push) and no review bot
		// showed up after MAX_IDLE_PROBES checks, stop checking completely.
		if (!watch.reviewMonitorSawRunning && watch.reviewMonitorAttempts >= MAX_IDLE_PROBES) {
			this.stopReviewMonitor(watch);
			return;
		}

		if (watch.reviewMonitorSawRunning && !snapshot.reviewInProgress) {
			// Review finished without clean approval (e.g. findings already delivered via review.submitted).
			watch.reviewMonitorSawRunning = false;
			this.stopReviewMonitor(watch);
			return;
		}

		scheduleNext();
	}

	private async refreshSnapshotQuietly(watch: ActiveWatch, opts: { expectReviewSoon?: boolean } = {}): Promise<void> {
		const gen = this.generation;
		const cycle = watch.reviewCycle;
		if (watch.cancelled || watch.terminal) return;
		const snapshot = await this.getPrSnapshot(watch.pr, watch.env);
		if (
			watch.cancelled ||
			watch.terminal ||
			this.generation !== gen ||
			watch.reviewCycle !== cycle ||
			this.active.get(watch.key) !== watch
		) {
			return;
		}
		if (!snapshot) return;

		watch.snapshot = snapshot;
		this.callbacks.onChange?.();

		if (snapshot.merged || snapshot.state?.toLowerCase() === "closed") {
			return;
		}
		if (!snapshot.botApprovedClean) {
			watch.reviewMonitorSawUnapproved = true;
		}
		if (snapshot.reviewInProgress) {
			this.armReviewMonitor(watch, { sawRunning: true });
		} else if (opts.expectReviewSoon && !snapshot.draft && !snapshot.botCommentApprovedClean) {
			this.armReviewMonitor(watch, { expectSoon: true });
		}
	}

	private terminateChild(watch: ActiveWatch): void {
		const child = watch.child;
		watch.child = null;
		if (!child) return;
		try {
			child.kill("SIGTERM");
		} catch {
			// Process may have already exited.
		}
	}

	private async startProcess(watch: ActiveWatch): Promise<void> {
		let env: NodeJS.ProcessEnv = { ...process.env };
		if (watch.ghUser) {
			try {
				const token = await this.resolveToken(watch.ghUser);
				if (watch.cancelled || this.active.get(watch.key) !== watch) return;
				env = { ...process.env, GH_TOKEN: token };
			} catch (error) {
				if (watch.cancelled || this.active.get(watch.key) !== watch) return;
				this.active.delete(watch.key);
				this.callbacks.onChange?.();
				const message = error instanceof Error ? error.message : String(error);
				this.callbacks.onError?.(watch.pr, message, { noAccess: isNoAccessError(message), attached: false });
				return;
			}
		}

		if (watch.cancelled || this.active.get(watch.key) !== watch) return;
		watch.env = env;

		// Only the listener switches tokens: event detail and snapshot fetches keep
		// the account's own token in `watch.env`.
		let listenEnv = env;
		if (watch.listenTokenFile) {
			try {
				const token = await this.readListenToken(watch.listenTokenFile);
				if (watch.cancelled || this.active.get(watch.key) !== watch) return;
				if (token) listenEnv = { ...env, GH_TOKEN: token };
			} catch (error) {
				if (watch.cancelled || this.active.get(watch.key) !== watch) return;
				this.active.delete(watch.key);
				this.callbacks.onChange?.();
				const message = error instanceof Error ? error.message : String(error);
				this.callbacks.onError?.(watch.pr, `Could not read listen token file ${watch.listenTokenFile}: ${message}`, {
					noAccess: false,
					attached: false,
				});
				return;
			}
		}

		const args = buildListenArgs(watch.pr, watch.events, watch.timeout);
		let child: ListenerProcess;
		try {
			child = this.spawnListener(args, listenEnv);
		} catch (error) {
			this.active.delete(watch.key);
			this.callbacks.onChange?.();
			const message = error instanceof Error ? error.message : String(error);
			this.callbacks.onError?.(watch.pr, `Failed to start gh event listen: ${message}`, {
				noAccess: isNoAccessError(message),
				attached: false,
			});
			return;
		}

		watch.child = child;
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");

		// Fetch initial snapshot for the footer state badge without blocking stream startup.
		// Arm optimistic review checks for newly watched ready PRs so reaction-only bots
		// that add 👀 shortly after creation/attach are still detected.
		void this.refreshSnapshotQuietly(watch, { expectReviewSoon: true });

		child.stdout?.on("data", (chunk: string | Buffer) => {
			if (watch.cancelled || watch.terminal) return;
			watch.attached = true;
			watch.stdoutBuffer += typeof chunk === "string" ? chunk : chunk.toString("utf8");
			this.drainStdoutLines(watch);
		});

		child.stderr?.on("data", (chunk: string | Buffer) => {
			if (watch.cancelled || watch.terminal) return;
			const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
			for (const rawLine of text.split(/\r?\n/)) {
				const line = rawLine.trim();
				if (!line) continue;
				if (/listen|attach|subscrib/i.test(line)) watch.attached = true;
				watch.stderrLines.push(line);
				if (watch.stderrLines.length > MAX_STDERR_LINES) watch.stderrLines.shift();
			}
		});

		child.on("error", (error: Error) => {
			if (watch.cancelled || watch.terminal) return;
			watch.terminal = true;
			if (watch.flushTimer) {
				clearTimeout(watch.flushTimer);
				watch.flushTimer = null;
			}
			this.stopReviewMonitor(watch);
			if (this.active.get(watch.key) === watch) {
				this.active.delete(watch.key);
				this.callbacks.onChange?.();
			}
			watch.child = null;
			const message = `gh event listen failed: ${error.message}`;
			this.callbacks.onError?.(watch.pr, message, {
				noAccess: isNoAccessError(message),
				attached: watch.attached,
			});
		});

		child.on("close", (code: number | null, signal: NodeJS.Signals | null) => {
			watch.child = null;
			this.stopReviewMonitor(watch);
			if (watch.cancelled || watch.terminal) return;
			if (watch.stdoutBuffer.trim()) {
				watch.stdoutBuffer += "\n";
				this.drainStdoutLines(watch);
			}
			if (watch.pendingEvents.length > 0) {
				void this.flushPending(watch);
			}
			if (this.active.get(watch.key) === watch) {
				this.active.delete(watch.key);
				this.callbacks.onChange?.();
			}
			if (code === GH_EVENT_TIMEOUT_EXIT_CODE) {
				this.callbacks.onTimeout?.(watch.pr, watch.timeout);
			} else if (code === 0) {
				this.callbacks.onEnded?.(watch.pr);
			} else {
				const message = summarizeStderr(watch.stderrLines, code, signal);
				this.callbacks.onError?.(watch.pr, message, {
					noAccess: isNoAccessError(message),
					attached: watch.attached,
				});
			}
		});
	}

	private drainStdoutLines(watch: ActiveWatch): void {
		let newlineIndex: number;
		while ((newlineIndex = watch.stdoutBuffer.indexOf("\n")) !== -1) {
			const line = watch.stdoutBuffer.slice(0, newlineIndex);
			watch.stdoutBuffer = watch.stdoutBuffer.slice(newlineIndex + 1);
			const event = parseCloudEventLine(line);
			if (!event) continue;
			this.handleEvent(watch, event);
		}
	}

	private handleEvent(watch: ActiveWatch, event: PullRequestEvent): void {
		if (event.id) {
			if (watch.seenIds.has(event.id)) return;
			watch.seenIds.add(event.id);
			if (watch.seenIds.size > MAX_SEEN_EVENT_IDS) {
				const oldest = watch.seenIds.values().next().value;
				if (oldest !== undefined) watch.seenIds.delete(oldest);
			}
		}

		if (event.type === EVENT_HEAD_CHANGED) {
			// New commits pushed: bump reviewCycle to invalidate any in-flight snapshot
			// fetch from the previous head and start a fresh review monitor cycle.
			watch.reviewCycle++;
			watch.reviewMonitorSawRunning = false;
			watch.reviewMonitorSawUnapproved = false;
			this.stopReviewMonitor(watch);
			void this.refreshSnapshotQuietly(watch, { expectReviewSoon: true });
			return;
		}

		if (!shouldWakeForEvent(event, { wakeOnPassingChecks: watch.wakeOnPassingChecks })) {
			void this.refreshSnapshotQuietly(watch);
			this.callbacks.onQuietEvent?.(watch.pr, event);
			return;
		}

		watch.pendingEvents.push(event);
		if (watch.debounceMs === 0) {
			void this.flushPending(watch);
			return;
		}
		if (!watch.flushTimer) {
			watch.flushTimer = setTimeout(() => {
				watch.flushTimer = null;
				void this.flushPending(watch);
			}, watch.debounceMs);
			watch.flushTimer.unref?.();
		}
	}

	private async flushPending(watch: ActiveWatch): Promise<void> {
		if (watch.flushTimer) {
			clearTimeout(watch.flushTimer);
			watch.flushTimer = null;
		}
		const gen = this.generation;
		const cycle = watch.reviewCycle;
		if (watch.cancelled || watch.pendingEvents.length === 0) return;

		const rawBatch = watch.pendingEvents.splice(0, watch.pendingEvents.length);
		const stateEvent = [...rawBatch].reverse().find((event) => event.type === EVENT_STATE_CHANGED);

		// Pre-fetch event payloads and refresh PR snapshot in parallel so the model
		// receives full details without follow-up `gh api` tool calls.
		const [details, prState] = await Promise.all([
			Promise.all(rawBatch.map((event) => this.fetchEventDetail(event, watch.env).catch(() => undefined))),
			this.getPrSnapshot(watch.pr, watch.env, stateEvent?.apiUrl).catch(() => undefined),
		]);
		if (watch.cancelled || this.generation !== gen) return;

		const sameCycle = watch.reviewCycle === cycle;
		if (prState && sameCycle) {
			watch.snapshot = prState;
			this.callbacks.onChange?.();
		}

		let stoppedReason: string | undefined;
		const isClosedOrMerged = Boolean(prState && (prState.merged || prState.state?.toLowerCase() === "closed"));
		if (stateEvent && isClosedOrMerged) {
			watch.terminal = true;
			this.stopReviewMonitor(watch);
			if (this.active.get(watch.key) === watch) {
				this.active.delete(watch.key);
				this.callbacks.onChange?.();
			}
			this.terminateChild(watch);
			stoppedReason = prState?.merged
				? "Pull request merged — stopped watching automatically."
				: "Pull request closed — stopped watching automatically.";
		}

		const wakeBatch: PullRequestEvent[] = [];
		let sawReviewRunning = Boolean(sameCycle && prState?.reviewInProgress);
		let expectReviewSoon = false;

		for (let i = 0; i < rawBatch.length; i++) {
			const event: PullRequestEvent = details[i] ? { ...rawBatch[i], detail: details[i] } : rawBatch[i];

			if (event.type === EVENT_COMMENT_CREATED) {
				if (isReviewRunningPlaceholder(event.detail)) {
					if (sameCycle) sawReviewRunning = true;
					this.callbacks.onQuietEvent?.(watch.pr, event, "automated review running");
					continue;
				}
				const author = event.detail?.kind === "comment" ? event.detail.author : undefined;
				if (this.isConfirmedSelfAuthor(watch, author) && this.consumeAgentAction("comment", watch.pr.number)) {
					continue;
				}
			} else if (event.type === EVENT_REVIEW_SUBMITTED) {
				const author = event.detail?.kind === "review" ? event.detail.author : undefined;
				if (this.isConfirmedSelfAuthor(watch, author) && this.consumeAgentAction("review", watch.pr.number)) {
					continue;
				}
				// Only an automated reviewer's submission for the active review cycle's head
				// concludes the bot-review monitor; unrelated human reviews or flushes from a
				// superseded review cycle must not stop the new head's monitor.
				if (isBotAuthor(author)) {
					const reviewedCommit = event.detail?.kind === "review" ? event.detail.commitId : undefined;
					const currentHead = sameCycle ? prState?.headRefOid : watch.snapshot?.headRefOid;
					const targetCommit = reviewedCommit ?? (sameCycle ? prState?.headRefOid : undefined);
					if (targetCommit) watch.reviewSubmittedHeads.add(targetCommit);
					if (sameCycle && (!currentHead || !reviewedCommit || reviewedCommit === currentHead)) {
						watch.reviewMonitorSawRunning = false;
						this.stopReviewMonitor(watch);
					}
				}
			} else if (event.type === EVENT_STATE_CHANGED) {
				if (!isClosedOrMerged && this.consumeAgentAction("state", watch.pr.number)) {
					if (sameCycle && prState && !prState.draft) expectReviewSoon = true;
					continue;
				}
				if (!isClosedOrMerged && sameCycle && prState && !prState.draft) {
					expectReviewSoon = true;
				}
			}

			wakeBatch.push(event);
		}

		if (!isClosedOrMerged && sameCycle) {
			if (sawReviewRunning) {
				this.armReviewMonitor(watch, { sawRunning: true });
			} else if (expectReviewSoon) {
				this.armReviewMonitor(watch, { expectSoon: true });
			}
		}

		if (watch.cancelled || this.generation !== gen) return;
		if (wakeBatch.length === 0) return;

		this.callbacks.onEventBatch(watch.pr, wakeBatch, { prState, stoppedReason });
	}
}
