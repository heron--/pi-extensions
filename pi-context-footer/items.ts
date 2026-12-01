/**
 * Built-in items and status items: each turns current data into display text,
 * or null when its data is unavailable. Nothing here knows where an item sits
 * or how wide the terminal is; that is layout.ts and the frame's business.
 */

import type { ModelThinkingLevel, Usage } from "@earendil-works/pi-ai";
import type { ExtensionContext, SessionEntry, Theme } from "@earendil-works/pi-coding-agent";
import { basename } from "node:path";
import { paint } from "../lib/colors.ts";
import { icon } from "../lib/icons.ts";
import { paintThinkingLevel } from "../lib/thinking-colors.ts";
import type { BuiltinItemId, FooterColors, HostnameSettings, LayoutItem, StatusPresentation } from "./config.ts";
import type { PullRequest } from "./pull-request.ts";
import type { Repository } from "./repository.ts";
import { type FooterModules, type ModuleContext, statusText } from "./modules.ts";
import { clipToWidth } from "./status.ts";

/** Each icon as a Nerd Font glyph and its one-cell plain fallback (lib/icons.ts). */
const ICONS = {
	model: ["\u{f068c}", "▸"],
	folder: ["\uf115", "/"],
	repo: ["\u{f0ae3}", "*"], // nf-md-star_four_points_outline
	branch: ["\uf126", "⎇"],
	gauge: ["\uf1c0", "▤"],
	session: ["\u{f04f9}", "#"], // nf-md-tag
	host: ["\uf233", "@"], // nf-fa-server
} as const satisfies Record<string, readonly [string, string]>;

function iconFor(name: keyof typeof ICONS): string {
	const [nerdFont, plain] = ICONS[name];
	return icon(nerdFont, plain);
}

const GAUGE_WIDTH = 8;
const GAUGE_FILLED = "█";
const GAUGE_EMPTY = "░";
const GAUGE_WARN_PERCENT = 60;
const GAUGE_ALERT_PERCENT = 85;

/** OSC 8: wraps a label so terminals treat it as a link to `url`. */
const LINK_OPEN = "\x1b]8;;";
const LINK_CLOSE = "\x1b]8;;\x07";

/** Everything an item may draw from, gathered once per render. */
export interface ItemData {
	ctx: Pick<ExtensionContext, "model" | "thinkingLevel" | "getContextUsage" | "sessionManager">;
	theme: Theme;
	colors: FooterColors;
	branch: string | null;
	pullRequest: PullRequest | null;
	/** The repository holding the working directory, or null outside one or until known. */
	repository: Repository | null;
	hostname: string;
	hostnameSettings: HostnameSettings;
	tokens: TokenTotals;
	statuses: ReadonlyMap<string, string>;
	modules: FooterModules;
	moduleContext: ModuleContext;
	/** Keys named by the layout's status items, which the remaining-statuses item skips. */
	selectedStatusKeys: { has(key: string): boolean };
	/** Whether the thinking gloss is being driven by a repaint ticker. */
	animated: boolean;
}

export function formatTokens(count: number): string {
	if (count < 1_000) return count.toString();
	if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
	if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
	return `${(count / 1_000_000).toFixed(1)}M`;
}

export interface TokenTotals {
	/** Cache-inclusive input tokens. */
	input: number;
	output: number;
}

/**
 * Token totals across the whole session: every usage pi records — assistant
 * responses, usage a tool reported for itself, the calls behind a compaction
 * or branch summary, and standalone usage entries such as cache warming —
 * the same entries pi's own usage breakdown counts. It walks every entry
 * rather than the active branch, because an abandoned branch's requests were
 * still made. Recorded usage is not proof of billing.
 *
 * Sessions written by older pi versions have no standalone usage entries, and
 * may lack optional usage fields; missing usage or fields count as zero.
 */
