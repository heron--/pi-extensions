/**
 * Pure parsers and formatters for GitHub PR URLs, shell commands, and
 * CloudEvents emitted by `gh event listen`.
 */

import type { PrWatchConfig } from "./config.ts";

export const EVENT_REVIEW_SUBMITTED = "com.github.pull_request.review.submitted.v1";
export const EVENT_COMMENT_CREATED = "com.github.pull_request.comment.created.v1";
export const EVENT_STATE_CHANGED = "com.github.pull_request.state.changed.v1";
export const EVENT_HEAD_CHANGED = "com.github.pull_request.head.changed.v1";
export const EVENT_MERGE_CONFLICT = "com.github.pull_request.merge_conflict.v1";
export const EVENT_CHECK_SUITE_STATUS_CHANGED = "com.github.pull_request.check_suite.status.changed.v1";

const PASSING_CHECK_CONCLUSIONS = new Set(["success", "neutral", "skipped"]);

export interface PullRequestRef {
	owner: string;
	repo: string;
	number: number;
	/** Canonical URL without trailing slashes, sub-paths, query, or fragment. */
	url: string;
	/** Compact `owner/repo#number` identifier. */
	short: string;
}

export interface PullRequestEvent {
	id?: string;
	type: string;
	time?: string;
	source?: string;
	subject?: string;
	apiUrl?: string;
	conclusion?: string;
	raw: Record<string, unknown>;
}

export interface PullRequestStateSummary {
	state?: string;
	merged?: boolean;
	draft?: boolean;
}

const GITHUB_PR_URL_EXACT = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^?#\s]*)?(?:\?[^#\s]*)?(?:#[^\s]*)?$/i;
const GITHUB_PR_URL_GLOBAL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^?#\s"'`<>)]*)?/gi;
const PR_READY_LINE = /Pull request\s+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\s+is marked as/i;

export function makePullRequestRef(owner: string, repo: string, number: number): PullRequestRef {
	return {
		owner,
		repo,
		number,
		url: `https://github.com/${owner}/${repo}/pull/${number}`,
		short: `${owner}/${repo}#${number}`,
	};
}

/** Parse one `https://github.com/<owner>/<repo>/pull/<number>` URL. */
export function parsePullRequestUrl(input: string): PullRequestRef | null {
	const match = input.trim().match(GITHUB_PR_URL_EXACT);
	if (!match) return null;
	const number = Number.parseInt(match[3], 10);
	if (!Number.isInteger(number) || number <= 0) return null;
	return makePullRequestRef(match[1], match[2], number);
}

/** Extract unique canonical GitHub PR URLs from arbitrary text, preserving order. */
export function extractPullRequestUrls(text: string): PullRequestRef[] {
	const found: PullRequestRef[] = [];
	const seen = new Set<string>();
	GITHUB_PR_URL_GLOBAL.lastIndex = 0;
	let match: RegExpExecArray | null;
	while ((match = GITHUB_PR_URL_GLOBAL.exec(text)) !== null) {
		const number = Number.parseInt(match[3], 10);
		if (!Number.isInteger(number) || number <= 0) continue;
		const ref = makePullRequestRef(match[1], match[2], number);
		const key = ref.url.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		found.push(ref);
	}
	return found;
}

/**
 * Pick the PR opened or marked ready from `gh` output (and command args as a
 * fallback for `gh pr ready <url>`).
 *
 * `gh pr create` prints the newly created PR URL on its own line at the end of
 * stdout; preferring the last standalone URL line avoids picking unrelated PR
 * links echoed earlier by hooks or templates.
 */
export function extractPrFromCommandResult(
	kind: "create" | "ready",
	outputText: string,
	commandText = "",
): PullRequestRef | null {
	const lines = outputText.split(/\r?\n/);
	for (let i = lines.length - 1; i >= 0; i--) {
		const ref = parsePullRequestUrl(lines[i]);
		if (ref) return ref;
	}

	const urls = extractPullRequestUrls(outputText);
	if (urls.length > 0) return urls[urls.length - 1];

	if (kind === "ready") {
		const readyMatch = outputText.match(PR_READY_LINE);
		if (readyMatch) {
			const number = Number.parseInt(readyMatch[3], 10);
			if (Number.isInteger(number) && number > 0) {
				return makePullRequestRef(readyMatch[1], readyMatch[2], number);
			}
		}
		const argUrls = extractPullRequestUrls(commandText);
		if (argUrls.length > 0) return argUrls[argUrls.length - 1];
	}

	return null;
}

