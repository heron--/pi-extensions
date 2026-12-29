import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component, TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	CORNER_BL,
	CORNER_BR,
	CORNER_TL,
	CORNER_TR,
	LINK_CLOSE,
	groundRow,
	labelRuleRow,
	railRow,
} from "../lib/box.ts";
import { icon, refreshIconsForSession } from "../lib/icons.ts";
import {
	configPath,
	defaultConfig,
	loadPrWatchConfig,
	matchesAutoWatchScope,
	type PrWatchConfig,
} from "./config.ts";
import {
	describeEvent,
	describePrState,
	detectBranchOrPrChangeCommand,
	detectPrActionCommands,
	detectPrCommand,
	extractPrsFromCommandResult,
	formatAutoSubscribeNote,
	formatCleanReviewMessage,
	formatEventBatchMessage,
	formatPrStateBadge,
	formatWatchErrorMessage,
	parsePullRequestUrl,
	type PullRequestEvent,
	type PullRequestRef,
	type PullRequestSnapshot,
} from "./events.ts";
import { PrWatchManager, type WatchedPrInfo, type WatcherDeps } from "./watcher.ts";

export const STATUS_ID = "pr-watch";
export const CUSTOM_MESSAGE_TYPE = "pr-watch-event";
export const STATE_ENTRY_TYPE = "pr-watch-state";
/** Transcript-only notices: rendered in the chat, never sent to the model. */
export const NOTICE_ENTRY_TYPE = "pr-watch-notice";

interface PrWatchSessionState {
	urls: string[];
	fallbackUrls?: string[];
}

const ICON_WATCH = ["\u{f407}", "●"] as const; // nf-oct-git_pull_request
const LINK_OPEN = "\x1b]8;;";
const MIN_BOX_WIDTH = 20;
const PAD_X = 1;
const HOUSE_COLOR = "mdLink" as const;
const HOUSE_BG = "userMessageBg" as const;

export type PrNoticeLevel = "info" | "warning" | "error";

export interface PrNoticeDetails {
	message: string;
	level: PrNoticeLevel;
	/** The pull request the notice is about; the card title links to it. */
	pr?: PullRequestRef;
	/** Secondary text, such as the error `gh` reported, shown dimmed. */
	detail?: string;
}

export interface PrEventMessageDetails {
	pr: PullRequestRef;
	events: PullRequestEvent[];
	prState?: PullRequestSnapshot;
	stoppedReason?: string;
	cleanReview?: boolean;
}

/** Wrap `label` in an OSC 8 terminal hyperlink pointing at `pr.url`. */
export function formatPrLink(pr: PullRequestRef, label: string): string {
	return `${LINK_OPEN}${pr.url}\x07${label}${LINK_CLOSE}`;
}

/**
 * Footer status text for active watches and link-only fallback PRs, with OSC 8
 * hyperlinks pointing at each PR, or undefined when no PRs are tracked.
 *
 * A single active watch displays `<icon> #N · <state>` when a compact PR state
 * badge is known (`draft`, `reviewing`, `2 comments`, `ci ✗`, `conflict`,
 * `ci …`, `ready`), or `<icon> watching #N` otherwise. Link-only PRs fall back
 * to just `#N`.
 */
export function prWatchStatusText(
	watches: readonly WatchedPrInfo[],
	fallbackPrs: readonly PullRequestRef[] = [],
): string | undefined {
	const watchedKeys = new Set(watches.map((entry) => entry.pr.url.toLowerCase()));
	const uniqueFallbacks: PullRequestRef[] = [];
	const seenFallback = new Set<string>();
	for (const pr of fallbackPrs) {
		const key = pr.url.toLowerCase();
		if (watchedKeys.has(key) || seenFallback.has(key)) continue;
		seenFallback.add(key);
		uniqueFallbacks.push(pr);
	}

	const parts: string[] = [];

	if (watches.length === 1) {
		const glyph = icon(...ICON_WATCH);
		const badge = formatPrStateBadge(watches[0].snapshot);
		const label = badge ? `${glyph} #${watches[0].pr.number} · ${badge}` : `${glyph} watching #${watches[0].pr.number}`;
		parts.push(formatPrLink(watches[0].pr, label));
	} else if (watches.length > 1) {
		const glyph = icon(...ICON_WATCH);
		const shown = watches.length <= 3 ? watches : watches.slice(0, 2);
		const links = shown.map((entry) => formatPrLink(entry.pr, `#${entry.pr.number}`)).join(" ");
		const extra = watches.length > shown.length ? ` +${watches.length - shown.length}` : "";
		parts.push(`${glyph} watching ${links}${extra}`);
	}

	if (uniqueFallbacks.length > 0) {
		const shown = uniqueFallbacks.length <= 3 ? uniqueFallbacks : uniqueFallbacks.slice(0, 2);
		const links = shown.map((pr) => formatPrLink(pr, `#${pr.number}`)).join(" ");
		const extra = uniqueFallbacks.length > shown.length ? ` +${uniqueFallbacks.length - shown.length}` : "";
		parts.push(`${links}${extra}`);
	}

	return parts.length > 0 ? parts.join(" ") : undefined;
}

