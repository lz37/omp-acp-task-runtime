# omp-acp-task-runtime

Reference OMP extension implementing a **thin ACP external task runtime** (`acp`)
plus an `agy` profile and a narrow **agent-control MCP gateway**.

The coding plane is thin by construction: the remote ACP agent owns its system
prompt, tools, history, model, and workspace. OMP sends the exact task prompt and
observes progress. The only MCP server ever advertised is the adaptor-owned
agent-control gateway; OMP's coding tools, prompts, skills, rules, context files,
history, and MCP servers are never injected. Core authorizes every control
operation; this adaptor only maps names and transport.

## Core API requirement

Built against the landed core task-runtime API:

| | |
| --- | --- |
| Core checkout | `/path/to/oh-my-pi` |
| Branch | `feat/external-task-runtime` |
| Commit | `36bf084fcd3f5c1f383139a709c8fa16aabea1aa` |
| Package version | `@oh-my-pi/pi-coding-agent@19.4.8` |
| Contract docs | `docs/task-runtimes.md` |
| Types | `packages/coding-agent/src/task/runtime/types.ts` |

Required extension API: `pi.registerTaskRuntime(runtime)` (and optional
`pi.unregisterTaskRuntime(id)`). Loading into a core without it throws; nothing
silently falls back to the native `"omp"` runtime.

Task-runtime registration is session-owned in core: each session sees only the
runtimes its own extensions registered. This extension registers `acp` once
during load, keeps its live handles in the runtime instance, and uses no
process-global registry. Core tracks a registration generation and lifetime:
each spawn is bound to the generation it resolved, and suspending, replacing,
or unloading the runtime aborts its lifetime so in-flight work stops. A
registration happens inside core's extension-factory transaction: a failed
factory restores the prior rows without aborting the previous runtime's
lifetime, while a committed load aborts a replaced prior registration. Core also
schedules disposal: suspending the extension removes it from the selectable set
but retains the instance for resume and teardown, explicitly unloading it
disposes that instance immediately, and session teardown disposes every
remaining session-owned runtime exactly once. A runtime supplied by a caller
that preloaded the extensions stays caller-owned. This runtime's `dispose()` is
idempotent and closes every live ACP handle, so resume/unload/teardown paths
cannot double-release it. A different extension cannot replace the `acp` id in
the same session — the second registration fails.

`src/core.ts` is a **type-only re-export layer** for the real core contract
(`@oh-my-pi/pi-coding-agent/task/runtime/types`). It is erased at runtime, so
the extension loads in a compiled OMP binary without the core package installed.
Typechecking needs a local core link (see below).

## Install

OMP discovers installed plugin entry points from the package manifest's
`omp.extensions` field (also `pi.extensions`; see `docs/extension-loading.md` in
core). This package declares:

```json
{ "omp": { "extensions": ["./src/index.ts"] } }
```

Either install/link this repository as an OMP extension package, or point a
user-level extension entry at it:

```yaml
# ~/.omp/agent/config.yml
extensions:
  - /absolute/path/to/omp-acp-task-runtime/src/index.ts
```

A `task.runtimes` profile must exist for the `acp` runtime; see below.
Executable runtime selection is operator-scoped: `task.runtimes` is user-scoped,
selecting a profile whose setting came from a project layer fails preflight, and
project-scoped `task.agentRuntimeOverrides` or project agent `runtime:`
frontmatter cannot select an external runtime.

## `agy` configuration

See [`examples/agy.config.yml`](examples/agy.config.yml) and
[`examples/remote-worker.md`](examples/remote-worker.md). Minimal profile:

```yaml
# ~/.omp/agent/config.yml (user level)
task:
  runtimes:
    agy:
      type: acp
      defaultModel: gemini-3-pro     # must match agy's advertised model option
      options:
        command: agy
        args: ["acp"]                # default agent; do NOT use --agent bridge
        startupTimeoutMs: 30000
        permissionPolicy: reject     # headless-safe; auto-allow-read for interactive
        agentControl:
          enabled: true
          serverName: omp-agent-control
          toolPrefix: "omp_agent_"
  agentRuntimeOverrides:
    remote-worker:
      runtime: agy
      model: gemini-3-pro
```