/**
 * Strip single-quoted, double-quoted, and `#` comment segments from a shell
 * command string while extracting `$(...)` command substitutions as separate
 * segments, so mentions of `gh pr create` inside commit messages do not match
 * while `URL="$(gh pr create ...)"` and `GH_TOKEN="$(gh auth token)" gh pr create` do.
 */
function stripShellQuotesAndComments(command: string): string {
	let result = "";
	const substitutions: string[] = [];
	let inSingle = false;
	let inDouble = false;
	let escaped = false;
	let atTokenStart = true;

	for (let i = 0; i < command.length; i++) {
		const ch = command[i];
		if (escaped) {
			escaped = false;
			continue;
		}
		if (inSingle) {
			if (ch === "'") inSingle = false;
			continue;
		}
		if (ch === "$" && command[i + 1] === "(") {
			// Extract balanced $(...) so inner commands are inspected independently
			// while replacing the whole substitution with a single token in the outer command.
			let depth = 1;
			let subInSingle = false;
			let subInDouble = false;
			let subEscaped = false;
			let j = i + 2;
			for (; j < command.length && depth > 0; j++) {
				const c = command[j];
				if (subEscaped) {
					subEscaped = false;
					continue;
				}
				if (subInSingle) {
					if (c === "'") subInSingle = false;
					continue;
				}
				if (subInDouble) {
					if (c === "\\") subEscaped = true;
					else if (c === '"') subInDouble = false;
					continue;
				}
				if (c === "\\") subEscaped = true;
				else if (c === "'") subInSingle = true;
				else if (c === '"') subInDouble = true;
				else if (c === "(") depth++;
				else if (c === ")") depth--;
			}
			const inner = command.slice(i + 2, depth === 0 ? j - 1 : j);
			substitutions.push(stripShellQuotesAndComments(inner));
			result += "x";
			i = j - 1;
			atTokenStart = false;
			continue;
		}
		if (inDouble) {
			if (ch === "\\") escaped = true;
			else if (ch === '"') inDouble = false;
			continue;
		}
		if (ch === "\\") {
			escaped = true;
			continue;
		}
		if (ch === "'") {
			inSingle = true;
			result += "x";
			atTokenStart = false;
			continue;
		}
		if (ch === '"') {
			inDouble = true;
			result += "x";
			atTokenStart = false;
			continue;
		}
		if (ch === "#" && atTokenStart) {
			while (i < command.length && command[i] !== "\n") i++;
			result += "\n";
			atTokenStart = true;
			continue;
		}
		result += ch;
		atTokenStart = /\s|[;&|()]/.test(ch);
	}

	return substitutions.length > 0 ? `${result}\n${substitutions.join("\n")}` : result;
}

const PR_COMMAND_PREFIX = `(?:^|[;&|(\\n]|\\$\\()\\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)|(?:env|command)\\s+)*gh\\s+pr\\s+`;
const PR_CREATE_RE = new RegExp(`${PR_COMMAND_PREFIX}create\\b`);
const PR_READY_RE = new RegExp(`${PR_COMMAND_PREFIX}ready\\b`);
const BRANCH_OR_PR_CHANGE_RE =
	/(?:^|[;&|(\n]|\$\()\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)|(?:env|command)\s+)*(?:git\s+(?:checkout|switch)\b|gh\s+pr\s+(?:checkout|close|merge)\b)/;

/** Identify whether a shell command invokes `gh pr create` or `gh pr ready`. */
export function detectPrCommand(command: string): "create" | "ready" | null {
	const stripped = stripShellQuotesAndComments(command);
	if (PR_CREATE_RE.test(stripped)) return "create";
	if (PR_READY_RE.test(stripped)) return "ready";
	return null;
}

/** Identify whether a shell command may have changed the active branch or PR state. */
export function detectBranchOrPrChangeCommand(command: string): boolean {
	return BRANCH_OR_PR_CHANGE_RE.test(stripShellQuotesAndComments(command));
}

const NO_ACCESS_ERROR_RE =
	/\b(?:401|403|404|422)\b|forbidden|unauthorized|not enabled|no access|not accessible|permission|unknown command\s+"event"|only available for pull requests on github\.com|event subscriptions|not available|not supported/i;

/** Whether an error from `gh event listen` indicates Event Streams access is unavailable. */
export function isNoAccessError(message: string): boolean {
	return NO_ACCESS_ERROR_RE.test(message);
}

