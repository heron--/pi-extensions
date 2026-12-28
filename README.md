# pi-extensions

Personal pi extensions for heron--, plus a shared dev-only TypeScript toolchain.
In addition to the packages is some scripting to fetch model price info and 
automatically symlink my local checkout of these to my local pi install.

Each subdirectory is an independent pi package (its own `package.json` with a
`pi` key). This root is **not** a pi package — it exists only to give every
extension a single typechecker.

## AI Disclosure
It's likely unsurprising considering the repo, but all of the code here was AI-driven.
I would not call it "vibe coded" as I was normally aware of the implementation details.
Certainly some extensions had more intellectual engagement from me than others.

## Extensions

<!-- Keep this alphabetized -->
  - **[pi-context-footer](pi-context-footer/README.md)** — I tried to make a
  footer that is light weight, but has all the info I care about. Displays model,
  thinking, path, context, git, token, and extension status information directly
  into the prompt editor's top and bottom border rows.
- **[pi-model-picker](pi-model-picker/README.md)** — I really just wanted to be
  able to set model and effort level at the same time. This takes over `/model` with a
  two-stage picker that sets the model and its thinking level in one flow, with
  type-to-filter, capability icons, and a pricing column.
- **[pi-pr-watch](pi-pr-watch/README.md)** — Subscribes to GitHub Event Streams
  (`gh event listen --follow`) when the agent opens a pull request and wakes the
  session automatically on reviews, comments, check failures, merge conflicts,
  and state changes instead of polling.
- **[pi-recap](pi-recap/README.md)** — I took my own shot at the recaps that Claude code has.
  I made it rotate between the various cheap/fast models I have. It periodically writes
  durable, cursor-driven session recap logs with a rotating cheap model, and renders
  each recap in the transcript.
- **[pi-thinking-labels](pi-thinking-labels/README.md)** — I liked the thinking labels
  in powerline-footer, but I wanted them to be _even fancier_. This labels thinking
  blocks in the transcript using the shared level colors while stripping those
  presentation labels before the next model turn.
- **[pi-tool-output](pi-tool-output/README.md)** — I wanted tool output to be concise
  and consistent with the design of my other extensions. This frames every tool call
  in the shared dark house box, with readable names, a semantic one-line summary of
  each call, dimmed expandable output, and side-by-side or one-column diffs for edits
  and writes.
- **[pi-transcript-digest](pi-transcript-digest/README.md)** — I really struggled to keep up
  with an Astra conversation with all of it's tool calls. I wanted a more compact view where I
  could just see our conversation. This exists in pi with the `/tree` command.
  Requires fullscreen mode, the default from pi 1.0.0. I've been tuning the performance of
  this one to make sure it runs well.
- **[pi-typewriter](pi-typewriter/README.md)** — I got motion sick when I first used Opus
  with pi because of how text streamed in as large chunks. This was one of my first
  extensions to add an RPG-style "typewriter" effect to output. Different models stream
  differently and I've been trying to adapt it to all of them, but no guarantee this
  will always work. Escape skips the effect for the current message.
- **[pi-user-message](pi-user-message/README.md)** — Just making our messages consistent with
  the other extensions (recap, tool-output, context-footer). This frames user turns in the
  house box while retaining Pi's native markdown and shell-integration markers.
- **[pi-write-lock](pi-write-lock/README.md)** — A lever for when you really don't want an
  agent making changes and you don't want to test their adherence. It adds a session-scoped
  read-only mode that removes write tools, injects a read-only instruction, and
  blocks common mutating shell commands while the lock is on.

## Install

These extensions are not published to npm. Clone the repository and run its
installer:

```
git clone https://github.com/heron--/pi-extensions.git
cd pi-extensions
./install.sh
```

`install.sh` asks which extensions to link into pi's extension directory,
`~/.pi/agent/extensions` (or `$PI_CODING_AGENT_DIR/extensions`). It then offers
to customize each linked extension's main settings; the extension's README
describes the rest. Links rather than copies mean `git pull` updates the
extensions; run `/reload` in pi afterwards.

Run the installer again at any time to change the selection. It starts from
what is already linked and offers to remove the links of extensions you
deselect. It never replaces a real file or directory, and it only removes links
that point into this checkout.

