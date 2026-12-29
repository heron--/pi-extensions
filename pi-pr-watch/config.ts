/**
 * Configuration and scope matching for pi-pr-watch.
 *
 * Settings live in `<agent dir>/pi-pr-watch/config.json`, keeping user-specific
 * repo owners, filesystem paths, and `gh` account names outside the repo checkout.
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

export const DEFAULT_AUTO_WATCH = true;
export const DEFAULT_TIMEOUT = "4h";
export const DEFAULT_WAKE_ON_PASSING_CHECKS = false;
export const DEFAULT_DEBOUNCE_MS = 1_500;
export const DEFAULT_REVIEW_CHECK_INTERVAL_MS = 30_000;
export const DEFAULT_REVIEW_CHECK_MAX_ATTEMPTS = 10;

export const DEFAULT_EVENTS = [
	"com.github.pull_request.review.submitted.v1",
	"com.github.pull_request.comment.created.v1",
	"com.github.pull_request.state.changed.v1",
	"com.github.pull_request.head.changed.v1",
	"com.github.pull_request.merge_conflict.v1",
	"com.github.pull_request.check_suite.status.changed.v1",
] as const;

const DURATION_PATTERN = /^(?:\d+|\d+(?:\.\d+)?(?:ns|us|µs|ms|s|m|h))+$/;

export interface PrWatchConfig {
	autoWatch: boolean;
	/** Allowed GitHub repo owners for auto-watch (lowercased). Empty means any owner. */
	owners: string[];
	/** Allowed filesystem roots for auto-watch (expanded). Empty means any path. */
	paths: string[];
	/** Default `gh` account name to obtain GH_TOKEN from via `gh auth token --user`. */
	ghUser?: string;
	/** Per-owner `gh` account overrides (keys lowercased). */
	ghUsers: Record<string, string>;
	/**
	 * Per-account files holding the token `gh event listen` uses instead of the
	 * account's `gh auth token` (keys lowercased, paths expanded). Other `gh`
	 * calls keep the account's own token.
	 */
	listenTokenFiles: Record<string, string>;
	/** CloudEvent types subscribed via `gh event listen --event`. */
	events: string[];
	/** Duration passed to `gh event listen --timeout`, or empty string to omit `--timeout`. */
	timeout: string;
	/** Whether passing, neutral, or skipped check_suite events trigger a turn. */
	wakeOnPassingChecks: boolean;
	/** Coalesce events arriving within this window (ms) into one message. */
	debounceMs: number;
	/** Interval (ms) between bounded state checks while a bot review is actively running. 0 disables. */
	reviewCheckIntervalMs: number;
	/** Maximum bounded checks per in-progress review before stopping. */
	reviewCheckMaxAttempts: number;
}

export function defaultConfig(): PrWatchConfig {
	return {
		autoWatch: DEFAULT_AUTO_WATCH,
		owners: [],
		paths: [],
		ghUser: undefined,
		ghUsers: {},
		listenTokenFiles: {},
		events: [...DEFAULT_EVENTS],
		timeout: DEFAULT_TIMEOUT,
		wakeOnPassingChecks: DEFAULT_WAKE_ON_PASSING_CHECKS,
		debounceMs: DEFAULT_DEBOUNCE_MS,
		reviewCheckIntervalMs: DEFAULT_REVIEW_CHECK_INTERVAL_MS,
		reviewCheckMaxAttempts: DEFAULT_REVIEW_CHECK_MAX_ATTEMPTS,
	};
}