/** Parse one newline-delimited JSON CloudEvent from `gh event listen` stdout. */
export function parseCloudEventLine(line: string): PullRequestEvent | null {
	const trimmed = line.trim();
	if (!trimmed || !trimmed.startsWith("{")) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
	const obj = parsed as Record<string, unknown>;
	if (typeof obj.type !== "string" || !obj.type.trim()) return null;

	const data =
		typeof obj.data === "object" && obj.data !== null && !Array.isArray(obj.data)
			? (obj.data as Record<string, unknown>)
			: undefined;

	return {
		id: typeof obj.id === "string" && obj.id ? obj.id : undefined,
		type: obj.type.trim(),
		time: typeof obj.time === "string" && obj.time ? obj.time : undefined,
		source: typeof obj.source === "string" && obj.source ? obj.source : undefined,
		subject: typeof obj.subject === "string" && obj.subject ? obj.subject : undefined,
		apiUrl: typeof data?.api_url === "string" && data.api_url ? data.api_url : undefined,
		conclusion: typeof data?.conclusion === "string" && data.conclusion ? data.conclusion : undefined,
		raw: obj,
	};
}

export function shortEventType(eventType: string): string {
	return eventType.replace(/^com\.github\.pull_request\./, "").replace(/\.v\d+$/, "");
}

export function isPassingCheckConclusion(conclusion: string | undefined): boolean {
	return typeof conclusion === "string" && PASSING_CHECK_CONCLUSIONS.has(conclusion.toLowerCase());
}

/** Whether a single CloudEvent should wake the agent turn. */
export function shouldWakeForEvent(
	event: PullRequestEvent,
	config: Pick<PrWatchConfig, "wakeOnPassingChecks">,
): boolean {
	if (event.type === EVENT_CHECK_SUITE_STATUS_CHANGED) {
		if (!config.wakeOnPassingChecks && isPassingCheckConclusion(event.conclusion)) {
			return false;
		}
	}
	return true;
}

/** Concise one-line label for one event (used in UI cards and summaries). */
export function describeEvent(event: PullRequestEvent): string {
	const name = shortEventType(event.type);
	if (event.type === EVENT_CHECK_SUITE_STATUS_CHANGED && event.conclusion) {
		return `${name} (${event.conclusion})`;
	}
	return name;
}

export function describePrState(state: PullRequestStateSummary | undefined): string | undefined {
	if (!state) return undefined;
	if (state.merged) return "merged";
	if (state.state?.toLowerCase() === "closed") return "closed";
	if (state.state?.toLowerCase() === "open") return state.draft ? "open (draft)" : "open (ready)";
	return state.state;
}

/**
 * Format a batch of GitHub Event Stream notifications as the message delivered
 * to the agent when its turn is triggered.
 */
export function formatEventBatchMessage(
	pr: PullRequestRef,
	events: PullRequestEvent[],
	options?: { prState?: PullRequestStateSummary; stoppedReason?: string },
): string {
	const lines: string[] = [
		`[pi-pr-watch] GitHub event stream update for ${pr.short} (${pr.url}):`,
	];

	for (const event of events) {
		const parts = [`- ${describeEvent(event)}`];
		if (event.apiUrl) parts.push(`api_url: ${event.apiUrl}`);
		if (event.time) parts.push(`at ${event.time}`);
		lines.push(parts.join(" | "));
	}

	const stateText = describePrState(options?.prState);
	if (stateText) {
		lines.push(`Current PR state: ${stateText}.`);
	}
	if (options?.stoppedReason) {
		lines.push(options.stoppedReason);
	}

	lines.push(
		"GitHub Event Streams delivers thin events — inspect the listed api_url with `gh api` (or run `gh pr view` / `gh pr checks`) to see the full details before acting.",
	);
	lines.push(
		"If an event was triggered by your own recent action and requires no further work, note it briefly and stop without posting another comment.",
	);

	return lines.join("\n");
}

/** Note appended to a `gh pr create` tool result when auto-subscribe starts. */
export function formatAutoSubscribeNote(pr: PullRequestRef, events: readonly string[]): string {
	const shortNames = events.map(shortEventType).join(", ");
	return `[pi-pr-watch] Subscribed to GitHub Event Stream for ${pr.url} (${shortNames}). Do not poll or sleep waiting for PR updates — this extension will wake you automatically when events arrive.`;
}

/** Message sent to the agent if an active subscription fails unexpectedly. */
export function formatWatchErrorMessage(pr: PullRequestRef, message: string): string {
	return `[pi-pr-watch] Event stream subscription for ${pr.short} (${pr.url}) stopped with an error: ${message}. You are no longer subscribed to events for this pull request.`;
}