function hasExpandableContent(details: PrEventMessageDetails): boolean {
	return details.events.some((event) => Boolean(event.detail || event.apiUrl || event.time));
}

function cleanReviewPreviewLine(line: string): string {
	return line
		.replace(/<!--[\s\S]*?-->/g, "")
		.replace(/!\[([^\]]*?)\s*Badge\]\([^)]*\)/gi, "[$1]")
		.replace(/!\[[^\]]*\]\([^)]*\)/g, "")
		.replace(/<\/?sub>/gi, "")
		.replace(/\*\*/g, "")
		.replace(/\s+/g, " ")
		.trim();
}

/** Bold clickable `<icon> PR #N · owner/repo` card title, or `<icon> PR watch` without a PR. */
function cardTitle(pr: PullRequestRef | undefined, theme: Theme, inner: number): string {
	const glyph = icon(...ICON_WATCH);
	if (!pr) return theme.bold(theme.fg(HOUSE_COLOR, `${glyph} PR watch`));
	const prTitle = formatPrLink(pr, theme.bold(theme.fg(HOUSE_COLOR, `${glyph} PR #${pr.number}`)));
	const repoSuffix = theme.fg("muted", `· ${pr.owner}/${pr.repo}`);
	const titleBudget = Math.max(1, inner - 2);
	const rawTitle = `${prTitle} ${repoSuffix}`;
	return visibleWidth(rawTitle) > titleBudget ? `${truncateToWidth(rawTitle, titleBudget, "…")}${LINK_CLOSE}` : rawTitle;
}

const NOTICE_COLORS: Record<PrNoticeLevel, "text" | "warning" | "error"> = {
	info: "text",
	warning: "warning",
	error: "error",
};

/** Render one transcript notice in the same house box as PR event cards, wrapping long text. */
export function renderPrNoticeCard(details: PrNoticeDetails, theme: Theme): Component {
	return {
		invalidate() {},
		render(width: number): string[] {
			const color = NOTICE_COLORS[details.level] ?? "text";
			if (width < MIN_BOX_WIDTH) {
				const prefix = details.pr ? `${icon(...ICON_WATCH)} #${details.pr.number}: ` : `${icon(...ICON_WATCH)} `;
				return [truncateToWidth(theme.fg(color, `${prefix}${details.message}`), Math.max(1, width), "…")];
			}

			const paintFrame = (text: string) => theme.fg(HOUSE_COLOR, text);
			const bgAnsi = theme.getBgAnsi(HOUSE_BG);
			const fill = (row: string) => groundRow(row, bgAnsi);
			const inner = width - 2;
			const padTo = Math.max(1, inner - PAD_X * 2);
			const row = (line: string) => railRow({ line, paint: paintFrame, padX: PAD_X, padTo, bg: fill });

			const rows: string[] = [
				fill(
					labelRuleRow({
						width,
						paint: paintFrame,
						cornerL: CORNER_TL,
						cornerR: CORNER_TR,
						label: cardTitle(details.pr, theme, inner),
						side: "left",
						padLabel: true,
					}),
				),
			];
			for (const line of wrapTextWithAnsi(theme.fg(color, details.message), padTo)) rows.push(row(line));
			if (details.detail) {
				for (const line of wrapTextWithAnsi(theme.fg("dim", details.detail), padTo)) rows.push(row(line));
			}
			rows.push(fill(labelRuleRow({ width, paint: paintFrame, cornerL: CORNER_BL, cornerR: CORNER_BR })));
			return rows;
		},
	};
}

