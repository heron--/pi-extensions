// Loads pricing.ts through jiti, as pi does, so its runtime import of pi's
// getAgentDir resolves against the live install from tsconfig.paths.json.
const assert = require("node:assert/strict");
const { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { createRequire } = require("node:module");
const { tmpdir } = require("node:os");
const { join, dirname, resolve } = require("node:path");
const test = require("node:test");

const paths = JSON.parse(readFileSync(resolve(__dirname, "../tsconfig.paths.json"), "utf8")).compilerOptions.paths;
const piRoot = dirname(dirname(paths["@earendil-works/pi-coding-agent"][0]));
const fromPi = createRequire(join(piRoot, "package.json"));
const { createJiti } = require(fromPi.resolve("jiti"));
const jiti = createJiti(__filename, {
	moduleCache: false,
	alias: { "@earendil-works/pi-coding-agent": join(piRoot, "dist/index.js") },
});

let estimatePricing, findPricingOverride, formatPricing, getPricing, listenForPublishedPricing, parsePricingOverrides, pricingOverridesGeneration, publishPricing, refreshPricingOverrides;
test.before(async () => {
	({
		estimatePricing,
		findPricingOverride,
		formatPricing,
		getPricing,
		listenForPublishedPricing,
		parsePricingOverrides,
		pricingOverridesGeneration,
		publishPricing,
		refreshPricingOverrides,
	} = await jiti.import(join(__dirname, "pricing.ts")));
});

const dir = mkdtempSync(join(tmpdir(), "pi-pricing-test-"));
const configPath = join(dir, "pi-pricing", "config.json");
mkdirSync(join(dir, "pi-pricing"));
test.after(() => rmSync(dir, { recursive: true, force: true }));

/** Point the config at an overrides document and load it. */
function useOverrides(document, overridesPath = "overrides.json") {
	writeFileSync(configPath, JSON.stringify({ overridesPath }));
	writeFileSync(join(dir, "pi-pricing", "overrides.json"), JSON.stringify(document));
	return refreshPricingOverrides(configPath);
}

test("parse accepts any subset of rates and rejects bad entries whole", () => {
	const { models, problems } = parsePricingOverrides({
		models: {
			"Claude-Opus-5-5": { input: 4, output: 20 },
			"only-cache": { cacheRead: 0.1 },
			typo: { input: 1, ouput: 2 },
			negative: { input: -1 },
			empty: {},
			"not-an-object": 5,
		},
	});
	assert.deepEqual([...models.keys()], ["claude-opus-5-5", "only-cache"]);
	assert.equal(problems.length, 4);
	assert.match(problems.join("\n"), /"typo": unknown field "ouput"/);
	assert.match(problems.join("\n"), /"negative": "input" must be a non-negative number/);
	assert.match(problems.join("\n"), /"empty": no rates given/);
	assert.deepEqual(parsePricingOverrides([]).problems, ['expected an object with a "models" object']);
});

test("no config, or a config without overridesPath, is silent and applies nothing", () => {
	rmSync(configPath, { force: true });
	assert.equal(refreshPricingOverrides(configPath), null);
	assert.equal(findPricingOverride("claude-opus-5"), null);
	writeFileSync(configPath, "{}");
	assert.equal(refreshPricingOverrides(configPath), null);
});

test("overrides win over pi and the dataset, per field", () => {
	assert.equal(useOverrides({ models: { "claude-opus-5-5": { input: 4, output: 20 }, "claude-opus-5": { output: 30 } } }), null);

	// Without an override this id falls to the dataset; with one it is exact.
	assert.equal(formatPricing(getPricing({ id: "anthropic/claude-opus-5-5" })), "$4/$20");
	assert.equal(getPricing({ id: "anthropic/claude-opus-5-5" }).source, "override");

	// A partial override wins over pi's figure for the field it sets only.
	const piPriced = getPricing({ id: "claude-opus-5", cost: { input: 5, output: 25 } });
	assert.deepEqual([piPriced.input, piPriced.output, piPriced.source], [5, 30, "pi"]);

	// ...and over the dataset, which keeps the estimate marker.
	assert.equal(formatPricing(getPricing({ id: "anthropic/claude-opus-5" })), "~$5/$30");

	// Unrelated models are untouched.
	assert.equal(formatPricing(getPricing({ id: "claude-sonnet-5" })), "~$2/$10");
	assert.equal(formatPricing(getPricing({ id: "x", cost: { input: 1, output: 2 } })), "$1/$2");
});

test("keys match provider/id first, then stripped id forms, case-insensitively, never by prefix", () => {
	useOverrides({
		models: {
			"ai-gw/anthropic/claude-opus-5": { input: 1, output: 1 },
			"CLAUDE-OPUS-5": { input: 2, output: 2 },
		},
	});
	assert.equal(findPricingOverride("anthropic/claude-opus-5", "ai-gw").key, "ai-gw/anthropic/claude-opus-5");
	assert.equal(findPricingOverride("anthropic/claude-opus-5", "other").key, "CLAUDE-OPUS-5");
	assert.equal(findPricingOverride("bedrock/us.anthropic.claude-opus-5-v1:0").key, "CLAUDE-OPUS-5");
	assert.equal(findPricingOverride("claude-opus-5-5"), null);
});

test("GPT-6.1 Sol dataset rates cover canonical, gateway, and dated ids as estimates", () => {
	useOverrides({ models: {} });
	for (const id of ["gpt-6.1-sol", "openai/gpt-6.1-sol", "gpt-6.1-sol-2026-09-29", "openai/gpt-6.1-sol-2026-09-29"]) {
		assert.deepEqual(estimatePricing(id), {
			input: 2,
			output: 10,
			source: "estimate",
			matchedId: "gpt-6.1-sol",
		});
		assert.equal(formatPricing(getPricing({ id, cost: { input: 0, output: 0 } })), "~$2/$10");
	}
	assert.equal(estimatePricing("gpt-6.1-sol-pro"), null);
	assert.equal(estimatePricing("gpt-6.1-sol-2026-09"), null);
	assert.equal(formatPricing(estimatePricing("gpt-5.6-sol")), "~$4/$20");
});

test("GPT-6.1 Sol estimates stay below pi prices and per-field overrides", () => {
	useOverrides({ models: {} });
	const model = { id: "openai/gpt-6.1-sol", cost: { input: 3, output: 12 } };
	assert.equal(formatPricing(getPricing(model)), "$3/$12");
	assert.equal(getPricing(model).source, "pi");

	useOverrides({ models: { "gpt-6.1-sol": { output: 8 } } });
	assert.equal(formatPricing(getPricing({ id: model.id })), "~$2/$8");
	assert.equal(formatPricing(getPricing(model)), "$3/$8");

	useOverrides({ models: { "gpt-6.1-sol": { input: 1, output: 8 } } });
	assert.equal(formatPricing(getPricing({ id: model.id })), "$1/$8");
	assert.equal(getPricing({ id: model.id }).source, "override");
});

test("a model unknown to the dataset shows a missing rate as unknown", () => {
	useOverrides({ models: { "private-model": { output: 8 } } });
	assert.equal(formatPricing(getPricing({ id: "private-model" })), "$?/$8");
});

test("problems are reported once, bad entries are skipped, and good ones still apply", () => {
	const problem = useOverrides({ models: { good: { input: 1, output: 2 }, bad: { input: "1" } } });
	assert.match(problem, /overrides\.json: "bad": "input" must be a non-negative number/);
	assert.equal(refreshPricingOverrides(configPath), null);
	assert.equal(formatPricing(getPricing({ id: "good" })), "$1/$2");

	writeFileSync(configPath, JSON.stringify({ overridesPath: "missing.json" }));
	assert.match(refreshPricingOverrides(configPath), /Could not read pricing overrides .*missing\.json/);
	assert.equal(findPricingOverride("good"), null);

	writeFileSync(configPath, "{");
	assert.match(refreshPricingOverrides(configPath), /Could not parse .*config\.json/);
});

test("the generation changes only when the loaded files do", () => {
	useOverrides({ models: { a: { input: 1 } } });
	const generation = pricingOverridesGeneration();
	refreshPricingOverrides(configPath);
	assert.equal(pricingOverridesGeneration(), generation);
	useOverrides({ models: { a: { input: 2 } } });
	assert.equal(pricingOverridesGeneration(), generation + 1);
	assert.equal(getPricing({ id: "a" }).input, 2);
});

test("overridesPath expands ~ and resolves relative to the config directory", () => {
	writeFileSync(join(dir, "elsewhere.json"), JSON.stringify({ models: { z: { input: 3, output: 3 } } }));
	writeFileSync(configPath, JSON.stringify({ overridesPath: "../elsewhere.json" }));
	assert.equal(refreshPricingOverrides(configPath), null);
	assert.equal(findPricingOverride("z").key, "z");
	writeFileSync(configPath, JSON.stringify({ overridesPath: "~/definitely-not-here-pi-pricing.json" }));
	assert.doesNotMatch(refreshPricingOverrides(configPath), /~/);
});

/** A pi-shaped event bus: the producer and the picker share one. */
function eventBus() {
	const handlers = new Map();
	return {
		on(channel, handler) {
			handlers.set(channel, [...(handlers.get(channel) ?? []), handler]);
			return () => handlers.set(channel, handlers.get(channel).filter((h) => h !== handler));
		},
		emit: (channel, data) => (handlers.get(channel) ?? []).forEach((handler) => handler(data)),
	};
}

function useSources(sources, overrides = { models: {} }) {
	writeFileSync(configPath, JSON.stringify({ overridesPath: "overrides.json", ...(sources ? { sources } : {}) }));
	writeFileSync(join(dir, "pi-pricing", "overrides.json"), JSON.stringify(overrides));
	return refreshPricingOverrides(configPath);
}

const synthetic = { id: "synthetic-model", provider: "synthetic", cost: { input: 0, output: 0 } };

test("published rates are used only when the configured order names them", () => {
	const events = eventBus();
	listenForPublishedPricing(events);
	events.emit("pricing:rates", { name: "producer", models: { "synthetic-model": { input: 3, output: 15 } } });

	assert.equal(useSources(undefined), null);
	assert.equal(getPricing(synthetic), null, "today's order ignores published rates");

	assert.equal(useSources(["published:producer", "override", "pi", "estimate"]), null);
	const priced = getPricing(synthetic);
	assert.deepEqual([formatPricing(priced), priced.source, priced.publishedBy], ["$3/$15", "published", "producer"]);

	assert.equal(useSources(["override", "pi", "estimate"]), null);
	assert.equal(getPricing(synthetic), null, "removing the published source restores today's behaviour");
});

test("a new message replaces what was published, without a reload", () => {
	const events = eventBus();
	listenForPublishedPricing(events);
	useSources(["published:producer", "pi"]);
	events.emit("pricing:rates", { name: "producer", models: { "synthetic/synthetic-model": { input: 1, output: 2 } } });
	const generation = pricingOverridesGeneration();
	assert.equal(formatPricing(getPricing(synthetic)), "$1/$2");
	events.emit("pricing:rates", { name: "producer", models: { "synthetic-model": { input: 4, output: 8 } } });
	assert.equal(formatPricing(getPricing(synthetic)), "$4/$8");
	assert.ok(pricingOverridesGeneration() > generation, "callers that cache prices see the change");
});

test("unavailable published rates follow the configured order and are never zero", () => {
	const events = eventBus();
	listenForPublishedPricing(events);
	const piPriced = { ...synthetic, cost: { input: 5, output: 25 } };
	events.emit("pricing:rates", { name: "producer", models: { "synthetic-model": { input: 3, output: 15 } } });

	useSources(["published:producer", "pi"]);
	assert.equal(formatPricing(getPricing(piPriced)), "$3/$15");
	events.emit("pricing:rates", { name: "producer", models: null });
	assert.equal(formatPricing(getPricing(piPriced)), "$5/$25", "falls back to pi because the order says so");

	useSources(["published:producer"]);
	assert.equal(getPricing(piPriced), null, "no fallback unless the order names one");
	assert.equal(formatPricing(getPricing(piPriced)), null);

	events.emit("pricing:rates", { name: "producer", models: { "synthetic-model": { output: 15 } } });
	assert.equal(formatPricing(getPricing(piPriced)), "$?/$15", "a missing rate is unknown, not zero");
});

test("rates resolve per field, in order, across published rates, overrides, pi and the dataset", () => {
	const events = eventBus();
	listenForPublishedPricing(events);
	events.emit("pricing:rates", { name: "producer", models: { "claude-opus-5": { output: 40 } } });
	useSources(["override", "published:producer", "estimate"], { models: { "claude-opus-5": { input: 1 } } });
	const priced = getPricing({ id: "anthropic/claude-opus-5" });
	assert.deepEqual([priced.input, priced.output, priced.source], [1, 40, "published"]);

	useSources(["published:producer", "estimate"]);
	assert.equal(formatPricing(getPricing({ id: "anthropic/claude-opus-5" })), "~$5/$40");
});

test("invalid published entries are dropped whole, and a reload forgets old producers", () => {
	assert.match(publishPricing("direct", { good: { input: 1, output: 1 }, bad: { input: -1 } }).join(), /"bad"/);
	useSources(["published:direct"]);
	assert.equal(formatPricing(getPricing({ id: "good" })), "$1/$1");
	assert.equal(getPricing({ id: "bad" }), null);

	const events = eventBus();
	listenForPublishedPricing(events);
	assert.equal(getPricing({ id: "good" }), null);
	for (const message of [null, "x", { models: {} }, { name: "", models: {} }]) events.emit("pricing:rates", message);
	assert.equal(getPricing({ id: "good" }), null);
});

test("an invalid source order is reported and the default order is used", () => {
	for (const sources of [[], "pi", ["pi", "pi"], ["published:"], ["dataset"], [1]]) {
		useSources(undefined); // a given problem is reported once; clear it between cases
		const problem = useSources(sources, { models: { "claude-opus-5": { input: 7, output: 7 } } });
		assert.match(problem ?? "", /"sources" .*using the default order/, JSON.stringify(sources));
		assert.equal(formatPricing(getPricing({ id: "claude-opus-5" })), "$7/$7");
	}
});
