/**
 * Whether the extensions draw Nerd Font glyphs or plain fallbacks.
 *
 * A program cannot tell whether the terminal's font has Nerd Font glyphs: the
 * font is chosen by the terminal, often on another machine, and the cursor
 * advances the same whether a glyph is drawn or not. So the choice is explicit,
 * and shared, so every extension (and the statuses one publishes for another
 * to show) draws the same kind of icon:
 *
 *   - `<agent dir>/pi-icons/config.json`: { "icons": "auto" | "nerd-font" | "plain" }
 *   - `NERD_FONT=0` or `1` in the environment, which `"auto"` (the default) follows.
 *
 * With neither set, Nerd Font glyphs are drawn. Every plain fallback is one
 * cell wide, like the glyph it replaces, so layouts do not shift.
 *
 * Usage:
 *   import { icon, refreshIconsForSession } from "../lib/icons.ts";
 *
 *   refreshIconsForSession(ctx);           // at session_start
 *   icon("\u{f0ae3}", "*");               // the glyph or its fallback
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export type IconMode = "nerd-font" | "plain";
export const ICON_SETTINGS = ["auto", "nerd-font", "plain"] as const;
export type IconSetting = (typeof ICON_SETTINGS)[number];

/**
 * The mode a setting selects. `"auto"` (or no setting) follows `NERD_FONT`:
 * `0`, `false`, `no` or `off` choose plain icons; anything else, or nothing,
 * keeps Nerd Font glyphs.
 */
export function resolveIconMode(setting: IconSetting, env: NodeJS.ProcessEnv = process.env): IconMode {
	if (setting !== "auto") return setting;
	const value = env.NERD_FONT?.trim().toLowerCase();
	return value === "0" || value === "false" || value === "no" || value === "off" ? "plain" : "nerd-font";
}

/**
 * The shared icon config. It lives in pi's agent directory, beside the
 * extensions' own configs, and not under `<agent dir>/extensions/`, which
 * resolves into this checkout through the install symlinks.
 */
export function iconConfigPath(): string {
	return join(getAgentDir(), "pi-icons", "config.json");
}

function isMissing(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** Read the setting; anything unreadable or invalid is `"auto"` and a problem. */
export function loadIconSetting(path: string): { setting: IconSetting; problem: string | null } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (error) {
		if (isMissing(error)) return { setting: "auto", problem: null };
		return { setting: "auto", problem: `Could not read ${path}: ${describe(error)}` };
	}
	let config: unknown;
	try {
		config = JSON.parse(text);
	} catch (error) {
		return { setting: "auto", problem: `Could not parse ${path}: ${describe(error)}` };
	}
	if (typeof config !== "object" || config === null || Array.isArray(config)) {
		return { setting: "auto", problem: `${path}: expected a JSON object` };
	}
	const value = (config as Record<string, unknown>).icons;
	if (value === undefined) return { setting: "auto", problem: null };
	if (typeof value === "string" && (ICON_SETTINGS as readonly string[]).includes(value)) {
		return { setting: value as IconSetting, problem: null };
	}
	return { setting: "auto", problem: `${path}: "icons" must be one of ${ICON_SETTINGS.map((s) => `"${s}"`).join(", ")}` };
}

/**
 * Kept on globalThis because each extension that imports this file may get
 * its own module instance; sharing it gives every extension one decision and
 * reports a broken config once, not once per extension.
 */
interface IconState {
	mode?: IconMode;
	reportedProblem: string | null;
}

const STATE_KEY = Symbol.for("pi-extensions.icons");

function state(): IconState {
	const holder = globalThis as { [STATE_KEY]?: IconState };
	holder[STATE_KEY] ??= { reportedProblem: null };
	return holder[STATE_KEY];
}

/**
 * Re-read the setting and the environment. Returns a problem to show the user,
 * or null; a given problem is returned once, so several extensions refreshing
 * at session start produce one notification.
 */
export function refreshIcons(path = iconConfigPath(), env: NodeJS.ProcessEnv = process.env): string | null {
	const current = state();
	const { setting, problem } = loadIconSetting(path);
	current.mode = resolveIconMode(setting, env);
	if (problem === null || problem === current.reportedProblem) {
		current.reportedProblem = problem;
		return null;
	}
	current.reportedProblem = problem;
	return problem;
}

export function refreshIconsForSession(ctx: {
	hasUI: boolean;
	ui: { notify(message: string, type?: "info" | "warning" | "error"): void };
}): void {
	const problem = refreshIcons();
	if (problem && ctx.hasUI) ctx.ui.notify(problem, "warning");
}

/** The mode in effect, reading the setting on first use. */
export function iconMode(): IconMode {
	const current = state();
	if (current.mode === undefined) refreshIcons();
	return current.mode!;
}

/** The Nerd Font glyph, or its plain fallback when plain icons are chosen. */
export function icon(nerdFont: string, plain: string): string {
	return iconMode() === "plain" ? plain : nerdFont;
}