/**
 * Render one PR event notification card in the shared house box style:
 * `mdLink` blue rules, rails, and bold clickable title on `userMessageBg`.
 * Left-clicking anywhere on the card toggles its expanded details (leaving
 * drag/selection, wheel scrolling, and modified clicks untouched).
 */
export function renderPrEventCard(
	details: PrEventMessageDetails,
	expanded: boolean,
	theme: Theme,
	onToggle?: (nextExpanded: boolean) => void,
): Component {
	let isExpanded = expanded;
	const expandable = hasExpandableContent(details);

	return {
		invalidate() {},
		handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
			if (!expandable) return undefined;
			if (event.type !== "click" || event.button !== "left") return undefined;
			if (event.ctrl || event.alt || event.shift) return undefined;
			isExpanded = !isExpanded;
			onToggle?.(isExpanded);
			return { handled: true, render: true };
		},
		render(width: number): string[] {
			if (width < MIN_BOX_WIDTH) {
				const summary = details.cleanReview
					? "review passed"
					: details.events.map((event) => describeEvent(event, details.prState)).join(", ");
				const compact = `${icon(...ICON_WATCH)} #${details.pr.number}: ${summary}`;
				return [truncateToWidth(theme.fg(HOUSE_COLOR, compact), Math.max(1, width), "…")];
			}

			const paintFrame = (text: string) => theme.fg(HOUSE_COLOR, text);
			const bgAnsi = theme.getBgAnsi(HOUSE_BG);
			const fill = (row: string) => groundRow(row, bgAnsi);
			const inner = width - 2;
			const padTo = Math.max(1, inner - PAD_X * 2);
			const row = (line: string) => railRow({ line, paint: paintFrame, padX: PAD_X, padTo, bg: fill });

			const title = cardTitle(details.pr, theme, inner);
			const rows: string[] = [
				fill(
					labelRuleRow({
						width,
						paint: paintFrame,
						cornerL: CORNER_TL,
						cornerR: CORNER_TR,
						label: title,
						side: "left",
						padLabel: true,
					}),
				),
			];

			if (details.cleanReview) {
				rows.push(
					row(`${theme.fg("success", "✓")} ${theme.fg("text", "Automated review completed with no findings")}`),
				);
			}

			for (const event of details.events) {
				rows.push(row(`${theme.fg(HOUSE_COLOR, "•")} ${theme.fg("text", describeEvent(event, details.prState))}`));
				if (isExpanded) {
					if (event.detail?.kind === "comment") {
						const firstLines = event.detail.body.split(/\r?\n/).filter((l) => l.trim()).slice(0, 4);
						for (const line of firstLines) {
							rows.push(row(`  ${theme.fg("muted", line.trim())}`));
						}
					} else if (event.detail?.kind === "review") {
						if (event.detail.comments.length > 0) {
							for (const comment of event.detail.comments.slice(0, 10)) {
								const loc = comment.path ? (comment.line ? `${comment.path}:${comment.line}` : comment.path) : "PR";
								const rawFirst = comment.body.split(/\r?\n/).find((l) => l.trim())?.trim() ?? "";
								const preview = cleanReviewPreviewLine(rawFirst);
								rows.push(row(`  ${theme.fg("muted", `${loc}: ${preview}`)}`));
							}
						} else if (event.detail.body) {
							const bodyLines = event.detail.body
								.split(/\r?\n/)
								.map(cleanReviewPreviewLine)
								.filter(Boolean)
								.slice(0, 4);
							for (const line of bodyLines) {
								rows.push(row(`  ${theme.fg("muted", line)}`));
							}
						}
					} else if (event.detail?.kind === "check_suite") {
						for (const run of event.detail.failedRuns.slice(0, 5)) {
							rows.push(row(`  ${theme.fg("warning", `${run.name}: ${run.conclusion ?? "failed"}`)}`));
						}
					}
					if (event.apiUrl) {
						rows.push(row(`  ${theme.fg("dim", event.apiUrl)}`));
					}
					if (event.time) {
						rows.push(row(`  ${theme.fg("dim", event.time)}`));
					}
				}
			}

			const stateText = describePrState(details.prState);
			if (stateText) {
				rows.push(row(`${theme.fg("muted", "State:")} ${theme.fg("text", stateText)}`));
			}

			if (details.stoppedReason) {
				rows.push(row(theme.fg("dim", details.stoppedReason)));
			}

			rows.push(
				fill(
					labelRuleRow({
						width,
						paint: paintFrame,
						cornerL: CORNER_BL,
						cornerR: CORNER_BR,
					}),
				),
			);

			return rows;
		},
	};
}

