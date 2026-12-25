# ADR-0028: DeepSeek Harness (DSH) as a supported host

- Status: Accepted (2026-12-24).
- Keeps: ADR-0010 (doctor tells the truth), ADR-0019 (setup), ADR-0020 (hooks and skills on every agent), ADR-0021 (prompt-cache safety), ADR-0023 (each agent's own native install), ADR-0024 (tests grouped by ADR), ADR-0026 (OMP as a host).
- Evidence: DSH 0.3.0-rc.3 runtime bundled in DSH NEXT 2.0.29-next (`@deepseek-ai/dsh`, `dsh-tools`, `dsh-skill`, `dsh-plugin-manager`), macOS x86_64, temporary DSH home.

## Context

1. **What DSH is.** DeepSeek Harness is a Cordis-based agent harness. A profile is an ordered stack of plugin bundles under `$DSH_HOME/profiles/<profile>` (default `$DSH_HOME` is `~/.dsh`, default profile `web`). A package joins a profile through `dsh plugin --profile <profile> add <package>`: DSH adds the dependency, installs it under the profile's `node_modules`, and appends the package name to `dsh.profile.bundles` when the package declares `dsh.bundle.patch`.
2. **How a bundle loads.** `dsh.bundle.patch` names a Cordis patch file (`cordis.patch.yml`). A row whose `name` starts with `./` is anchored to the patch file's directory, so `./dsh/index.js` loads the plugin from the package. The plugin is a Cordis plugin: named exports `name`, `inject`, `apply`, optional `Config`.
3. **Events and tools.** `ctx.tools.register(definition)` registers a tool. `tools/pre-execute` is a waterfall `(exec, next)` that returns `{ kind: "allow" | "deny" | "ask" | "cancel" }`; `tools/post-execute` is a waterfall `(exec, result, next)` that returns `{ kind: "accept", content?, value?, additionalContexts? }` or `{ kind: "block", feedback }`. `agent/created` fires with `{ agent, source }`; `agent/pre-step` is a waterfall over `{ agent, messages, turn, step, signal }`; `session/event` emits `compaction/end`. DSH 0.3.0 dispatches agent-scoped events through a carrier filter, so every listener registers `{ global: true }`.
4. **Messages and skills.** A message source must be producer-owned (`plugin:<name>`, never bare `plugin`). DSH discovers skills from `.dsh/skills`, `.agents/skills`, user roots and bundled providers, and accepts runtime skills through `ctx.skills.register({ name, description, content, source, provider, invocation })`. A user invokes a skill with `/name` in the input.
5. **Schema subset.** DSH enforces a JSON Schema subset: `type`, `oneOf`, `properties`, `required`, `additionalProperties`, `items`, `enum`, `const`, `description`, `title`, `default`, `examples`. Keywords outside that set (`$schema`, `anyOf`, `minLength`, `minimum`, ...) are rejected.

## Decision

1. **DSH is the 12th `AgentId`, `dsh`.**
   - `src/core/contracts/agents.ts` gets `"dsh"` after `"omp"`.
   - `src/adapters/table.ts` gets a `dsh` row: `installMode: "in-process"`, `projectSource: "spawn-cwd"` (the plugin passes `agent.session.header.cwd` as the payload `cwd`), `toolNamePrefix: ""`, `compactDelivery: "pending-flag"`, `compactSummary: "none"`, `hookTimeoutMs: 0`, `denyChannel: "deny-reason"`, `hookChannel: { kind: "in-process", path: "dsh/index.js" }`, `skillChannel: { kind: "package", path: "skills" }`.
   - `src/adapters/dsh.ts` maps DSH events and native tool names (`bash`/`pwsh` -> `Bash`, `read` -> `Read`, `grep` -> `Grep`, `web_fetch` -> `WebFetch`, `edit`/`write`/`apply_patch`, `skill` -> `Skill`). Canonical event names are accepted too, so the setup golden payload and the D5 hook round trip use the same decode path.
2. **One in-process entry, `src/entries/dsh.ts` -> `dsh/index.js`.**
   - Registers the 9 `ctx_*` tools on `ctx.tools` with a DSH-subset schema converter (`toDshSchema`), an output schema `{ text: string }`, and a thrown error on `isError`.
   - Adds `INSTRUCTIONS` as a static system prompt section (`name: "context_mode"`, `order: 5000`, `interpolate: false`), byte-stable across turns (ADR-0021).
   - Registers the 3 command skills as DSH runtime skills (`modelInvocable: false`, `userInvocable: true`), so `/ctx-doctor`, `/ctx-stats` and `/ctx-upgrade` work in the DSH input.
   - Maps `agent/created` -> `SessionStart`, `agent/pre-step` user messages -> `UserPromptSubmit` (notices appended to `decision.messages` with `source.kind: "plugin:context-mode"`), `tools/pre-execute` -> `PreToolUse` (deny on exit 2), `tools/post-execute` -> `PostToolUse` (replace content on stdout), `session/event` `compaction/end` -> `PreCompact`.
   - Closes the store handles it opened on dispose.
3. **Package manifest.** `package.json` gets `"dsh": { "bundle": { "patch": "./cordis.patch.yml" } }`. The release build copies `cordis.patch.yml`, `dsh/index.js` and `locale/zh.json` / `locale/en.json` and lists them in `files`. DSH reads the locale files for the installed plugin title (`dsh-context-mode`) and localized description, Chinese first with English fallback.
4. **Native install, update and remove are DSH's own verbs.**
   - Install: `dsh plugin --profile web add context-mode`.
   - Update: `dsh plugin --profile web update context-mode`.
   - Remove: `dsh plugin --profile web remove context-mode`.
   - `DSH_PROFILE` selects another profile; `DSH_HOME` moves the DSH home. Inside DSH, the plugin mirrors the booted profile from DSH's `profileContext` service into `DSH_PROFILE`/`DSH_HOME` when the user has not set an override, so `ctx_doctor` checks the profile that loaded it (for example `desktop`). The CLI doctor defaults to `web`. Doctor D3 reads the profile `package.json` (dependency, `dsh.profile.bundles`, installed package `dsh.bundle.patch`) and prints the native install command on a FAIL.
5. **Docs and tests.** `docs/install/dsh.md`, the README install block, the install guide, PRD, TECH-SPEC, module docs, ADR-0023 and DEVIATIONS name DSH as the 12th agent. Tests cover the adapter, the entry, setup/doctor, the hook round trip, the fuzz host table and the release reach table.

## Consequences

- DSH users get the same hooks, tools and skills as every other in-process host, with no MCP entry and no spawned hook process.
- `dsh` is a new `AgentId`, so every exhaustive agent list (contracts, adapter table, setup registry, doctor, issue intake, release reach) carries it.
- DSH's schema subset is enforced at registration; `toDshSchema` drops unsupported keywords and simplifies `anyOf`/`oneOf` so every tool registers.
- The plugin's runtime skills are registered from the build's generated skill texts; the package `skills/` directory stays the shared rendered copy for the other hosts.