export function configPath(): string {
	return join(getAgentDir(), "pi-pr-watch", "config.json");
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function expandHome(input: string, home: string = homedir()): string {
	if (input === "~") return home;
	if (input.startsWith("~/")) return join(home, input.slice(2));
	return input;
}

export function isValidDuration(value: string): boolean {
	return DURATION_PATTERN.test(value.trim());
}

function stringList(value: unknown, field: string, problems: string[]): string[] | undefined {
	if (value === undefined) return undefined;
	if (!Array.isArray(value) || !value.every((entry) => typeof entry === "string" && entry.trim().length > 0)) {
		problems.push(`"${field}" must be a list of non-empty strings`);
		return undefined;
	}
	return value.map((entry) => entry.trim());
}

/** Parse and validate raw JSON data into a normalized config plus any warnings. */
export function parsePrWatchConfig(raw: unknown, home: string = homedir()): { config: PrWatchConfig; problems: string[] } {
	const config = defaultConfig();
	const problems: string[] = [];
	if (!isRecord(raw)) {
		problems.push("expected a JSON object");
		return { config, problems };
	}

	if (raw.autoWatch !== undefined) {
		if (typeof raw.autoWatch === "boolean") config.autoWatch = raw.autoWatch;
		else problems.push('"autoWatch" must be a boolean');
	}

	const owners = stringList(raw.owners, "owners", problems);
	if (owners) config.owners = [...new Set(owners.map((owner) => owner.toLowerCase()))];

	const paths = stringList(raw.paths, "paths", problems);
	if (paths) config.paths = [...new Set(paths.map((entry) => resolve(expandHome(entry, home))))];

	if (raw.ghUser !== undefined) {
		if (typeof raw.ghUser === "string" && raw.ghUser.trim().length > 0) config.ghUser = raw.ghUser.trim();
		else problems.push('"ghUser" must be a non-empty string');
	}

	if (raw.ghUsers !== undefined) {
		if (!isRecord(raw.ghUsers)) {
			problems.push('"ghUsers" must be an object mapping owner names to gh account names');
		} else {
			for (const [owner, user] of Object.entries(raw.ghUsers)) {
				if (owner.trim() && typeof user === "string" && user.trim()) {
					config.ghUsers[owner.trim().toLowerCase()] = user.trim();
				} else {
					problems.push(`"ghUsers.${owner}" must be a non-empty string`);
				}
			}
		}
	}

	if (raw.listenTokenFiles !== undefined) {
		if (!isRecord(raw.listenTokenFiles)) {
			problems.push('"listenTokenFiles" must be an object mapping gh account names to token file paths');
		} else {
			for (const [account, path] of Object.entries(raw.listenTokenFiles)) {
				if (account.trim() && typeof path === "string" && path.trim()) {
					config.listenTokenFiles[account.trim().toLowerCase()] = resolve(expandHome(path.trim(), home));
				} else {
					problems.push(`"listenTokenFiles.${account}" must be a non-empty string`);
				}
			}
		}
	}

	const events = stringList(raw.events, "events", problems);
	if (events && events.length > 0) config.events = [...new Set(events)];
	else if (events && events.length === 0) problems.push('"events" must list at least one event type');

	if (raw.timeout !== undefined) {
		if (typeof raw.timeout === "string" && (raw.timeout.trim() === "" || isValidDuration(raw.timeout))) {
			config.timeout = raw.timeout.trim();
		} else {
			problems.push('"timeout" must be a valid gh duration such as "30m" or "4h" (or "" to disable)');
		}
	}

	if (raw.wakeOnPassingChecks !== undefined) {
		if (typeof raw.wakeOnPassingChecks === "boolean") config.wakeOnPassingChecks = raw.wakeOnPassingChecks;
		else problems.push('"wakeOnPassingChecks" must be a boolean');
	}

	if (raw.debounceMs !== undefined) {
		if (typeof raw.debounceMs === "number" && Number.isFinite(raw.debounceMs) && raw.debounceMs >= 0 && raw.debounceMs <= 60_000) {
			config.debounceMs = Math.round(raw.debounceMs);
		} else {
			problems.push('"debounceMs" must be a number between 0 and 60000');
		}
	}

	if (raw.reviewCheckIntervalMs !== undefined) {
		if (
			typeof raw.reviewCheckIntervalMs === "number" &&
			Number.isFinite(raw.reviewCheckIntervalMs) &&
			raw.reviewCheckIntervalMs >= 0 &&
			raw.reviewCheckIntervalMs <= 600_000
		) {
			config.reviewCheckIntervalMs = Math.round(raw.reviewCheckIntervalMs);
		} else {
			problems.push('"reviewCheckIntervalMs" must be a number between 0 and 600000');
		}
	}

	if (raw.reviewCheckMaxAttempts !== undefined) {
		if (
			typeof raw.reviewCheckMaxAttempts === "number" &&
			Number.isInteger(raw.reviewCheckMaxAttempts) &&
			raw.reviewCheckMaxAttempts >= 0 &&
			raw.reviewCheckMaxAttempts <= 60
		) {
			config.reviewCheckMaxAttempts = raw.reviewCheckMaxAttempts;
		} else {
			problems.push('"reviewCheckMaxAttempts" must be an integer between 0 and 60');
		}
	}

	return { config, problems };
}

/** Read `<agent dir>/pi-pr-watch/config.json`. Missing files silently use defaults. */
export function loadPrWatchConfig(path: string = configPath(), home: string = homedir()): { config: PrWatchConfig; problem: string | null } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return { config: defaultConfig(), problem: null };
		return { config: defaultConfig(), problem: `Could not read ${path}: ${describe(error)}` };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		return { config: defaultConfig(), problem: `Could not parse ${path}: ${describe(error)}` };
	}

	const { config, problems } = parsePrWatchConfig(parsed, home);
	if (problems.length === 0) return { config, problem: null };
	return { config, problem: `${path}: ${problems.join("; ")}` };
}