function baseToolName(toolName: string): string {
	return toolName.toLowerCase().split(/[.:/]/).pop() ?? toolName.toLowerCase();
}

function extractBashCommand(input: unknown): string | undefined {
	if (!input || typeof input !== "object") return undefined;
	const record = input as { command?: unknown };
	return typeof record.command === "string" ? record.command : undefined;
}

function extractTextContent(content: unknown): string {
	if (!Array.isArray(content)) return "";
	const parts: string[] = [];
	for (const block of content) {
		if (
			typeof block === "object" &&
			block !== null &&
			(block as { type?: unknown }).type === "text" &&
			typeof (block as { text?: unknown }).text === "string"
		) {
			parts.push((block as { text: string }).text);
		}
	}
	return parts.join("\n");
}

/**
 * Extract the pull requests that should be watched when starting, reloading,
 * or navigating to a session branch.
 *
 * Uses the latest persisted `pr-watch-state` entry when present (so explicit
 * `/unwatch-pr` choices survive reload). If no state entry exists yet on the
 * branch and `autoWatch` is enabled, recovers in-scope PRs created earlier in
 * the branch's bash tool history.
 */
export function extractWatchesFromBranch(
	entries: readonly unknown[],
	cwd: string,
	config: Pick<PrWatchConfig, "autoWatch" | "owners" | "paths">,
): { source: "state" | "history" | "none"; prs: PullRequestRef[]; fallbackPrs: PullRequestRef[] } {
	let hasExplicitState = false;
	let savedUrls: string[] = [];
	let savedFallbackUrls: string[] = [];
	const bashCommands = new Map<string, string>();
	const discovered = new Map<string, PullRequestRef>();
	const discoveredFallback = new Map<string, PullRequestRef>();

	for (const rawEntry of entries) {
		if (!rawEntry || typeof rawEntry !== "object") continue;
		const entry = rawEntry as Record<string, unknown>;

		if (entry.type === "custom" && entry.customType === STATE_ENTRY_TYPE) {
			const data = entry.data as { urls?: unknown; fallbackUrls?: unknown } | undefined;
			if (data && Array.isArray(data.urls)) {
				hasExplicitState = true;
				savedUrls = data.urls.filter((item): item is string => typeof item === "string");
				savedFallbackUrls = Array.isArray(data.fallbackUrls)
					? data.fallbackUrls.filter((item): item is string => typeof item === "string")
					: [];
			}
			continue;
		}

		if (entry.type !== "message" || !entry.message || typeof entry.message !== "object") continue;
		const message = entry.message as Record<string, unknown>;

		if (message.role === "assistant" && Array.isArray(message.content)) {
			for (const block of message.content) {
				if (!block || typeof block !== "object") continue;
				const call = block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown };
				if (call.type !== "toolCall" || typeof call.id !== "string" || typeof call.name !== "string") continue;
				if (baseToolName(call.name) !== "bash") continue;
				const cmd = extractBashCommand(call.arguments);
				if (cmd) bashCommands.set(call.id, cmd);
			}
		} else if (message.role === "toolResult") {
			if (message.isError || typeof message.toolName !== "string" || baseToolName(message.toolName) !== "bash") {
				continue;
			}
			if (typeof message.toolCallId !== "string") continue;
			const command = bashCommands.get(message.toolCallId);
			if (!command) continue;
			const kind = detectPrCommand(command);
			if (!kind) continue;
			for (const pr of extractPrsFromCommandResult(kind, extractTextContent(message.content), command)) {
				if (config.autoWatch && matchesAutoWatchScope(pr, cwd, config)) {
					discovered.set(pr.url.toLowerCase(), pr);
				} else {
					discoveredFallback.set(pr.url.toLowerCase(), pr);
				}
			}
		}
	}

	const parseUnique = (urls: string[]): PullRequestRef[] => {
		const out: PullRequestRef[] = [];
		const seen = new Set<string>();
		for (const url of urls) {
			const parsed = parsePullRequestUrl(url);
			if (!parsed) continue;
			const key = parsed.url.toLowerCase();
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(parsed);
		}
		return out;
	};

	if (hasExplicitState) {
		return {
			source: "state",
			prs: parseUnique(savedUrls),
			fallbackPrs: parseUnique(savedFallbackUrls),
		};
	}

	if (discovered.size > 0 || discoveredFallback.size > 0) {
		return {
			source: "history",
			prs: [...discovered.values()],
			fallbackPrs: [...discoveredFallback.values()],
		};
	}

	return { source: "none", prs: [], fallbackPrs: [] };
}

