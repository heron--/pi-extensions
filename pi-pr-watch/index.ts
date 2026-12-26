import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import type { Component } from "@earendil-works/pi-tui";
import { truncateToWidth } from "@earendil-works/pi-tui";
import { CORNER_BL, CORNER_BR, CORNER_TL, CORNER_TR, groundRow, labelRuleRow, railRow } from "../lib/box.ts";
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
	detectPrCommand,
	extractPrFromCommandResult,
	formatAutoSubscribeNote,
	formatEventBatchMessage,
	type PullRequestEvent,
	type PullRequestRef,
	type PullRequestStateSummary,
} from "./events.ts";
import { PrWatchManager, type WatchedPrInfo, type WatcherDeps } from "./watcher.ts";

export const STATUS_ID = "pr-watch";
export const CUSTOM_MESSAGE_TYPE = "pr-watch-event";

const ICON_WATCH = ["\u{f407}", "●"] as const; // nf-oct-git_pull_request
const MIN_BOX_WIDTH = 20;
const PAD_X = 1;

export interface PrEventMessageDetails {
	pr: PullRequestRef;
	events: PullRequestEvent[];
	prState?: PullRequestStateSummary;
	stoppedReason?: string;
}

/**
 * Footer status text for the active watches, icon included, or undefined when
 * no pull requests are watched.
 */
export function prWatchStatusText(watches: readonly WatchedPrInfo[]): string | undefined {
	if (watches.length === 0) return undefined;
	const glyph = icon(...ICON_WATCH);
	if (watches.length === 1) return `${glyph} watching #${watches[0].pr.number}`;
	return `${glyph} watching ${watches.length} PRs`;
}