/** Resolve the `gh` account to authenticate as for `owner`, if configured. */
export function resolveGhUser(config: Pick<PrWatchConfig, "ghUser" | "ghUsers">, owner?: string): string | undefined {
	if (owner) {
		const mapped = config.ghUsers[owner.toLowerCase()];
		if (mapped) return mapped;
	}
	return config.ghUser;
}

/** The token file `gh event listen` uses for `ghUser`, if one is configured. */
export function resolveListenTokenFile(
	config: Pick<PrWatchConfig, "listenTokenFiles">,
	ghUser: string | undefined,
): string | undefined {
	return ghUser ? config.listenTokenFiles[ghUser.toLowerCase()] : undefined;
}

function canonicalPath(target: string): string {
	const resolved = resolve(target);
	try {
		return realpathSync(resolved);
	} catch {
		return resolved;
	}
}

function isWithinDir(candidate: string, root: string): boolean {
	const rel = relative(canonicalPath(root), canonicalPath(candidate));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * If `cwd` sits inside a linked git worktree, return its main repository root
 * by following `.git` (`gitdir: ...`) -> `commondir`. Returns null otherwise.
 */
export function findMainRepoRoot(cwd: string): string | null {
	let current = resolve(cwd);
	while (true) {
		const dotGit = join(current, ".git");
		if (existsSync(dotGit)) {
			try {
				const stat = statSync(dotGit);
				if (stat.isDirectory()) return current;
				if (stat.isFile()) {
					const content = readFileSync(dotGit, "utf8");
					const match = content.match(/^gitdir:\s*(.+)$/m);
					if (!match) return null;
					const gitDir = resolve(current, match[1].trim());
					const commonDirFile = join(gitDir, "commondir");
					if (!existsSync(commonDirFile)) return null;
					const commonRel = readFileSync(commonDirFile, "utf8").trim();
					if (!commonRel) return null;
					const commonGitDir = resolve(gitDir, commonRel);
					return dirname(commonGitDir);
				}
			} catch {
				return null;
			}
			return null;
		}
		const parent = dirname(current);
		if (parent === current) return null;
		current = parent;
	}
}

/**
 * Whether an automatically detected PR in `cwd` matches the configured
 * `owners` and `paths` filters. Linked git worktrees match if either `cwd` or
 * the worktree's main checkout falls under an allowed path.
 */
export function matchesAutoWatchScope(
	pr: { owner: string },
	cwd: string,
	config: Pick<PrWatchConfig, "owners" | "paths">,
): boolean {
	if (config.owners.length > 0 && !config.owners.includes(pr.owner.toLowerCase())) {
		return false;
	}
	if (config.paths.length > 0) {
		const candidates = [cwd];
		const mainRoot = findMainRepoRoot(cwd);
		if (mainRoot && mainRoot !== cwd) candidates.push(mainRoot);
		const matched = candidates.some((candidate) => config.paths.some((root) => isWithinDir(candidate, root)));
		if (!matched) return false;
	}
	return true;
}