export interface CreatePrWatchOptions {
	configPath?: string;
	deps?: WatcherDeps;
}

export function createPrWatchExtension(options: CreatePrWatchOptions = {}): (pi: ExtensionAPI) => void {
	return function prWatchExtension(pi: ExtensionAPI): void {
		let config: PrWatchConfig = defaultConfig();
		let latestCtx: ExtensionContext | null = null;
		let lastConfigProblem: string | null = null;
		let restoreGeneration = 0;
		let branchLookupGeneration = 0;
		/** URLs subscribed automatically from `gh pr create`/`ready` so startup errors wake the model. */
		const autoSubscribed = new Set<string>();
		/** Opened/requested PRs displayed as `#N` link-only (no Event Streams access or outside auto-watch scope). */
		const fallbackPrs = new Map<string, PullRequestRef>();
		/** Open PR for the current working directory's git branch, if any. */
		let branchPr: PullRequestRef | null = null;

		function visibleFallbacks(): PullRequestRef[] {
			const list = [...fallbackPrs.values()];
			if (branchPr) list.push(branchPr);
			return list;
		}

		function updateStatus(ctx: ExtensionContext | null = latestCtx): void {
			if (!ctx) return;
			const text = prWatchStatusText(manager.list(), visibleFallbacks());
			ctx.ui.setStatus(STATUS_ID, text ? ctx.ui.theme.fg("mdLink", text) : undefined);
		}

		function persistState(): void {
			const state: PrWatchSessionState = {
				urls: manager.list().map((entry) => entry.pr.url),
			};
			if (fallbackPrs.size > 0) {
				state.fallbackUrls = [...fallbackPrs.values()].map((pr) => pr.url);
			}
			pi.appendEntry<PrWatchSessionState>(STATE_ENTRY_TYPE, state);
		}

		/** Post a transcript notice the model never sees. */
		function notify(
			message: string,
			level: PrNoticeLevel = "info",
			ctx: ExtensionContext | null = latestCtx,
			extra: { pr?: PullRequestRef; detail?: string } = {},
		): void {
			if (!ctx?.hasUI) return;
			const details: PrNoticeDetails = { message, level };
			if (extra.pr) details.pr = extra.pr;
			if (extra.detail) details.detail = extra.detail;
			pi.appendEntry<PrNoticeDetails>(NOTICE_ENTRY_TYPE, details);
		}

		function notifyPr(
			pr: PullRequestRef,
			message: string,
			level: PrNoticeLevel = "info",
			ctx: ExtensionContext | null = latestCtx,
			detail?: string,
		): void {
			notify(message, level, ctx, { pr, detail });
		}

		function reloadConfig(ctx: ExtensionContext): void {
			const loaded = loadPrWatchConfig(options.configPath ?? configPath());
			config = loaded.config;
			if (loaded.problem && loaded.problem !== lastConfigProblem) {
				notify(loaded.problem, "warning", ctx);
			}
			lastConfigProblem = loaded.problem;
		}

		function refreshBranchPr(ctx: ExtensionContext): void {
			const myGen = ++branchLookupGeneration;
			const cwd = ctx.cwd;
			const snapshotConfig = config;
			void manager.lookupBranchPr(cwd, snapshotConfig).then((found) => {
				if (myGen !== branchLookupGeneration) return;
				branchPr = found;
				updateStatus();
			});
		}

		async function restoreFromBranch(ctx: ExtensionContext): Promise<void> {
			const myGen = ++restoreGeneration;
			autoSubscribed.clear();
			fallbackPrs.clear();
			branchPr = null;
			manager.stopAll();
			updateStatus(ctx);

			const entries = ctx.sessionManager?.getBranch?.() ?? [];
			const { source, prs, fallbackPrs: savedFallbacks } = extractWatchesFromBranch(entries, ctx.cwd, config);
			if (prs.length === 0 && savedFallbacks.length === 0) return;

			const [watchChecks, fallbackChecks] = await Promise.all([
				Promise.all(prs.map(async (pr) => ({ pr, open: await manager.checkPrOpen(pr, config) }))),
				Promise.all(savedFallbacks.map(async (pr) => ({ pr, open: await manager.checkPrOpen(pr, config) }))),
			]);
			if (myGen !== restoreGeneration) return;

			let pruned = false;
			let restoredAny = false;
			for (const { pr, open } of watchChecks) {
				if (!open) {
					pruned = true;
					continue;
				}
				if (manager.watch(pr, config) === "started") {
					restoredAny = true;
				}
			}
			for (const { pr, open } of fallbackChecks) {
				if (!open) {
					pruned = true;
					continue;
				}
				if (!manager.isWatching(pr.url)) {
					fallbackPrs.set(pr.url.toLowerCase(), pr);
					restoredAny = true;
				}
			}
			updateStatus(ctx);

			if ((source === "history" && restoredAny) || (source === "state" && pruned)) {
				persistState();
			}
		}

		const manager = new PrWatchManager(
			{
				onChange() {
					updateStatus();
				},
				onEventBatch(pr, events, meta) {
					if (meta.stoppedReason) {
						const key = pr.url.toLowerCase();
						autoSubscribed.delete(key);
						fallbackPrs.delete(key);
						if (branchPr && branchPr.url.toLowerCase() === key) branchPr = null;
						updateStatus();
						persistState();
					}
					const content = formatEventBatchMessage(pr, events, meta);
					const details: PrEventMessageDetails = {
						pr,
						events,
						prState: meta.prState,
						stoppedReason: meta.stoppedReason,
					};
					pi.sendMessage(
						{
							customType: CUSTOM_MESSAGE_TYPE,
							content,
							display: true,
							details,
						},
						{
							triggerTurn: true,
							deliverAs: "followUp",
						},
					);
				},
				onReviewCompletedClean(pr, snapshot) {
					const content = formatCleanReviewMessage(pr, snapshot);
					const details: PrEventMessageDetails = {
						pr,
						events: [],
						prState: snapshot,
						cleanReview: true,
					};
					pi.sendMessage(
						{
							customType: CUSTOM_MESSAGE_TYPE,
							content,
							display: true,
							details,
						},
						{
							triggerTurn: true,
							deliverAs: "followUp",
						},
					);
				},
				onQuietEvent(pr, event, note) {
					notifyPr(pr, note ?? describeEvent(event));
				},
				onTimeout(pr, timeout) {
					autoSubscribed.delete(pr.url.toLowerCase());
					persistState();
					notifyPr(pr, `Stopped watching after timeout (${timeout}). Use /watch-pr to resume.`);
				},
				onError(pr, message, meta) {
					const key = pr.url.toLowerCase();
					const wasAuto = autoSubscribed.delete(key);
					fallbackPrs.set(key, pr);
					updateStatus();
					persistState();
					if (meta.noAccess) {
						notifyPr(pr, `GitHub Event Streams unavailable — showing #${pr.number} link only.`, "info", latestCtx, message);
					} else {
						notifyPr(pr, "PR watch stopped.", "warning", latestCtx, message);
					}
					pi.sendMessage(
						{
							customType: CUSTOM_MESSAGE_TYPE,
							content: formatWatchErrorMessage(pr, message),
							display: false,
						},
						{
							triggerTurn: wasAuto,
							deliverAs: "followUp",
						},
					);
				},
				onEnded(pr) {
					autoSubscribed.delete(pr.url.toLowerCase());
					persistState();
					notifyPr(pr, "PR event stream ended.");
				},
			},
			options.deps,
		);

		const cardExpanded = new WeakMap<object, { expanded: boolean; baseExpanded: boolean }>();

		pi.registerMessageRenderer<PrEventMessageDetails>(CUSTOM_MESSAGE_TYPE, (message, renderOptions, theme) => {
			const details = message.details;
			if (!details || !details.pr || !Array.isArray(details.events)) return undefined;

			// Keep per-card click toggles across theme/layout rebuilds, while letting
			// global Ctrl+O (`renderOptions.expanded` changing) reset the override.
			const saved = cardExpanded.get(details);
			let effectiveExpanded = renderOptions.expanded;
			if (saved) {
				if (saved.baseExpanded === renderOptions.expanded) {
					effectiveExpanded = saved.expanded;
				} else {
					cardExpanded.delete(details);
				}
			}

			return renderPrEventCard(details, effectiveExpanded, theme, (nextExpanded) => {
				cardExpanded.set(details, { expanded: nextExpanded, baseExpanded: renderOptions.expanded });
			});
		});

		pi.registerEntryRenderer<PrNoticeDetails>(NOTICE_ENTRY_TYPE, (entry, _renderOptions, theme) => {
			const details = entry.data;
			if (!details || typeof details.message !== "string") return undefined;
			return renderPrNoticeCard(details, theme);
		});

		pi.on("session_start", async (_event, ctx) => {
			latestCtx = ctx;
			refreshIconsForSession(ctx);
			reloadConfig(ctx);
			refreshBranchPr(ctx);
			await restoreFromBranch(ctx);
		});

		pi.on("session_tree", async (_event, ctx) => {
			latestCtx = ctx;
			reloadConfig(ctx);
			refreshBranchPr(ctx);
			await restoreFromBranch(ctx);
		});

		pi.on("session_shutdown", async () => {
			restoreGeneration++;
			branchLookupGeneration++;
			autoSubscribed.clear();
			fallbackPrs.clear();
			branchPr = null;
			manager.stopAll();
			updateStatus();
			latestCtx = null;
		});

		pi.on("tool_call", async (event, ctx) => {
			latestCtx = ctx;
			if (baseToolName(event.toolName) !== "bash") return undefined;
			const command = extractBashCommand(event.input);
			if (!command) return undefined;
			for (const action of detectPrActionCommands(command)) {
				manager.recordAgentAction(action.kind, action.prNumber, {
					toolCallId: event.toolCallId,
					pending: true,
				});
			}
			return undefined;
		});

		pi.on("tool_execution_end", async (event) => {
			if (event.toolCallId) {
				manager.settleAgentActions(event.toolCallId, !event.isError);
			}
		});

		pi.on("tool_result", async (event, ctx) => {
			latestCtx = ctx;
			if (event.toolCallId) {
				manager.settleAgentActions(event.toolCallId, !event.isError);
			}
			if (event.isError) return undefined;
			if (baseToolName(event.toolName) !== "bash") return undefined;

			const command = extractBashCommand(event.input);
			if (!command) return undefined;

			if (detectBranchOrPrChangeCommand(command)) {
				refreshBranchPr(ctx);
			}

			// Fallback when a host/test emits tool_result directly without a preceding tool_call.
			if (!event.toolCallId) {
				for (const action of detectPrActionCommands(command)) {
					manager.recordAgentAction(action.kind, action.prNumber);
				}
			}

			const kind = detectPrCommand(command);
			if (!kind) return undefined;

			const outputText = extractTextContent(event.content);
			const notes: string[] = [];
			for (const pr of extractPrsFromCommandResult(kind, outputText, command)) {
				const key = pr.url.toLowerCase();
				if (!config.autoWatch || !matchesAutoWatchScope(pr, ctx.cwd, config)) {
					if (!manager.isWatching(pr.url) && !fallbackPrs.has(key)) {
						fallbackPrs.set(key, pr);
						updateStatus(ctx);
						persistState();
					}
					continue;
				}

				fallbackPrs.delete(key);
				if (manager.watch(pr, config) !== "started") continue;

				autoSubscribed.add(key);
				persistState();
				notifyPr(pr, "Watching for GitHub PR events.", "info", ctx);
				notes.push(formatAutoSubscribeNote(pr, config.events));
			}
			if (notes.length === 0) return undefined;

			const nextContent = [
				...event.content,
				...notes.map((note) => ({ type: "text" as const, text: `\n${note}` })),
			];
			return event.structuredContent !== undefined
				? { content: nextContent, structuredContent: event.structuredContent }
				: { content: nextContent };
		});

		pi.registerCommand("watch-pr", {
			description: "Subscribe to GitHub Event Streams for a pull request (/watch-pr [url|#number|list])",
			handler: async (args, ctx) => {
				latestCtx = ctx;
				reloadConfig(ctx);
				const trimmed = args.trim();

				if (trimmed === "list" || trimmed === "status") {
					const active = manager.list();
					const linksOnly = visibleFallbacks().filter((pr) => !manager.isWatching(pr.url));
					if (active.length === 0 && linksOnly.length === 0) {
						notify("Not watching any pull requests.", "info", ctx);
						return;
					}
					const parts: string[] = [];
					if (active.length > 0) {
						const summary = active
							.map((entry) => {
								const badge = formatPrStateBadge(entry.snapshot);
								const state = badge ? badge : entry.attached ? "listening" : "connecting";
								return `${entry.pr.short} (${state})`;
							})
							.join(", ");
						parts.push(`Watching: ${summary}`);
					}
					if (linksOnly.length > 0) {
						parts.push(`Link only: ${linksOnly.map((pr) => pr.short).join(", ")}`);
					}
					notify(parts.join(" | "), "info", ctx);
					return;
				}

				const pr = await manager.resolvePr(ctx.cwd, trimmed || undefined, config);
				if (!pr) {
					notify(
						trimmed
							? `Could not resolve pull request "${trimmed}". Pass a full GitHub PR URL or run from a repo with that PR.`
							: "No pull request found for the current branch. Pass a GitHub PR URL or PR number.",
						"warning",
						ctx,
					);
					return;
				}

				fallbackPrs.delete(pr.url.toLowerCase());
				const result = manager.watch(pr, config);
				if (result === "already-watching") {
					notifyPr(pr, "Already watching.", "info", ctx);
				} else {
					persistState();
					notifyPr(pr, "Watching for GitHub PR events.", "info", ctx);
				}
			},
		});

		pi.registerCommand("unwatch-pr", {
			description: "Stop watching pull request event streams (/unwatch-pr [url|#number|all])",
			getArgumentCompletions: (prefix) => {
				const active = manager.list();
				if (active.length === 0) return null;
				const items = [
					...active.map((entry) => ({
						value: entry.pr.short,
						label: entry.pr.short,
						description: entry.pr.url,
					})),
					{ value: "all", label: "all", description: "Stop watching all pull requests" },
				];
				const needle = prefix.trim().toLowerCase();
				const filtered = needle
					? items.filter((item) => item.value.toLowerCase().includes(needle))
					: items;
				return filtered.length > 0 ? filtered : null;
			},
			handler: async (args, ctx) => {
				latestCtx = ctx;
				const trimmed = args.trim();
				const active = manager.list();

				if (active.length === 0 && fallbackPrs.size === 0) {
					notify("Not watching any pull requests.", "info", ctx);
					return;
				}

				if (trimmed.toLowerCase() === "all") {
					const stopped = manager.stopAll();
					autoSubscribed.clear();
					fallbackPrs.clear();
					updateStatus(ctx);
					persistState();
					notify(`Stopped watching ${stopped.length} pull request${stopped.length === 1 ? "" : "s"}.`, "info", ctx);
					return;
				}

				if (!trimmed) {
					if (active.length === 1) {
						const stopped = manager.unwatch(active[0].pr.url);
						if (stopped) {
							autoSubscribed.delete(stopped.url.toLowerCase());
							persistState();
							notifyPr(stopped, "Stopped watching.", "info", ctx);
						}
						return;
					}
					if (active.length === 0 && fallbackPrs.size > 0) {
						fallbackPrs.clear();
						updateStatus(ctx);
						persistState();
						notify("Cleared fallback PR links.", "info", ctx);
						return;
					}
					const names = active.map((entry) => entry.pr.short).join(", ");
					notify(`Multiple PRs watched (${names}). Run /unwatch-pr <owner/repo#number|all>.`, "info", ctx);
					return;
				}

				const stopped = manager.unwatch(trimmed);
				if (stopped) {
					autoSubscribed.delete(stopped.url.toLowerCase());
					fallbackPrs.delete(stopped.url.toLowerCase());
					updateStatus(ctx);
					persistState();
					notifyPr(stopped, "Stopped watching.", "info", ctx);
				} else {
					const names = active.map((entry) => entry.pr.short).join(", ");
					notify(`No unique active watch matched "${trimmed}". Active: ${names}`, "warning", ctx);
				}
			},
		});
	};
}

export default createPrWatchExtension();
