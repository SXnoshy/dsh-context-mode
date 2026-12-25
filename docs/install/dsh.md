# Install context-mode v2 on DeepSeek Harness

DeepSeek Harness (DSH) installs context-mode as a profile bundle with its own plugin command.

## Install

```sh
dsh plugin --profile web add context-mode
```

Update:

```sh
dsh plugin --profile web update context-mode
```

From this repository's release package (no npm publish needed):

```sh
gh release download --repo SXnoshy/dsh-context-mode --pattern context-mode-dsh.tgz
dsh plugin --profile web add "$PWD/context-mode-dsh.tgz"
```

Check: `context-mode doctor`, or inside DSH call the `ctx_doctor` tool, or run `/ctx-doctor`.

DSH reads the bundle from the active profile. The default profile is `web`; set `DSH_PROFILE` to use another profile, and `DSH_HOME` when DSH keeps its home outside `~/.dsh`.

The package ships `cordis.patch.yml`, `dsh/index.js` and `locale/zh.json` / `locale/en.json`. DSH shows the installed plugin as `dsh-context-mode` (Chinese description first, English fallback). DSH adds the bundle row to the profile, so the plugin loads with the profile and registers the nine `ctx_*` tools, the hooks and the three command skills. Restart DSH after the install.

Setup is the fallback and the repair for what the native step cannot do. It runs the same `dsh plugin --profile web add` with the package folder:

```sh
context-mode setup --agents dsh
```

With no terminal (a script or CI), add `--yes`: `context-mode setup --yes --agents dsh`. Without it, setup stops with exit 2. The `context-mode` command comes from the npm package ([Install](./README.md)).

To do the setup step by hand, run `context-mode setup --print dsh` and follow what it prints.

## What setup changes

- Runs `dsh plugin --profile web add <package folder>`. DSH writes the profile `package.json` (the `context-mode` dependency and `dsh.profile.bundles`) and installs the package under the profile's `node_modules`.
- DSH loads the plugin inside the agent. The hooks run as DSH event handlers (`agent/created`, `agent/pre-step`, `tools/pre-execute`, `tools/post-execute`, `compaction/end`), and the `ctx_*` tools come with the plugin. DSH needs no MCP entry.
- Backs up each file first. A failed step is rolled back byte for byte.
- Never edits `CLAUDE.md`, `AGENTS.md` or other instruction files.

## Verify

```sh
context-mode doctor --agents dsh
dsh plugin --profile web list
```

`dsh plugin --profile web list` must show `context-mode`. Inside DSH, `ctx_doctor` prints `agent dsh`. Doctor reads the profile `package.json` and checks that `context-mode` is a dependency, is listed in `dsh.profile.bundles`, and that the installed package carries its `dsh.bundle.patch` file. When a check fails, it prints the fix: `dsh plugin --profile web add context-mode`.

Inside DSH, the plugin reads the active profile from DSH's `profileContext` service, so `ctx_doctor` checks the profile that loaded it (for example `desktop`). The `context-mode doctor` CLI runs outside DSH and defaults to `web`; set `DSH_PROFILE=desktop` when checking another profile from a shell.

## Remove

```sh
dsh plugin --profile web remove context-mode
```

`dsh plugin --profile web remove` removes the bundle row and the package from the profile. Your context-mode data stays. If you also ran setup, undo it first:

```sh
context-mode setup --remove --agents dsh
```

It puts each touched file back. To remove the npm package too, see [Uninstall](./README.md#uninstall).

## Known limits

These come from how DSH works:

- Tested with DSH 0.3.0-rc.3. On an older DSH, update with `dsh plugin --profile web update context-mode`.
- DSH keeps tool output in `content` only. context-mode writes its notes there, so you need to do nothing.
- DSH dispatches agent events through a carrier filter. The plugin registers every listener with `{ global: true }`, which DSH 0.3.0 requires.
- The plugin registers the three command skills as DSH runtime skills. They appear as `/ctx-doctor`, `/ctx-stats` and `/ctx-upgrade` in the DSH input.
- DSH's own compaction runs before `compaction/end`. The plugin writes the pending flag there, and the next prompt delivers the state block once.

## Report a problem

Run `context-mode doctor --agents dsh`, or call `ctx_doctor` inside DSH. A failed check prints a `gh issue create` command and a report file under `~/.context-mode/reports/`. Open the [v2 bug form](https://github.com/SXnoshy/dsh-context-mode/issues/new?template=bug.yml) and paste the report.

## Verified

Run on macOS (x86_64) with the DSH 0.3.0-rc.3 runtime bundled in DSH NEXT 2.0.29-next, in a clean temporary DSH home.

| Command | DSH version | Date | Result |
|---|---|---|---|
| `dsh plugin --profile web add <release tarball>` | 0.3.0-rc.3 | 2026-12-25 | Pass: profile lists `context-mode` in dependencies and bundles; DSH metadata title is `dsh-context-mode` with Chinese and English descriptions |
| `dsh --profile web --dump-config` | 0.3.0-rc.3 | 2026-12-25 | Pass: the `dsh-context-mode` row loads `./dsh/index.js` |
| `dsh plugin --profile web remove context-mode` | 0.3.0-rc.3 | 2026-12-24 | Pass: dependency and bundle row removed; `--dump-config` no longer lists `context-mode` |

The built `dsh/index.js` also loaded in Node against DSH 0.3.0-rc.3's own `assertToolDefinition` and `assertSupportedJsonSchema`: all nine `ctx_*` tools and their output schemas passed, and the plugin registered the instructions section, the three runtime skills and the five global listeners. With `profileContext = { name: "desktop", home: "~/.dsh" }`, the plugin sets `DSH_PROFILE=desktop` and `checkHostConfig` D3 passes against `profiles/desktop/package.json`.

Evidence: [ADR-0028](../architecture/adr/0028-dsh-host.md), [DEVIATIONS](../architecture/modules/DEVIATIONS.md).