export function tokenTotals(entries: readonly SessionEntry[]): TokenTotals {
	const totals: TokenTotals = { input: 0, output: 0 };
	const add = (usage: Partial<Usage> | undefined) => {
		if (!usage) return;
		totals.input += (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
		totals.output += usage.output ?? 0;
	};
	for (const entry of entries) {
		if (entry.type === "compaction" || entry.type === "branch_summary" || entry.type === "usage") {
			add(entry.usage);
			continue;
		}
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant" || entry.message.role === "toolResult") add(entry.message.usage);
	}
	return totals;
}

/**
 * Token totals, recomputed only when the session or its leaf changes.
 * `getEntries()` copies the whole session and every frame redraws, so walking
 * it per render scales with the transcript. Every append moves the leaf, so
 * the leaf id is a sound change marker; one cached result is enough.
 */
export function createTokenTotalsCache(): (sessionManager: ItemData["ctx"]["sessionManager"]) => TokenTotals {
	let key: string | null = null;
	let cached: TokenTotals = { input: 0, output: 0 };
	return (sessionManager) => {
		const next = `${sessionManager.getSessionId()}\0${sessionManager.getLeafId() ?? ""}`;
		if (next !== key) {
			cached = tokenTotals(sessionManager.getEntries());
			key = next;
		}
		return cached;
	};
}

function contextTone(colors: FooterColors["context"], percent: number | null) {
	if (percent === null) return colors.empty;
	if (percent >= GAUGE_ALERT_PERCENT) return colors.critical;
	if (percent >= GAUGE_WARN_PERCENT) return colors.warning;
	return colors.ok;
}

function renderGauge(theme: Theme, colors: FooterColors["context"], percent: number | null): string {
	if (percent === null) return paint(theme, colors.empty, GAUGE_EMPTY.repeat(GAUGE_WIDTH));
	const clamped = Math.max(0, Math.min(100, percent));
	const filledCount = Math.round((clamped / 100) * GAUGE_WIDTH);
	return paint(theme, contextTone(colors, percent), GAUGE_FILLED.repeat(filledCount))
		+ paint(theme, colors.empty, GAUGE_EMPTY.repeat(GAUGE_WIDTH - filledCount));
}

/**
 * The shared thinking scheme, except "off": themes may map `thinkingOff` to a
 * barely visible rule shade, and this label is the off state's only sign.
 */
function thinkingLabel(theme: Theme, colors: FooterColors, level: ModelThinkingLevel, animated: boolean): string {
	if (level === "off") return paint(theme, colors.thinkingOff, `thinking:${level}`);
	return paintThinkingLevel(theme, level, `thinking:${level}`, animated);
}

/** Whether the hostname is shown: the regex decides when there is one, else the switch. */
export function hostnameShown(settings: HostnameSettings, host: string): boolean {
	if (!host) return false;
	return settings.match ? settings.match.test(host) : settings.show;
}

/**
 * Expand a `nickname` template against a match of `hostname.match`, with
 * String.prototype.replace's reference syntax: `$1`…`$99` for numbered
 * groups, `$<name>` for named groups, `$&` for the whole match, and `$$` for a
 * literal dollar sign. A reference to a group that did not participate
 * expands to nothing; anything else after `$` is kept as written.
 */
function expandNickname(template: string, match: RegExpMatchArray): string {
	return template.replace(/\$(\$|&|<([^>]*)>|(\d{1,2}))/g, (whole, token: string, name?: string, index?: string) => {
		if (token === "$") return "$";
		if (token === "&") return match[0];
		if (name !== undefined) return match.groups && name in match.groups ? (match.groups[name] ?? "") : whole;
		const group = Number(index);
		return group > 0 && group < match.length ? (match[group] ?? "") : whole;
	});
}

/**
 * The label for `host`, first of:
 *
 * - its entry in `nicknames`, looked up by the full name and then by its
 *   first label (`devbox-17` for `devbox-17.corp.example`), case-insensitively;
 * - the `nickname` template expanded from `match`'s captures, when the pattern
 *   matches and the expansion is not blank;
 * - the hostname itself.
 */
export function hostnameLabel(settings: HostnameSettings, host: string): string {
	const full = host.toLowerCase();
	const short = full.split(".")[0] ?? full;
	const exact = settings.nicknames.get(full) ?? settings.nicknames.get(short);
	if (exact) return exact;
	if (settings.nickname && settings.match) {
		const match = host.match(settings.match);
		const label = match ? expandNickname(settings.nickname, match).trim() : "";
		if (label) return label;
	}
	return host;
}

/**
 * The directory item. Outside a repository, the folder icon and the directory
 * name. Inside one, the four-pointed star and the repository name, then —
 * below the root — the folder icon and the current directory's name only,
 * not the path between.
 */
function directoryLabel(theme: Theme, colors: FooterColors, cwd: string, repository: Repository | null): string {
	const folder = (name: string) => paint(theme, colors.directory, `${iconFor("folder")} ${name}`);
	if (!repository) return folder(basename(cwd) || cwd);
	const repo = paint(theme, colors.repo, `${iconFor("repo")} ${repository.name}`);
	return repository.subdir ? `${repo} ${folder(basename(repository.subdir))}` : repo;
}

function renderBuiltin(id: BuiltinItemId, data: ItemData): string | null {
	const { ctx, theme, colors } = data;
	switch (id) {
		case "model": {
			const model = ctx.model?.name || ctx.model?.id || "no-model";
			return paint(theme, colors.model, `${iconFor("model")} ${model}`);
		}
		case "thinking":
			if (!ctx.model?.reasoning || !ctx.thinkingLevel) return null;
			return thinkingLabel(theme, colors, ctx.thinkingLevel, data.animated);
		case "directory":
			return directoryLabel(theme, colors, ctx.sessionManager.getCwd(), data.repository);
		case "context": {
			const usage = ctx.getContextUsage();
			const contextWindow = usage?.contextWindow ?? ctx.model?.contextWindow ?? 0;
			const percent = usage?.percent ?? null;
			const percentLabel = percent === null ? "?" : `${percent.toFixed(0)}%`;
			const tone = contextTone(colors.context, percent);
			return `${paint(theme, tone, iconFor("gauge"))} ${renderGauge(theme, colors.context, percent)} ${paint(theme, colors.context.text, `${percentLabel}/${formatTokens(contextWindow)}`)}`;
		}
		case "session-name": {
			const name = ctx.sessionManager.getSessionName();
			return name ? paint(theme, colors.sessionName, `${iconFor("session")} ${name}`) : null;
		}
		case "hostname":
			if (!hostnameShown(data.hostnameSettings, data.hostname)) return null;
			return paint(theme, colors.hostname, `${iconFor("host")} ${hostnameLabel(data.hostnameSettings, data.hostname)}`);
		case "branch":
			return data.branch ? paint(theme, colors.branch, `${iconFor("branch")} ${data.branch}`) : null;
		case "pull-request": {
			const pullRequest = data.pullRequest;
			if (!pullRequest) return null;
			return `${LINK_OPEN}${pullRequest.url}\x07${paint(theme, colors.pullRequest, `#${pullRequest.number}`)}${LINK_CLOSE}`;
		}
		case "tokens": {
			const { input, output } = data.tokens;
			if (!input && !output) return null;
			return paint(theme, colors.tokens, `⇡${formatTokens(input)} ⇣${formatTokens(output)}`);
		}
	}
}

/**
 * Normalized mode repaints status text in one color, since statuses arrive
 * styled for pi's own footer; producer mode keeps it. The width limit applies
 * to what is drawn.
 */
function present(text: string, style: StatusPresentation, theme: Theme): string {
	const painted = style.presentation === "normalized" ? paint(theme, style.color, text) : text;
	return clipToWidth(painted, style.maxWidth);
}

/** One item's display text, or null when its data is unavailable. */
export function renderItem(item: LayoutItem, data: ItemData): string | null {
	if (item.kind === "builtin") return renderBuiltin(item.id, data);

	if (item.kind === "status") {
		const text = statusText(item.key, data.statuses.get(item.key), item.presentation, data.modules, data.moduleContext);
		if (!text) return null;
		return present(text, item, data.theme);
	}

	// Remaining statuses: in key order, independent of publication order.
	const texts = [...data.statuses]
		.filter(([key]) => !data.selectedStatusKeys.has(key))
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
		.map(([key, published]) => statusText(key, published, item.presentation, data.modules, data.moduleContext))
		.filter((text) => text.length > 0);
	if (texts.length === 0) return null;
	return present(texts.join(" "), item, data.theme);
}

/** A stable id for visibility checks: a built-in name, `status:<key>`, or `remaining-statuses`. */
export function itemId(item: LayoutItem): string {
	if (item.kind === "builtin") return item.id;
	return item.kind === "status" ? `status:${item.key}` : "remaining-statuses";
}
