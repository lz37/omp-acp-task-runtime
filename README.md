# omp-acp-task-runtime (scaffold)

Reference OMP extension for a **thin ACP external task runtime** and an `agy` profile.

> **Status: scaffolding only. Implementation is paused until the OMP core task-runtime
> API is frozen.** This repository currently contains the Nix dev shell, the plugin
> manifest, a clearly marked mirror of the expected core contract, and the test-harness
> layout. The ACP adapter, agent-control gateway, `agy` profile, and tests are **not
> implemented or committed yet**.

## Core API requirement

This extension requires an OMP core build that exposes:

```ts
pi.registerTaskRuntime(runtime: TaskRuntime): void;
pi.unregisterTaskRuntime(id: string): void;
```

That API is the subject of the core branch `feat/external-task-runtime` and is **not**
present in OMP `18.12.5`. Loading this extension into an older core must fail loudly;
nothing may silently fall back to the built-in `"omp"` runtime.

`src/contract.ts` mirrors the expected `TaskRuntime`, `TaskRuntimeHandle`,
`TaskRuntimeCapabilities`, spawn request, sinks, and binding types from the design
(`tmp/agy-external-task-runtime-design.md` §A/§B). It is explicitly marked as an
**integration point**: once the core API is frozen, replace it with type-only imports
from `@oh-my-pi/pi-coding-agent` (or the published task-runtime subpath). The adapter
must not grow a second, divergent contract.

## Layout

```
.
├── flake.nix                 # Bun + Node 24 + TypeScript dev shell
├── package.json              # OMP plugin manifest (`omp.extensions`) + scripts
├── tsconfig.json             # strict, NodeNext, noEmit
├── src/
│   └── contract.ts           # EXPECTED core API mirror (not yet imported from core)
├── test/
│   └── README.md             # planned fake-ACP harness shape
└── wip/                      # UNCOMMITTED draft ACP wire code; not part of the scaffold
```

`wip/` is intentionally untracked. It contains early ACP v1 wire/transport/process code
written before the freeze. Do not treat it as the final adapter.

## Development shell

```bash
nix develop          # bun, node 24, tsc, git
bun install          # dev-only TypeScript types
bun run typecheck    # tsc --noEmit (contract.ts today)
```

The shell does not hardcode a personal core path. For side-by-side API comparison with a
local OMP checkout, export `OMP_CORE=/path/to/omp` (read-only); the shell prints it when
set. No build step is needed for a Bun-loaded OMP extension.

## Planned thin-ACP invariants (to be enforced by tests, not yet implemented)

- `initialize`: protocol v1, `clientCapabilities.fs` read/write disabled, `terminal: false`.
- `session/new`: `mcpServers` empty, **or exactly one** narrow agent-control gateway entry;
  never OMP coding tools, skills, rules, context files, `AGENTS.md`, or history.
- `session/prompt`: exactly one text block equal to the caller's task assignment.
- Remote model: opaque selector; unsupported values fail loudly with the advertised list.
- Cancellation: `session/cancel`, bounded grace, then process-group `SIGTERM`/`SIGKILL`.
- Agent gateway: only `list/task/send/wait/cancel/status`; task-tree scoping with
  depth/cycle guards; fail closed when the core host API is unavailable.
- No auto-restart or prompt replay after EOF/crash.

## What is intentionally absent

- No `registerTaskRuntime` adapter, ACP client, runtime handle, or gateway code committed.
- No `agy` profile example committed (its schema depends on the frozen profile shape).
- No tests committed; see `test/README.md` for the harness shape.
- No marketplace publication, no remote, and no changes to OMP core.

## License

MIT (repository license file to be added with the implementation).
