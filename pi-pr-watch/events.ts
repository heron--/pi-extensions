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

export interface ReviewInlineComment {
	path?: string;
	line?: number;
	author?: string;
	body: string;
}

export interface FailedCheckRun {
	name: string;
	conclusion?: string;
	detailsUrl?: string;
}

export type EventDetail =
	| {
			kind: "comment";
			author?: string;
			body: string;
			htmlUrl?: string;
			bodyTruncated?: boolean;
	  }
	| {
			kind: "review";
			author?: string;
			state?: string;
			commitId?: string;
			body?: string;
			htmlUrl?: string;
			comments: ReviewInlineComment[];
			/** Total inline comments on the review when truncated by MAX_INLINE_COMMENTS. */
			totalComments?: number;
			/** True when the review body or any inline comment body was truncated. */
			bodyTruncated?: boolean;
			/** True when fetching `${api_url}/comments` failed or timed out. */
			commentsUnavailable?: boolean;
	  }
	| {
			kind: "check_suite";
			conclusion?: string;
			failedRuns: FailedCheckRun[];
	  };

export interface PullRequestEvent {
	id?: string;
	type: string;
	time?: string;
	source?: string;
	subject?: string;
	apiUrl?: string;
	conclusion?: string;
	detail?: EventDetail;
	raw: Record<string, unknown>;
}

export interface PullRequestStateSummary {
	state?: string;
	merged?: boolean;
	draft?: boolean;
}

export interface PullRequestSnapshot extends PullRequestStateSummary {
	mergeable?: string;
	mergeStateStatus?: string;
	reviewDecision?: string;
	headRefOid?: string;
	checkRollup?: string;
	unresolvedThreads?: number;
	reviewInProgress?: boolean;
	botApprovedClean?: boolean;
	/** True when a structured bot review summary explicitly marked the current head commit clean. */
	botCommentApprovedClean?: boolean;
	botHasUnresolvedFindings?: boolean;
}

export interface BotReviewState {
	running: boolean;
	completedClean: boolean;
	hasUnresolvedFindings: boolean;
}