`agy acp` is spawned as an argv array (never a shell), with OMP/PI internal
environment variables stripped. Antigravity owns authentication, its prompt,
tool loop, model routing, and history. OMP never reads or injects Antigravity
tokens.

Notes:

- `options.agentControl.command` defaults to the running Bun/Node binary, else
  `bun` on `PATH`. A compiled OMP binary whose `process.execPath` is `omp` needs
  `bun`/`node` available, or an explicit `agentControl.command`.
- `permissionPolicy: reject` (default) answers ACP permission requests with
  `reject_once`, or `{outcome:"cancelled"}` when no reject option exists.
  `auto-allow-read` allows only `read`/`search`/`think`. `prompt-parent` is
  accepted but currently fail-closed (interactive bridging is deferred).
- If the remote agent exposes no `category: "model"` config option, leave
  `defaultModel`/`runtimeModel` unset. An explicit selector with no confirmable
  config option fails the spawn with the advertised list.
- A config-option selection is confirmed, not assumed: after
  `session/set_config_option` the returned `configOptions` must contain the
  exact config option id that was sent, with `currentValue` exactly equal to
  the requested value. A missing id, a different current value, or an
  unverifiable response (including another model option reporting the requested
  value) fails the spawn before any `session/prompt`.
- `options.legacySetModel` is disabled in v1: the legacy `session/set_model`
  method has no state to confirm, so an empty acknowledgement could leave the
  peer on its default while the adaptor reports another model. Setting it to
  `true` fails profile validation.

## Runtime behavior

- **Process/session:** one ACP child process per task, own process group on
  POSIX, bounded stderr ring buffer, startup timeout across spawn/initialize/
  session/new/mode/model. Termination targets the whole process group and does
  not return merely because the leader exited while same-group children live.
  It reports `exited`/`terminated` only when confirmed; a group still visible
  after SIGKILL is reported as `signalled` (unconfirmed), not as terminated.
- **Environment:** v1 never inherits the full parent env. The default (and
  `inheritEnv: false`) is a safe CLI baseline; an array adds only the named
  parent variables, filtered by OMP/PI internal and token/secret/socket/IPC
  strip rules. `inheritEnv: true` (full inheritance) is rejected. Profile `env`
  applies last.
- **Transport:** newline-delimited JSON-RPC with an 8 MiB frame bound in both
  directions. Oversized outbound frames are rejected before write; malformed or
  oversized inbound frames close the connection and reject every pending
  request. Malformed replies (invalid `error`, both `result` and `error`, or
  neither) do the same instead of throwing unhandled.
- **Initialize:** protocol v1; `clientCapabilities.fs.readTextFile` and
  `writeTextFile` false; `terminal` false; `clientInfo: {name:"oh-my-pi"}`.
- **Session:** `session/new` with the effective `cwd` and exactly one MCP
  server: the agent-control gateway. `agentControl.enabled: false` passes
  `mcpServers: []`. No OMP MCP servers are forwarded.
- **Prompt:** `session/prompt` receives exactly one text block equal to the
  caller's task text (batch context arrives as plain caller text from core).
  Nothing is wrapped in an OMP system/subagent prompt.
- **Progress:** `session/update` maps to `host.emit` (`text`, `thinking`,
  `tool_start/update/end`, `stage`, `usage`, `model`, `status`). Later
  `config_option_update` model progress is matched by the exact model config
  option id selected at startup, never by category, so a decoy model option
  cannot change the reported resolved model.
- **Result/usage:** ACP stop reasons map to `completed`/`cancelled`/`failed`.
  `PromptResponse.usage` and USD `usage_update` cost are reported verbatim; no
  OMP pricing is applied to an opaque remote model. Every completed
  adaptor-owned follow-up replaces the agent artifact (`<id>.md`) with that
  turn's final answer, so the artifact does not keep only the first answer.
  Queued follow-ups start only after the prior turn's result and artifact
  publication settle. Core publishes the initial answer before draining parked
  follow-ups, and the first follow-up additionally waits briefly for that file
  before replacing it, so a parked follow-up cannot be overwritten by the
  initial answer.
