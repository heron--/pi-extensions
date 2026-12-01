import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { icon, iconMode, loadIconSetting, refreshIcons, resolveIconMode } from "./icons.ts";

const dir = mkdtempSync(join(tmpdir(), "pi-icons-test-"));
const configFile = (content) => {
	const path = join(dir, `${Math.random().toString(36).slice(2)}.json`);
	if (content !== undefined) writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
	return path;
};

test("auto follows NERD_FONT, and Nerd Font glyphs are the default", () => {
	assert.equal(resolveIconMode("auto", {}), "nerd-font");
	for (const value of ["0", "false", "No", " off "]) assert.equal(resolveIconMode("auto", { NERD_FONT: value }), "plain", value);
	for (const value of ["1", "true", "yes", ""]) assert.equal(resolveIconMode("auto", { NERD_FONT: value }), "nerd-font", value);
});

test("an explicit setting overrides the environment", () => {
	assert.equal(resolveIconMode("plain", { NERD_FONT: "1" }), "plain");
	assert.equal(resolveIconMode("nerd-font", { NERD_FONT: "0" }), "nerd-font");
});

test("a missing, invalid or unreadable setting is auto", () => {
	assert.deepEqual(loadIconSetting(configFile()), { setting: "auto", problem: null });
	assert.deepEqual(loadIconSetting(configFile({})), { setting: "auto", problem: null });
	assert.deepEqual(loadIconSetting(configFile({ icons: "plain" })), { setting: "plain", problem: null });
	for (const content of ["{", "[]", { icons: "emoji" }, { icons: 0 }]) {
		const loaded = loadIconSetting(configFile(content));
		assert.equal(loaded.setting, "auto");
		assert.ok(loaded.problem, JSON.stringify(content));
	}
	assert.equal(loadIconSetting(dir).setting, "auto", "a directory cannot be read");
});

test("refreshing applies the setting and reports a problem once", () => {
	const path = configFile({ icons: "plain" });
	assert.equal(refreshIcons(path, {}), null);
	assert.equal(iconMode(), "plain");
	assert.equal(icon("", "/"), "/");

	const broken = configFile({ icons: "emoji" });
	assert.match(refreshIcons(broken, { NERD_FONT: "1" }), /"icons" must be one of/);
	assert.equal(refreshIcons(broken, { NERD_FONT: "1" }), null, "the same problem is reported once");
	assert.equal(icon("", "/"), "");

	assert.equal(refreshIcons(configFile(), {}), null);
	assert.match(refreshIcons(broken, {}), /"icons"/, "reported again once it recurs");
});