## Typechecking

```
npm install          # once
npm run typecheck    # check every extension
npm run watch        # re-check on save
```

`npm run typecheck` covers all `**/*.ts` under this directory, so a new
extension is picked up automatically with no config change.

## How the pi types are resolved

The pi packages are **not** installed as devDependencies. Instead,
`scripts/sync-pi-types.mjs` locates the pi install that is actually on your
`PATH` and writes `tsconfig.paths.json` pointing at it.

This is deliberate. Extensions execute inside the installed pi runtime, and the
npm-published version routinely runs ahead of what is installed locally (npm was
at 0.85.0 while this machine ran 0.84.1). A devDependency would mean
typechecking against APIs that are not the ones running your code — so both the
errors *and* the silence would be untrustworthy. Mapping to the live install
makes that drift structurally impossible, and costs no extra download.

It also means: **after upgrading pi, re-run `npm run typecheck`** (or
`npm run sync-types`) to re-point at the new install. If pi lives somewhere
unusual, override the lookup:

```
PI_PACKAGE_ROOT=/path/to/node_modules/@earendil-works/pi-coding-agent npm run sync-types
```

`tsconfig.paths.json` is generated and gitignored — it holds machine-specific
absolute paths. `npm install` recreates it via `postinstall`.

## Layout

```
pi-extensions/
├── package.json           # typescript (dev) + shared runtime deps
├── tsconfig.json          # shared strict config, globs all extensions
├── tsconfig.paths.json    # GENERATED, gitignored
├── install.sh             # the installer for people who clone the repo
├── scripts/
│   ├── install.mjs        # what install.sh runs
│   ├── install/           # its modules and tests (npm run test:install)
│   └── sync-pi-types.mjs
├── lib/                   # shared helpers, imported as "../lib/x.ts"
│   ├── pricing.ts
│   └── pricing.test.cjs   # npm run test:pricing
├── pi-{extension_name}/   # most extensions have the same shape.
│   ├── package.json       # some have config files
│   ├── index.ts
│   └── README.md
```

## Shared helpers (`lib/`)

Code used by more than one extension goes in `lib/` and is imported with a
relative path:

```ts
import { getPricing, formatPricing } from "../lib/pricing.ts";
```

Runtime deps for shared helpers go in this root `package.json` under
`dependencies` (not `devDependencies`) — pi resolves `node_modules` from a
parent directory, so extensions pick them up automatically.

Extensions load from symlinks, and relative imports resolve against the
link's path, not the file's real one: an extension linked at
`<extensions dir>/pi-model-picker/` imports `../lib/pricing.ts` from
`<extensions dir>/lib/`. So `lib/` must be linked beside any extension that
imports it, which `install.sh` does, and `lib/` must never contain an
`index.ts`, or pi would load it as an extension.

**Trade-off:** an extension that imports `../lib/` is no longer
copy-paste-portable on its own. That's fine while everything lives here; if one
ever needs to ship standalone, inline the helper or vendor it into that
extension's own directory.

### `lib/pricing.ts`

Model pricing, with estimates for models pi has no price for.