- **Cancel:** cooperative `session/cancel`, a bounded grace window, then
  process-group `SIGTERM`/`SIGKILL`. A peer crash is a failed turn; the prompt is
  never replayed or auto-restarted.
- **OMP → external:** `deliverMessage` sends the body verbatim as the next
  `session/prompt`. Idle messages run immediately; `aside`/`followUp` while busy
  queue; `steer` cancels the active prompt and continues the same turn with the
  new text so core's turn result stays authoritative.
- **Follow-up lifecycle:** every turn emits a `running` status edge. A completed
  quiescent turn emits `idle`, which lets core re-arm the idle TTL; a completed
  turn with queued work stays `running` and emits no `idle` edge, so core never
  arms the idle reaper between turns. An accepted idle delivery starts the next
  turn synchronously, so its `running` edge precedes the delivery receipt and
  core's receipt reconciliation sees a newer version. A terminal follow-up
  (`failed`/`cancelled`) sets `handle.status` and publishes a final `stage` edge
  (the core status event has no terminal value), so core re-reads the handle
  status and retires it instead of waiting for the idle TTL.

## Agent-control gateway (external → OMP)

The gateway is a stdio MCP server listed in `session/new.mcpServers`. It connects
to a per-handle, loopback-only, token-authenticated bridge inside OMP, which
forwards to core's scoped `TaskRuntimeAgentControl`.

- Core owns authorization: task-tree scope, parent/child visibility, depth, cycle
  detection (`external → OMP → external` is rejected), and audit.
- **v1 is same-session.** Every ref in the granted tree carries the owning
  top-level session key. A control plane whose scope root belongs to another
  session is closed: `grant().operations` is empty, the gateway advertises no
  tools, and every control call fails closed. Cross-session external-agent
  visibility/mesh is out of scope rather than partially implemented.
- The adaptor owns transport, names, prefix, and JSON schemas. It exposes only
  operations present in `grant().operations`, and re-checks the grant on every
  call. Hiding or renaming a tool is never authorization.
- Tools map 1:1 to the six semantic operations: `list`, `task`, `send`, `wait`,
  `cancel`, `status`. No coding tools (`read`/`write`/`edit`/`bash`/`grep`/…)
  exist anywhere in the gateway. `send` also accepts optional `mode`
  (`steer`/`aside`/`followUp`, forwarded to core); it applies only to a live
  external recipient, while normal native delivery ignores it and lets the bus
  choose. `cancel` accepts an optional diagnostic `reason`; both are forwarded
  to core, which validates the mode. `wait` reads only the caller's
  own mailbox and accepts senders scoped against the live task tree at delivery;
  its schema exposes only `from`/`timeoutMs` and never an `agentId`.
- Names are configurable via `agentControl.toolPrefix` and
  `agentControl.tools.{list,task,send,wait,cancel,status}`.
- Without a bridge (host API absent, wrong token, unreachable socket) the gateway
  advertises no tools and fails every call closed.

## Development

```bash
nix develop                        # Bun, Node 24, TypeScript, git
bun install                        # dev-only typecheck types
OMP_CORE=/path/to/oh-my-pi bun run link:core
bun run check                      # tsc --noEmit + fake-ACP tests
```

`link:core` symlinks only `node_modules/@oh-my-pi/pi-coding-agent` to
`$OMP_CORE/packages/coding-agent`; it does not modify the core checkout. The
extension itself never imports core at runtime.

### Tests

All tests use a deterministic fake ACP peer and a fake scoped control plane; no
network, no `agy` login, no real model call.

- `test/runtime.test.ts`: exact initialize/session-new/model/prompt wire; empty
  MCP list when the gateway is disabled; model fail-loud (unsupported, no
  selector, legacy selection rejected, and `set_config_option` confirmation
  that is missing, mismatched, or reports the requested value under a different
  option id — with no prompt sent); later `config_option_update` progress
  matched by the selected model option id (a decoy update is ignored);
  cooperative cancel with exactly one terminal response;
  unresponsive cancel escalation with no replay; peer crash with no restart;
  idle follow-up; idle-TTL suspension during a follow-up with re-arm only on
  idle; terminal edge for a failed follow-up; follow-up artifact updated with
  the latest answer; two queued follow-ups serialized so each next prompt starts
  only after the prior artifact publishes; queued aside drain preserving the
  initial result; cancel-and-prompt steer; preflight failures; idempotent
  runtime/handle dispose; live gateway ↔ host wiring.