const GITHUB_PR_URL_EXACT = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^?#\s]*)?(?:\?[^#\s]*)?(?:#[^\s]*)?$/i;
const GITHUB_PR_URL_GLOBAL = /https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:\/[^?#\s"'`<>)]*)?/gi;
const PR_READY_LINE_GLOBAL = /Pull request\s+([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)\s+is marked as/gi;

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

function uniquePrs(refs: PullRequestRef[]): PullRequestRef[] {
	const seen = new Set<string>();
	return refs.filter((ref) => {
		const key = ref.url.toLowerCase();
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

/**
 * Pick every PR a command opened or marked ready from its `gh` output (and
 * command args as a fallback for `gh pr ready <url>`), in output order.
 *
 * `gh pr ready` names each PR in a "Pull request OWNER/REPO#N is marked as"
 * line. `gh pr create` prints each new PR's URL on its own line, so a command
 * yields its last standalone URL line per `gh pr create` invocation; earlier
 * standalone or inline links (hooks, templates) are not PRs it opened.
 */
export function extractPrsFromCommandResult(
	kind: "create" | "ready",
	outputText: string,
	commandText = "",
): PullRequestRef[] {
	if (kind === "ready") {
		const marked: PullRequestRef[] = [];
		for (const match of outputText.matchAll(PR_READY_LINE_GLOBAL)) {
			const number = Number.parseInt(match[3], 10);
			if (Number.isInteger(number) && number > 0) marked.push(makePullRequestRef(match[1], match[2], number));
		}
		if (marked.length > 0) return uniquePrs(marked);
	}

	const limit = kind === "create" ? Math.max(1, countPrCreateInvocations(commandText)) : 1;
	const standalone = uniquePrs(
		outputText.split(/\r?\n/).flatMap((line) => {
			const ref = parsePullRequestUrl(line);
			return ref ? [ref] : [];
		}),
	);
	if (standalone.length > 0) return standalone.slice(-limit);

	const urls = extractPullRequestUrls(outputText);
	if (urls.length > 0) return urls.slice(-limit);

	if (kind === "ready") {
		const argUrls = extractPullRequestUrls(commandText);
		if (argUrls.length > 0) return argUrls.slice(-1);
	}

	return [];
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

const PR_CREATE_RE_GLOBAL = new RegExp(`${PR_COMMAND_PREFIX}create\\b`, "g");

/** Count the `gh pr create` invocations in a shell command, ignoring quoted mentions. */
export function countPrCreateInvocations(command: string): number {
	return stripShellQuotesAndComments(command).match(PR_CREATE_RE_GLOBAL)?.length ?? 0;
}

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

export type PrAgentActionKind = "state" | "comment" | "review";

const ACTION_PREFIX = `(?:^|[;&|(\\n]|\\$\\()\\s*(?:(?:[A-Za-z_][A-Za-z0-9_]*=\\S*\\s+)|(?:env|command)\\s+)*`;
const ACTION_STATE_RE = new RegExp(`${ACTION_PREFIX}gh\\s+pr\\s+(?:ready|edit)\\b`);
const ACTION_COMMENT_RE = new RegExp(
	`${ACTION_PREFIX}(?:gh\\s+(?:pr|issue)\\s+comment\\b|gh\\s+api\\b[^\\n;&|]*/issues/\\d+/comments\\b)`,
);
const ACTION_REVIEW_RE = new RegExp(
	`${ACTION_PREFIX}(?:gh\\s+pr\\s+review\\b|gh\\s+api\\b[^\\n;&|]*/pulls/\\d+/(?:reviews|comments/\\d+/replies)\\b)`,
);
const GH_API_MUTATING_FLAG_RE = /(?:^|\s)(?:-f|-F|--field|--raw-field|--input|-X\s*POST|--method[=\s]+POST)\b/;

/** Identify an agent-initiated PR action whose webhook echo should not re-wake the model. */
export function detectPrActionCommand(command: string): PrAgentActionKind | null {
	return detectPrActionCommands(command)[0]?.kind ?? null;
}

/**
 * Identify every agent-initiated PR action in a shell command (including
 * chained `&&` / `;` commands), with an optional explicit PR number per segment.
 */
export function detectPrActionCommands(command: string): Array<{ kind: PrAgentActionKind; prNumber?: number }> {
	const stripped = stripShellQuotesAndComments(command);
	const segments = stripped.split(/(?:&&|\|\||[;\n])/);
	const actions: Array<{ kind: PrAgentActionKind; prNumber?: number }> = [];
	for (const segment of segments) {
		const trimmed = segment.trim();
		if (!trimmed) continue;
		let kind: PrAgentActionKind | null = null;
		if (ACTION_REVIEW_RE.test(trimmed)) {
			if (!(/\bgh\s+api\b/.test(trimmed) && !/\bgh\s+pr\s+review\b/.test(trimmed) && !GH_API_MUTATING_FLAG_RE.test(trimmed))) {
				kind = "review";
			}
		} else if (ACTION_COMMENT_RE.test(trimmed)) {
			if (!(/\bgh\s+api\b/.test(trimmed) && !/\bgh\s+(?:pr|issue)\s+comment\b/.test(trimmed) && !GH_API_MUTATING_FLAG_RE.test(trimmed))) {
				kind = "comment";
			}
		} else if (ACTION_STATE_RE.test(trimmed)) {
			kind = "state";
		}
		if (kind) {
			actions.push({ kind, prNumber: extractActionPrNumber(trimmed) ?? extractActionPrNumber(command) });
		}
	}
	return actions;
}

/** Extract an explicit PR number mentioned in a `gh` command, if any. */
export function extractActionPrNumber(command: string): number | undefined {
	const urls = extractPullRequestUrls(command);
	if (urls.length > 0) return urls[urls.length - 1].number;

	const apiMatch = command.match(/\/(?:pulls|issues)\/(\d+)\b/);
	if (apiMatch) return Number.parseInt(apiMatch[1], 10);

	const stripped = stripShellQuotesAndComments(command);
	const cliMatch = stripped.match(/\bgh\s+(?:pr|issue)\s+(?:ready|edit|comment|review)\s+#?(\d+)\b/);
	if (cliMatch) return Number.parseInt(cliMatch[1], 10);
	return undefined;
}

/** Whether a GitHub username belongs to an automated bot account. */
export function isBotAuthor(author: string | undefined): boolean {
	if (!author) return false;
	const lower = author.toLowerCase();
	return lower.endsWith("[bot]") || lower === "chatgpt-codex-connector";
}

const CODEX_STATE_RE = /<!--\s*codex-review-state:v\d+\s+(\{[\s\S]*?\})\s*-->/;

/** Parse structured review-bot summary comments (such as Codex's review state marker). */
export function parseBotReviewState(
	comments: ReadonlyArray<{ body?: string }>,
	headRefOid?: string,
): BotReviewState {
	let running = false;
	let completedClean = false;
	let hasUnresolvedFindings = false;
	let anyFindings = false;

	for (const comment of comments) {
		const body = comment.body;
		if (!body) continue;
		const match = body.match(CODEX_STATE_RE);
		if (!match) continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(match[1]);
		} catch {
			continue;
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue;

		let sawRunning = false;
		let sawCompleted = false;
		let sawUnresolved = false;
		let sawAnyFindings = false;

		for (const section of Object.values(parsed as Record<string, unknown>)) {
			if (!section || typeof section !== "object" || Array.isArray(section)) continue;
			const entry = section as {
				status?: unknown;
				commit_sha?: unknown;
				has_any_findings?: unknown;
				has_unresolved_findings?: unknown;
			};
			if (typeof entry.status !== "string" || !entry.status) continue;
			if (
				headRefOid &&
				typeof entry.commit_sha === "string" &&
				entry.commit_sha &&
				!headRefOid.toLowerCase().startsWith(entry.commit_sha.toLowerCase()) &&
				!entry.commit_sha.toLowerCase().startsWith(headRefOid.toLowerCase())
			) {
				continue;
			}
			const status = entry.status.toLowerCase();
			if (status === "running" || status === "in_progress" || status === "pending") {
				sawRunning = true;
			} else if (status === "completed") {
				sawCompleted = true;
				if (entry.has_unresolved_findings === true) sawUnresolved = true;
				else if (entry.has_unresolved_findings !== false && entry.has_any_findings === true) sawAnyFindings = true;
			}
		}

		if (sawRunning) running = true;
		if (sawUnresolved) hasUnresolvedFindings = true;
		if (sawAnyFindings) anyFindings = true;
		if (sawCompleted && !sawRunning && !sawUnresolved && !sawAnyFindings) {
			completedClean = true;
		}
	}

	return {
		running,
		completedClean: completedClean && !running && !hasUnresolvedFindings && !anyFindings,
		hasUnresolvedFindings,
	};
}

/** Whether a pre-fetched comment is purely a bot "review running" placeholder. */
export function isReviewRunningPlaceholder(detail: EventDetail | undefined): boolean {
	if (!detail || detail.kind !== "comment") return false;
	if (!isBotAuthor(detail.author)) return false;
	const state = parseBotReviewState([{ body: detail.body }]);
	if (state.running && !state.hasUnresolvedFindings && !state.completedClean) return true;
	if (
		/<!--\s*codex-pull-request-review-summary\s*-->/.test(detail.body) &&
		/\bRunning\b/i.test(detail.body) &&
		!/\bCompleted\b/i.test(detail.body)
	) {
		return true;
	}
	return false;
}

/** Build a normalized PullRequestSnapshot from a GitHub GraphQL pullRequest node. */
export function buildPrSnapshot(raw: unknown): PullRequestSnapshot | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const pr = raw as Record<string, unknown>;
	const rawState = typeof pr.state === "string" ? pr.state.toLowerCase() : undefined;
	const merged = pr.merged === true || rawState === "merged";
	const state = merged ? "closed" : rawState;
	const draft = typeof pr.isDraft === "boolean" ? pr.isDraft : typeof pr.draft === "boolean" ? pr.draft : undefined;
	const mergeable = typeof pr.mergeable === "string" ? pr.mergeable.toUpperCase() : undefined;
	const mergeStateStatus = typeof pr.mergeStateStatus === "string" ? pr.mergeStateStatus.toUpperCase() : undefined;
	const reviewDecision = typeof pr.reviewDecision === "string" ? pr.reviewDecision.toUpperCase() : undefined;
	const headRefOid = typeof pr.headRefOid === "string" && pr.headRefOid ? pr.headRefOid : undefined;

	let unresolvedThreads: number | undefined;
	const threadNodes = (pr.reviewThreads as { nodes?: unknown } | undefined)?.nodes;
	if (Array.isArray(threadNodes)) {
		unresolvedThreads = threadNodes.filter((node) => {
			if (!node || typeof node !== "object") return false;
			const t = node as { isResolved?: unknown; isOutdated?: unknown };
			return t.isResolved === false && t.isOutdated !== true;
		}).length;
	}

	let checkRollup: string | undefined;
	const commitNodes = (pr.commits as { nodes?: unknown } | undefined)?.nodes;
	if (Array.isArray(commitNodes) && commitNodes.length > 0) {
		const lastCommit = commitNodes[commitNodes.length - 1] as {
			commit?: { statusCheckRollup?: { state?: unknown } | null };
		};
		const rollupState = lastCommit?.commit?.statusCheckRollup?.state;
		if (typeof rollupState === "string" && rollupState) checkRollup = rollupState.toUpperCase();
	}

	let hasBotEyes = false;
	let hasBotThumbsUp = false;
	const reactionNodes = (pr.reactions as { nodes?: unknown } | undefined)?.nodes;
	if (Array.isArray(reactionNodes)) {
		for (const node of reactionNodes) {
			if (!node || typeof node !== "object") continue;
			const reaction = node as { content?: unknown; user?: { login?: unknown } | null };
			const actor = typeof reaction.user?.login === "string" ? reaction.user.login : undefined;
			if (!isBotAuthor(actor)) continue;
			if (reaction.content === "EYES") hasBotEyes = true;
			if (reaction.content === "THUMBS_UP") hasBotThumbsUp = true;
		}
	}

	const commentNodes = (pr.comments as { nodes?: unknown } | undefined)?.nodes;
	const commentList = Array.isArray(commentNodes)
		? commentNodes.filter((node): node is { body?: string; author?: { __typename?: unknown; login?: unknown } | null } => {
				if (typeof node !== "object" || node === null) return false;
				const author = (node as { author?: { __typename?: unknown; login?: unknown } | null }).author;
				const login = typeof author?.login === "string" ? author.login : undefined;
				return author?.__typename === "Bot" || isBotAuthor(login);
			})
		: [];
	const botState = parseBotReviewState(commentList, headRefOid);

	const reviewInProgress = botState.running || hasBotEyes;
	const botCommentApprovedClean = !reviewInProgress && !botState.hasUnresolvedFindings && botState.completedClean;
	const botApprovedClean =
		!reviewInProgress && !botState.hasUnresolvedFindings && (botCommentApprovedClean || hasBotThumbsUp);

	return {
		state,
		merged,
		draft,
		mergeable,
		mergeStateStatus,
		reviewDecision,
		headRefOid,
		checkRollup,
		unresolvedThreads,
		reviewInProgress,
		botApprovedClean,
		botCommentApprovedClean,
		botHasUnresolvedFindings: botState.hasUnresolvedFindings,
	};
}

/**
 * Compact 1-cell-safe state badge for the footer (e.g. `draft`, `conflict`,
 * `ci ✗`, `2 comments`, `reviewing`, `ci …`, `ready`), or undefined when
 * neutral/unknown.
 */
export function formatPrStateBadge(snapshot: PullRequestSnapshot | undefined): string | undefined {
	if (!snapshot) return undefined;
	if (snapshot.merged) return "merged";
	if (snapshot.state?.toLowerCase() === "closed") return "closed";
	if (snapshot.draft) return "draft";
	if (snapshot.mergeable === "CONFLICTING" || snapshot.mergeStateStatus === "DIRTY") return "conflict";
	if (snapshot.checkRollup === "FAILURE" || snapshot.checkRollup === "ERROR") return "ci ✗";
	if (typeof snapshot.unresolvedThreads === "number" && snapshot.unresolvedThreads > 0) {
		return snapshot.unresolvedThreads === 1 ? "1 comment" : `${snapshot.unresolvedThreads} comments`;
	}
	if (snapshot.reviewDecision === "CHANGES_REQUESTED") return "changes requested";
	if (snapshot.botHasUnresolvedFindings) return "review findings";
	if (snapshot.reviewInProgress) return "reviewing";
	if (snapshot.checkRollup === "PENDING" || snapshot.checkRollup === "EXPECTED") return "ci …";

	const checksOk = !snapshot.checkRollup || snapshot.checkRollup === "SUCCESS";
	const noBlockingReview = snapshot.reviewDecision !== "REVIEW_REQUIRED" && snapshot.reviewDecision !== "CHANGES_REQUESTED";
	if (
		snapshot.mergeStateStatus === "CLEAN" ||
		(checksOk && noBlockingReview && (snapshot.reviewDecision === "APPROVED" || snapshot.botApprovedClean))
	) {
		return "ready";
	}
	return undefined;
}

/** Whether a single CloudEvent should wake the agent turn. */
export function shouldWakeForEvent(
	event: PullRequestEvent,
	config: Pick<PrWatchConfig, "wakeOnPassingChecks">,
): boolean {
	if (event.type === EVENT_HEAD_CHANGED) return false;
	if (event.type === EVENT_CHECK_SUITE_STATUS_CHANGED) {
		if (!config.wakeOnPassingChecks && isPassingCheckConclusion(event.conclusion)) {
			return false;
		}
	}
	return true;
}

function firstLinePreview(text: string | undefined, maxChars = 72): string | undefined {
	if (!text) return undefined;
	for (const rawLine of text.split(/\r?\n/)) {
		const cleaned = rawLine.replace(/<!--[\s\S]*?-->/g, "").trim();
		if (!cleaned) continue;
		return cleaned.length <= maxChars ? cleaned : `${cleaned.slice(0, maxChars - 1)}…`;
	}
	return undefined;
}

/** Human-readable one-line summary for one event (used in UI cards, notifications, and wake messages). */
export function describeEvent(
	event: PullRequestEvent,
	prState?: PullRequestStateSummary | PullRequestSnapshot,
): string {
	switch (event.type) {
		case EVENT_REVIEW_SUBMITTED: {
			if (event.detail?.kind === "review") {
				const by = event.detail.author ? ` by ${event.detail.author}` : "";
				const count = event.detail.comments.length;
				const countSuffix =
					count > 0 ? ` (${count} inline ${count === 1 ? "comment" : "comments"})` : "";
				switch (event.detail.state?.toUpperCase()) {
					case "APPROVED":
						return `Approved${by}${countSuffix}`;
					case "CHANGES_REQUESTED":
						return `Changes requested${by}${countSuffix}`;
					case "DISMISSED":
						return `Review${by} dismissed`;
					default:
						return `Review${by}${countSuffix}`;
				}
			}
			return "Review submitted";
		}

		case EVENT_COMMENT_CREATED: {
			if (event.detail?.kind === "comment") {
				const header = event.detail.author ? `Comment from ${event.detail.author}` : "New comment";
				const preview = firstLinePreview(event.detail.body);
				return preview ? `${header}: ${preview}` : header;
			}
			return "New comment";
		}

		case EVENT_STATE_CHANGED: {
			if (prState?.merged) return "Pull request merged";
			if (prState?.state?.toLowerCase() === "closed") return "Pull request closed";
			if (prState?.draft === true) return "Converted to draft";
			if (prState?.draft === false) return "Marked ready for review";
			return "Pull request state changed";
		}

		case EVENT_CHECK_SUITE_STATUS_CHANGED: {
			if (event.detail?.kind === "check_suite" && event.detail.failedRuns.length > 0) {
				const shown = event.detail.failedRuns.slice(0, 2).map((run) => run.name);
				const extra = event.detail.failedRuns.length > 2 ? ` +${event.detail.failedRuns.length - 2}` : "";
				return `CI failed: ${shown.join(", ")}${extra}`;
			}
			switch (event.conclusion?.toLowerCase()) {
				case "failure":
				case "error":
				case "startup_failure":
					return "CI check failed";
				case "timed_out":
					return "CI check timed out";
				case "cancelled":
					return "CI check cancelled";
				case "action_required":
					return "CI check requires action";
				case "success":
					return "CI checks passed";
				case "skipped":
					return "CI checks skipped";
				case "neutral":
					return "CI checks neutral";
				default:
					return event.conclusion ? `CI check finished (${event.conclusion})` : "CI check suite updated";
			}
		}

		case EVENT_MERGE_CONFLICT:
			return "Merge conflict detected";

		case EVENT_HEAD_CHANGED:
			return "New commits pushed";

		default:
			return shortEventType(event.type);
	}
}

export function describePrState(state: PullRequestStateSummary | PullRequestSnapshot | undefined): string | undefined {
	if (!state) return undefined;
	if (state.merged) return "merged";
	if (state.state?.toLowerCase() === "closed") return "closed";
	const badge = formatPrStateBadge(state as PullRequestSnapshot);
	if (state.state?.toLowerCase() === "open") {
		if (state.draft) return "open (draft)";
		if (badge === "ready") return "open · ready to merge";
		if (badge) return `open · ${badge}`;
		return "open (ready)";
	}
	return state.state;
}

/**
 * Format a batch of GitHub Event Stream notifications as the message delivered
 * to the agent when its turn is triggered, inlining any pre-fetched content.
 */
export function formatEventBatchMessage(
	pr: PullRequestRef,
	events: PullRequestEvent[],
	options?: { prState?: PullRequestSnapshot; stoppedReason?: string },
): string {
	const lines: string[] = [
		`[pi-pr-watch] GitHub event stream update for ${pr.short} (${pr.url}):`,
	];

	let missingDetails = false;
	for (const event of events) {
		const parts = [`- ${describeEvent(event, options?.prState)}`];
		if (!event.detail && event.apiUrl) parts.push(`api_url: ${event.apiUrl}`);
		if (event.time) parts.push(`at ${event.time}`);
		lines.push(parts.join(" | "));

		if (event.detail?.kind === "comment") {
			lines.push(`  Author: ${event.detail.author ?? "unknown"}`);
			if (event.detail.htmlUrl) lines.push(`  URL: ${event.detail.htmlUrl}`);
			lines.push("  Comment:");
			for (const bodyLine of event.detail.body.trim().split(/\r?\n/)) {
				lines.push(`    ${bodyLine}`);
			}
			if (event.detail.bodyTruncated) {
				missingDetails = true;
				lines.push(
					event.apiUrl
						? `  Comment body was truncated (full payload api_url: ${event.apiUrl}).`
						: "  Comment body was truncated.",
				);
			}
		} else if (event.detail?.kind === "review") {
			lines.push(`  Reviewer: ${event.detail.author ?? "unknown"} | State: ${event.detail.state ?? "unknown"}`);
			if (event.detail.htmlUrl) lines.push(`  URL: ${event.detail.htmlUrl}`);
			if (event.detail.body?.trim()) {
				lines.push("  Review body:");
				for (const bodyLine of event.detail.body.trim().split(/\r?\n/)) {
					lines.push(`    ${bodyLine}`);
				}
			}
			if (event.detail.commentsUnavailable) {
				missingDetails = true;
				const commentsUrl = event.apiUrl ? `${event.apiUrl.replace(/\/+$/, "")}/comments` : undefined;
				lines.push(
					commentsUrl
						? `  Inline comments could not be pre-fetched (api_url: ${commentsUrl}).`
						: "  Inline comments could not be pre-fetched.",
				);
			} else if (event.detail.comments.length > 0) {
				const total = event.detail.totalComments;
				const truncated = typeof total === "number" && total > event.detail.comments.length;
				lines.push(
					truncated
						? `  Inline comments (showing ${event.detail.comments.length} of ${total}):`
						: `  Inline comments (${event.detail.comments.length}):`,
				);
				for (const comment of event.detail.comments) {
					const loc = comment.path ? (comment.line ? `${comment.path}:${comment.line}` : comment.path) : "PR";
					lines.push(`  - ${loc}:`);
					for (const bodyLine of comment.body.trim().split(/\r?\n/)) {
						lines.push(`      ${bodyLine}`);
					}
				}
				if (truncated) {
					missingDetails = true;
					const commentsUrl = event.apiUrl ? `${event.apiUrl.replace(/\/+$/, "")}/comments` : undefined;
					lines.push(
						commentsUrl
							? `  ${total - event.detail.comments.length} more inline comment(s) omitted (api_url: ${commentsUrl}).`
							: `  ${total - event.detail.comments.length} more inline comment(s) omitted.`,
					);
				}
			}
			if (event.detail.bodyTruncated) {
				missingDetails = true;
				const commentsUrl = event.apiUrl ? `${event.apiUrl.replace(/\/+$/, "")}/comments` : undefined;
				lines.push(
					commentsUrl
						? `  One or more review/comment bodies were truncated (api_url: ${event.apiUrl}, comments: ${commentsUrl}).`
						: "  One or more review/comment bodies were truncated.",
				);
			}
		} else if (event.detail?.kind === "check_suite") {
			if (event.detail.failedRuns.length > 0) {
				lines.push("  Failing checks:");
				for (const run of event.detail.failedRuns) {
					const suffix = run.detailsUrl ? ` (${run.detailsUrl})` : "";
					lines.push(`  - ${run.name}: ${run.conclusion ?? "failed"}${suffix}`);
				}
			} else if (event.apiUrl) {
				missingDetails = true;
			}
		} else if (event.type !== EVENT_STATE_CHANGED && event.apiUrl) {
			missingDetails = true;
		}
	}

	const stateText = describePrState(options?.prState);
	if (stateText) {
		lines.push(`Current PR state: ${stateText}.`);
	}
	if (options?.stoppedReason) {
		lines.push(options.stoppedReason);
	}

	if (missingDetails) {
		lines.push(
			"Some event payloads were not pre-fetched — inspect any listed api_url with `gh api` (or run `gh pr view` / `gh pr checks`) if needed.",
		);
	}
	lines.push(
		"If an event was triggered by your own recent action and requires no further work, note it briefly and stop without posting another comment.",
	);

	return lines.join("\n");
}

/** Format a wake message when a reaction-only/comment-edit automated review finishes with no findings. */
export function formatCleanReviewMessage(pr: PullRequestRef, snapshot: PullRequestSnapshot): string {
	const stateText = describePrState(snapshot);
	const lines = [
		`[pi-pr-watch] Automated review completed with no findings on ${pr.short} (${pr.url}).`,
	];
	if (stateText) lines.push(`Current PR state: ${stateText}.`);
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