pi only knows a price when a model definition carries a `cost` block. Custom and
gateway providers (anything from `models.json`) usually omit it, and **pi
zero-fills the gap**, so the cost reads as `$0` rather than "unknown". This
helper detects that and falls back to
[`@pydantic/genai-prices`](https://github.com/pydantic/genai-prices) — a
community price dataset that ships bundled, so there's no network call at render
time. A small static supplement supplies public base rates for models missing
from the npm bundle; library matches take precedence over supplemental estimates.

```ts
const p = getPricing(model);            // { input, output, source } | null
formatPricing(p);                       // "$3/$15" | "~$3/$15" | null
```

- `source: "override"` — from your pricing overrides file. Rendered plain.
- `source: "published"` — rates another extension published (see
  [published rates](#published-rates)). Rendered plain; `publishedBy` names the
  producer.
- `source: "pi"` — pi's own figure. Rendered plain: `$3/$15`.
- `source: "estimate"` — from the dataset. Rendered with `~`: `~$3/$15`.
- `null` — genuinely unknown. Callers decide what to show; don't substitute 0.

A figure built from several sources reports the least certain one, so anything
that used the dataset keeps its `~`.

#### Pricing overrides

Your own prices — a negotiated gateway rate, a model the dataset lacks or gets
wrong — go in an overrides file that lives wherever you keep private config,
outside this repository. `<agent dir>/pi-pricing/config.json` (normally
`~/.pi/agent/pi-pricing/config.json`) names it:

```json
{ "overridesPath": "~/private/pi-price-overrides.json" }
```

`~` is expanded, and a relative path resolves against the config file's
directory. The overrides file maps model ids to USD per million tokens:

```json
{
  "models": {
    "claude-opus-5-5": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
    "ai-gw/anthropic/claude-opus-5": { "output": 30 }
  }
}
```

- **Keys** match case-insensitively against `provider/id`, then against the
  same stripped id forms `idCandidates()` produces, so a key can pin one
  provider's listing or cover every listing of a model. Matching is exact per
  form — `claude-opus-5` does not cover `claude-opus-5-5`.
- **Fields** are any subset of `input`, `output`, `cacheRead`, `cacheWrite`.
  Each field resolves on its own: the override's rate, else pi's figure, else
  the dataset's base rate.
- **Mistakes are loud.** An unreadable or malformed file, an unknown field, or a
  non-numeric rate raises one warning at session start (not one per
  extension). The offending entry is skipped whole; valid entries still apply.
- **Reloading:** both files are re-read at each session start (`/new`,
  `/resume`, `/reload`, launch).

`pi-model-picker` prices through this module, so it honors the overrides.

#### Source order

The same config can choose which sources are used and in what order. Each rate
comes from the first listed source that has it; a source left out is not used:

```json
{ "sources": ["published:<name>", "override", "pi", "estimate"] }
```

Without `sources` the order is `["override", "pi", "estimate"]`. An invalid
order warns at session start and the default order is used.

#### Published rates

An extension that acquires prices at runtime (a session cost package, say)
publishes them on pi's event bus, at session start or later:

```ts
pi.events.emit("pricing:rates", { name: "<name>", models: { "claude-opus-5-5": { input: 4, output: 20 } } });
```

Keys and fields follow the overrides file. Each message replaces what was
published under that name, and `models: null` withdraws it, when the producer's
data is unavailable. The rates are used only where the owner's `sources` names
`published:<name>`, and a model with no published rate falls to the next listed
source, never to zero. The producer owns fetching, freshness, and failure
wording; this module only stores what is published, and the picker reads it
each time `/model` opens.

Estimates match on model id against **public list prices**, so they ignore
gateway contracts, negotiated rates, cache/batch pricing, and anything
self-hosted. Fine for comparing models while working; not a billing source.
**Keep the `~` marker** in any UI built on this.

Coverage is broad but not complete. Misses return `null`.

Two implementation details worth not re-discovering:

- The dataset is probed with **1000 tokens**, not 1M. At 1M, Anthropic's
  >200K long-context tier engages and `claude-sonnet-4-5` reports `$6/$22.50`
  instead of its `$3/$15` base rate.
- pi ids need normalizing before they match
  (`anthropic/claude-haiku-4-5-20251001` → `claude-haiku-4-5`). `idCandidates()`
  tries progressively-stripped forms. The vendor-prefix strip is guarded on a
  dotted prefix, because stripping blindly turned `gemini-3.8-flash` into
  `8-flash`. Databricks-hosted copies get their own strip pass — dots become
  hyphens in their names (`databricks-glm-5-3-flash` → `glm-5.3-flash`), and a
  `databricks-` prefix, dotted vendor namespace (`system.ai.kimi-k3`), or `-pt`
  suffix may need peeling — tried only after every earlier candidate, so ids
  that already matched are untouched.

If `@pydantic/genai-prices` isn't installed, estimates return `null` instead of
throwing — the extension keeps working, just without them.

### `lib/box.ts`

The house box/frame layout, shared by `pi-user-message` (the user's message in
the transcript), `pi-recap` (the recap frame), and `pi-context-footer` (the
prompt frame) — the three boxes that share one layout language, generated from
one place. Two rule dialects plus the rails:

- `frameRuleRow` — the prompt-frame rule: status items as notches flanked by
  fixed rule runs, optional right-anchored trail or left-anchored lead
  (`╭── item ── item ────╮`).
- `labelRuleRow` — the transcript-box rule: one label flush against a corner
  (`╭ ● User ────╮`, `╰──── generated by … ╯`).
- `railRow` — content between the rails, exact-width, optional per-row
  background (the `\x1b[49m` trick that survives inner foreground resets).
- `isRuleRow` — recognizes a rule row when hunting for one (the footer's
  autocomplete/scroll handling).

Every row is exactly the requested visible width, or truncated — pi tears the
whole TUI down on an over-wide row, so the invariant is the contract.

```ts
labelRuleRow({ width, paint, cornerL: CORNER_TL, cornerR: CORNER_TR, label, side: "left", padLabel: true });
railRow({ line, paint, padX: 1, padTo: inner, bg: filled });
```

### `lib/colors.ts`

Color handling for every extension. It lists pi's theme tokens, parses the
colors an owner configures, and paints a token or a fixed color in the theme's
color mode. A theme file may define only pi's own tokens, so a color pi has no
token for is a role in the extension's palette: it defaults to a token, and the
owner overrides it under `colors` in the extension's `config.json`.

```ts
const { palette, problems } = loadPalette(ROLES, config.colors);
paint(theme, palette.repo, text);
```

`lib/test-theme.mjs` builds a real pi theme for tests.

### `lib/thinking-colors.ts`

The thinking-level scheme, so a level looks the same in every extension that
shows it.

![Thinking levels and reasoning effort](docs/images/thinking-level.gif)

- `off` through `medium` use pi's `thinking*` tokens.
- `high`, `xhigh`, and `max` use the `pi-powerline-footer` rainbow: `xhigh` is
  bold over tinted backgrounds, and `max` is bold with a sheen that sweeps
  across it.

```ts
paintThinkingLevel(theme, level, "thinking:high", animated);
paintThinkingSpans(theme, level, spans, animated); // an indicator made of several spans
```

The sheen moves only while `animated` is true, so a caller passes it only while
it drives repaints every `THINKING_SHEEN_STEP_MS`. `/context-footer animate`
sets one preference for every extension that shows it.

### `lib/icons.ts`

The extensions draw Nerd Font glyphs, which show as blanks or boxes without a
Nerd Font. No program can detect the terminal's font, so the choice is
explicit and shared by every extension:

- `NERD_FONT=0` in the environment chooses plain icons for that machine.
- `<agent dir>/pi-icons/config.json` holds `{ "icons": "plain" }`,
  `"nerd-font"`, or `"auto"`, which follows `NERD_FONT`. It overrides the
  environment.

With neither set, Nerd Font glyphs are drawn. The setting is read at session
start. Each plain icon is one cell wide, like the glyph it replaces.

```ts
icon("\u{f0ae3}", "*"); // the glyph, or its fallback when plain icons are chosen
```

## Extension settings files

Extensions that persist settings keep them in
`<agent dir>/<extension>/config.json` — never under `<agent dir>/extensions/`,
which resolves into this checkout through the install symlinks. Any of these
files can itself be a symlink, for example into a dotfiles checkout that shares
one copy between machines. Every writer updates the link's target rather than
replacing the link: plain writes follow the symlink, and the writers that
replace a file atomically (`pi-recap`, `pi-tool-output`) resolve it first and
rename into the target's directory. State that changes on its own, such as
`pi-recap`'s model rotation position, is kept out of `config.json` so a shared
copy changes only when a setting does.

## Adding an extension

1. `mkdir pi-my-thing` with an `index.ts` and a `package.json` carrying a `pi`
   key (copy `pi-model-picker/package.json` as a starting point).
2. `npm run typecheck` — no config change needed.
3. Test it: `pi -e ./pi-my-thing/index.ts`
4. If it has settings that one answer can set, declare them under `settings` in
   its `package.json` so `install.sh` offers them
   (`scripts/install/settings.mjs` describes the format), and test that each
   declared default matches the code's.