- `test/gateway.test.ts`: granted-operation exposure, restricted grant not
  widened, configurable prefix/names, no coding tools, list/task/send/wait/
  cancel/status mapping, optional `send.mode` and `cancel.reason` forwarded with
  an invalid mode rejected before core, caller-bound `wait` with no `agentId`
  in the schema or bridge request, cycle/depth errors surfaced from core,
  malformed args, missing host and invalid token fail closed.
- `test/process.test.ts`: the default safe baseline excludes unrelated provider
  keys and OMP/PI internals; explicitly allowlisted parent names (including a
  provider key) pass while internal keys stay filtered; `inheritEnv: false`
  stays baseline-only; profiles default to the baseline and reject
  `inheritEnv: true`.
- `test/process-termination.test.ts`: a same-group child that outlives the ACP
  leader is still terminated (POSIX process-group kill); confirmed termination
  reports `terminated` and an already-gone group reports `exited`.
- `test/transport.test.ts`: oversized inbound frames close the connection and
  reject pending requests; oversized outbound frames are rejected before write
  without closing the connection; malformed error replies and ambiguous
  result+error replies close the connection and settle every pending request.
- `test/registration.test.ts`: extension registers `acp` as `kind: "external"`
  with thin capabilities; separate session APIs get independent runtime
  instances with no load-time unregister; old cores fail loudly.
- `test/manifest.test.ts`: `omp.extensions` points at the existing entry module.

Core registry integration (real core `TaskRuntimeRegistry` at the pinned commit;
fresh session-owned registry, owner isolation, teardown clear):

```
$ OMP_CORE=/path/to/oh-my-pi bun run verify:core
{"ids":["omp"],"cleared":["acp"],"duplicateRejected":true,"id":"acp","generation":2,"lifetimeAborted":true,"kind":"external","label":"ACP (thin external)","promptOwnership":"remote","modelSelection":"runtime-selector"}
```

Verified locally:

```
$ OMP_CORE=/path/to/oh-my-pi bun run link:core
Linked .../node_modules/@oh-my-pi/pi-coding-agent -> .../packages/coding-agent

$ bun run check
$ tsc --noEmit
46 pass
0 fail
215 expect() calls
Ran 46 tests across 7 files.
```

The Nix dev shell evaluates (`nix eval --raw .#devShells.x86_64-linux.default.name`
→ `nix-shell`). `flake.lock` pins nixpkgs.

## Known gaps

- **v1 scope is same-session.** Cross-session external-agent control and
  visibility fail closed (no granted operations); worker-homed external tasks
  are rejected before launch, and speculative external launch, cold revival,
  full Hub focus parity, A2A, and permission UI are out of scope.
- **Live `agy acp` interoperability is not claimed.** The ACP wire is covered by
  the fake peer, and the `agy` profile is a documented example. Whether a given
  `agy acp` build accepts a stdio MCP server in `session/new` and advertises a
  `category: "model"` config option must be verified against that build.
- The external→OMP gateway requires the remote peer to actually spawn the
  advertised stdio MCP server. A peer that ignores `mcpServers` still gets the
  thin coding plane, but no agent-control gateway. An OS sandbox that isolates
  loopback also blocks the gateway; it fails closed.
- Interactive permission/approval UI is deferred; policies are fail-closed.
- External isolation, plan mode, native revival, and structured `yield` output
  are unsupported by core for external runtimes in this version.
- `park()`/cold revival is not implemented; capabilities declare `resume: "none"`.
- No A2A support (out of scope by design).
- The public reference repository is
  [`lz37/omp-acp-task-runtime`](https://github.com/lz37/omp-acp-task-runtime);
  no marketplace listing or OMP core PR is part of this project.

## License

MIT. See `LICENSE`.
