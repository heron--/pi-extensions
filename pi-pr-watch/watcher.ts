/**
 * Process manager for live `gh event listen --follow` subscriptions.
 *
 * All external `gh` invocations are injectable so tests can drive full
 * subscription lifecycles, deduplication, debouncing, timeouts, and errors
 * without spawning real network processes.
 */

import { execFile, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";
import type { Readable } from "node:stream";
import { findMainRepoRoot, resolveGhUser, type PrWatchConfig } from "./config.ts";
import {
	EVENT_STATE_CHANGED,
	isNoAccessError,
	parseCloudEventLine,
	parsePullRequestUrl,
	shouldWakeForEvent,
	type PullRequestEvent,
	type PullRequestRef,
	type PullRequestStateSummary,
} from "./events.ts";

/** Exit status `gh event listen` returns when `--timeout` expires before stopping. */
export const GH_EVENT_TIMEOUT_EXIT_CODE = 8;

const GH_HELPER_TIMEOUT_MS = 5_000;
const MAX_SEEN_EVENT_IDS = 500;
const MAX_STDERR_LINES = 8;

export interface ListenerProcess extends EventEmitter {
	stdout: Readable | null;
	stderr: Readable | null;
	kill(signal?: NodeJS.Signals | number): boolean;
	unref?(): void;
}

export type SpawnListener = (args: string[], env: NodeJS.ProcessEnv) => ListenerProcess;
export type ResolveToken = (ghUser: string) => Promise<string>;
export type FetchPrState = (apiUrl: string, env: NodeJS.ProcessEnv) => Promise<PullRequestStateSummary | undefined>;
export type LookupPrUrl = (cwd: string, selector: string | undefined, env: NodeJS.ProcessEnv) => Promise<PullRequestRef | null>;

export interface WatcherDeps {
	spawnListener?: SpawnListener;
	resolveToken?: ResolveToken;
	fetchPrState?: FetchPrState;
	lookupPrUrl?: LookupPrUrl;
	now?: () => number;
}

export interface EventBatchMeta {
	prState?: PullRequestStateSummary;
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
	onQuietEvent?(pr: PullRequestRef, event: PullRequestEvent): void;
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
}

interface ActiveWatch {
	key: string;
	pr: PullRequestRef;
	ghUser?: string;
	events: string[];
	timeout: string;
	debounceMs: number;
	wakeOnPassingChecks: boolean;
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

function defaultFetchPrState(apiUrl: string, env: NodeJS.ProcessEnv): Promise<PullRequestStateSummary | undefined> {
	return new Promise((resolvePromise) => {
		execFile(
			"gh",
			["api", apiUrl],
			{ env, timeout: GH_HELPER_TIMEOUT_MS },
			(error, stdout) => {
				if (error) return resolvePromise(undefined);
				try {
					const parsed = JSON.parse(stdout) as { state?: unknown; merged?: unknown; draft?: unknown };
					resolvePromise({
						state: typeof parsed.state === "string" ? parsed.state : undefined,
						merged: typeof parsed.merged === "boolean" ? parsed.merged : undefined,
						draft: typeof parsed.draft === "boolean" ? parsed.draft : undefined,
					});
				} catch {
					resolvePromise(undefined);
				}
			},
		);
	});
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
				// Automatic branch lookup (no explicit selector) skips closed/merged PRs.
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
	private readonly callbacks: WatcherCallbacks;
	private readonly spawnListener: SpawnListener;
	private readonly resolveToken: ResolveToken;
	private readonly fetchPrState: FetchPrState;
	private readonly lookupPrUrl: LookupPrUrl;
	private readonly now: () => number;
	/** Incremented on stopAll() so in-flight async flushes cannot deliver after cleanup. */
	private generation = 0;

	constructor(callbacks: WatcherCallbacks, deps: WatcherDeps = {}) {
		this.callbacks = callbacks;
		this.spawnListener = deps.spawnListener ?? defaultSpawnListener;
		this.resolveToken = deps.resolveToken ?? defaultResolveToken;
		this.fetchPrState = deps.fetchPrState ?? defaultFetchPrState;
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
		}));
	}

	isWatching(prUrl: string): boolean {
		return this.active.has(canonicalKey(prUrl));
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
		// Retry with default gh auth if the configured ghUser didn't own this repo.
		return this.lookupPrUrl(cwd, cleanedSelector || undefined, { ...process.env });
	}

	/** Look up an open PR for the current branch when `cwd` is inside a git repo. */
	async lookupBranchPr(cwd: string, config: PrWatchConfig): Promise<PullRequestRef | null> {
		if (!findMainRepoRoot(cwd)) return null;
		return this.resolvePr(cwd, undefined, config);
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
		const apiUrl = `https://api.github.com/repos/${pr.owner}/${pr.repo}/pulls/${pr.number}`;
		const state = await this.fetchPrState(apiUrl, env);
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
			events: [...config.events],
			timeout: config.timeout,
			debounceMs: config.debounceMs,
			wakeOnPassingChecks: config.wakeOnPassingChecks,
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
		watch.pendingEvents.length = 0;
		this.active.delete(key);
		this.terminateChild(watch);
		if (notifyChange) this.callbacks.onChange?.();
		return watch.pr;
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

		const args = buildListenArgs(watch.pr, watch.events, watch.timeout);
		let child: ListenerProcess;
		try {
			child = this.spawnListener(args, env);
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

		if (!shouldWakeForEvent(event, { wakeOnPassingChecks: watch.wakeOnPassingChecks })) {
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
		if (watch.cancelled || watch.pendingEvents.length === 0) return;

		const batch = watch.pendingEvents.splice(0, watch.pendingEvents.length);
		const stateEvent = [...batch].reverse().find((event) => event.type === EVENT_STATE_CHANGED);
		let prState: PullRequestStateSummary | undefined;
		let stoppedReason: string | undefined;

		if (stateEvent?.apiUrl) {
			prState = await this.fetchPrState(stateEvent.apiUrl, watch.env);
			if (watch.cancelled || this.generation !== gen) return;
			if (prState && (prState.merged || prState.state?.toLowerCase() === "closed")) {
				watch.terminal = true;
				if (this.active.get(watch.key) === watch) {
					this.active.delete(watch.key);
					this.callbacks.onChange?.();
				}
				this.terminateChild(watch);
				stoppedReason = prState.merged
					? "Pull request merged — stopped watching automatically."
					: "Pull request closed — stopped watching automatically.";
			}
		}

		if (watch.cancelled || this.generation !== gen) return;
		this.callbacks.onEventBatch(watch.pr, batch, { prState, stoppedReason });
	}
}