/** Render one PR event notification card inside the transcript box language. */
export function renderPrEventCard(
	details: PrEventMessageDetails,
	expanded: boolean,
	theme: Theme,
	expandHint?: string,
): Component {
	return {
		invalidate() {},
		render(width: number): string[] {
			if (width < MIN_BOX_WIDTH) {
				const compact = `${icon(...ICON_WATCH)} #${details.pr.number}: ${details.events.map(describeEvent).join(", ")}`;
				return [truncateToWidth(theme.fg("accent", compact), Math.max(1, width), "…")];
			}

			const paintBorder = (text: string) => theme.fg("borderMuted", text);
			const bgAnsi = theme.getBgAnsi("customMessageBg");
			const fill = (row: string) => groundRow(row, bgAnsi);
			const padTo = Math.max(1, width - 2 - PAD_X * 2);

			const title = `${theme.fg("accent", icon(...ICON_WATCH))} ${theme.fg("accent", `PR #${details.pr.number}`)} ${theme.fg("muted", `· ${details.pr.owner}/${details.pr.repo}`)}`;
			const rows: string[] = [
				fill(
					labelRuleRow({
						width,
						paint: paintBorder,
						cornerL: CORNER_TL,
						cornerR: CORNER_TR,
						label: title,
						side: "left",
					}),
				),
			];

			let hasExpandableMeta = false;
			for (const event of details.events) {
				const bullet = `${theme.fg("accent", "•")} ${theme.fg("text", describeEvent(event))}`;
				rows.push(fill(railRow({ line: bullet, paint: paintBorder, padX: PAD_X, padTo })));
				if (event.apiUrl || event.time) hasExpandableMeta = true;
				if (expanded) {
					if (event.apiUrl) {
						rows.push(
							fill(
								railRow({
									line: `  ${theme.fg("dim", event.apiUrl)}`,
									paint: paintBorder,
									padX: PAD_X,
									padTo,
								}),
							),
						);
					}
					if (event.time) {
						rows.push(
							fill(
								railRow({
									line: `  ${theme.fg("dim", event.time)}`,
									paint: paintBorder,
									padX: PAD_X,
									padTo,
								}),
							),
						);
					}
				}
			}

			const stateText = describePrState(details.prState);
			if (stateText) {
				rows.push(
					fill(
						railRow({
							line: `${theme.fg("muted", "State:")} ${theme.fg("text", stateText)}`,
							paint: paintBorder,
							padX: PAD_X,
							padTo,
						}),
					),
				);
			}

			if (details.stoppedReason) {
				rows.push(
					fill(
						railRow({
							line: theme.fg("dim", details.stoppedReason),
							paint: paintBorder,
							padX: PAD_X,
							padTo,
						}),
					),
				);
			}

			const bottomLabel = !expanded && hasExpandableMeta && expandHint ? expandHint : undefined;
			rows.push(
				fill(
					labelRuleRow({
						width,
						paint: paintBorder,
						cornerL: CORNER_BL,
						cornerR: CORNER_BR,
						label: bottomLabel,
						side: "right",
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

export interface CreatePrWatchOptions {
	configPath?: string;
	deps?: WatcherDeps;
}

export function createPrWatchExtension(options: CreatePrWatchOptions = {}): (pi: ExtensionAPI) => void {
	return function prWatchExtension(pi: ExtensionAPI): void {
		let config: PrWatchConfig = defaultConfig();
		let latestCtx: ExtensionContext | null = null;
		let lastConfigProblem: string | null = null;

		function updateStatus(ctx: ExtensionContext | null = latestCtx): void {
			if (!ctx) return;
			const text = prWatchStatusText(manager.list());
			ctx.ui.setStatus(STATUS_ID, text ? ctx.ui.theme.fg("accent", text) : undefined);
		}

		function notify(message: string, type: "info" | "warning" | "error" = "info", ctx: ExtensionContext | null = latestCtx): void {
			if (ctx?.hasUI) ctx.ui.notify(message, type);
		}

		function reloadConfig(ctx: ExtensionContext): void {
			const loaded = loadPrWatchConfig(options.configPath ?? configPath());
			config = loaded.config;
			if (loaded.problem && loaded.problem !== lastConfigProblem) {
				notify(loaded.problem, "warning", ctx);
			}
			lastConfigProblem = loaded.problem;
		}

		const manager = new PrWatchManager(
			{
				onChange() {
					updateStatus();
				},
				onEventBatch(pr, events, meta) {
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
					if (meta.stoppedReason) {
						notify(`${pr.short}: ${meta.stoppedReason}`, "info");
					}
				},
				onQuietEvent(pr, event) {
					notify(`${pr.short}: ${describeEvent(event)}`, "info");
				},
				onTimeout(pr, timeout) {
					notify(`Stopped watching ${pr.short} after timeout (${timeout}). Use /watch-pr to resume.`, "info");
				},
				onError(pr, message) {
					notify(`PR watch stopped for ${pr.short}: ${message}`, "warning");
				},
				onEnded(pr) {
					notify(`PR event stream ended for ${pr.short}.`, "info");
				},
			},
			options.deps,
		);

		pi.registerMessageRenderer<PrEventMessageDetails>(CUSTOM_MESSAGE_TYPE, (message, renderOptions, theme) => {
			const details = message.details;
			if (!details || !details.pr || !Array.isArray(details.events)) return undefined;
			const hint =
				typeof renderOptions.keyHint === "function"
					? renderOptions.keyHint("app.tools.expand", "to expand")
					: theme.fg("dim", "Ctrl+O to expand");
			return renderPrEventCard(details, renderOptions.expanded, theme, hint);
		});

		pi.on("session_start", async (event, ctx) => {
			if (event.reason && event.reason !== "startup") manager.stopAll();
			latestCtx = ctx;
			refreshIconsForSession(ctx);
			reloadConfig(ctx);
			updateStatus(ctx);
		});

		pi.on("session_shutdown", async () => {
			manager.stopAll();
			updateStatus();
			latestCtx = null;
		});

		pi.on("tool_result", async (event, ctx) => {
			latestCtx = ctx;
			if (event.isError || !config.autoWatch) return undefined;
			if (baseToolName(event.toolName) !== "bash") return undefined;

			const command = extractBashCommand(event.input);
			if (!command) return undefined;
			const kind = detectPrCommand(command);
			if (!kind) return undefined;

			const outputText = extractTextContent(event.content);
			const pr = extractPrFromCommandResult(kind, outputText, command);
			if (!pr) return undefined;
			if (!matchesAutoWatchScope(pr, ctx.cwd, config)) return undefined;

			const started = manager.watch(pr, config);
			if (started !== "started") return undefined;

			notify(`Watching ${pr.short} for GitHub PR events`, "info", ctx);
			const note = formatAutoSubscribeNote(pr, config.events);
			const nextContent = [
				...event.content,
				{ type: "text" as const, text: `\n${note}` },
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
					if (active.length === 0) {
						notify("Not watching any pull requests.", "info", ctx);
						return;
					}
					const summary = active
						.map((entry) => `${entry.pr.short} (${entry.attached ? "listening" : "connecting"})`)
						.join(", ");
					notify(`Watching: ${summary}`, "info", ctx);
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

				const result = manager.watch(pr, config);
				if (result === "already-watching") {
					notify(`Already watching ${pr.short}.`, "info", ctx);
				} else {
					notify(`Watching ${pr.short} for GitHub PR events.`, "info", ctx);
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

				if (active.length === 0) {
					notify("Not watching any pull requests.", "info", ctx);
					return;
				}

				if (trimmed.toLowerCase() === "all") {
					const stopped = manager.stopAll();
					notify(`Stopped watching ${stopped.length} pull request${stopped.length === 1 ? "" : "s"}.`, "info", ctx);
					return;
				}

				if (!trimmed) {
					if (active.length === 1) {
						const stopped = manager.unwatch(active[0].pr.url);
						if (stopped) notify(`Stopped watching ${stopped.short}.`, "info", ctx);
						return;
					}
					const names = active.map((entry) => entry.pr.short).join(", ");
					notify(`Multiple PRs watched (${names}). Run /unwatch-pr <owner/repo#number|all>.`, "info", ctx);
					return;
				}

				const stopped = manager.unwatch(trimmed);
				if (stopped) {
					notify(`Stopped watching ${stopped.short}.`, "info", ctx);
				} else {
					const names = active.map((entry) => entry.pr.short).join(", ");
					notify(`No unique active watch matched "${trimmed}". Active: ${names}`, "warning", ctx);
				}
			},
		});
	};
}

export default createPrWatchExtension();
