# Test harness shape (planned)

No tests are committed while the core contract is unfrozen. This file records the
harness this repository will use so review can start before implementation.

## Files

| Path | Purpose |
| --- | --- |
| `test/fake-acp-peer.ts` | Bun child process implementing ACP v1 over NDJSON stdin/stdout. Records every inbound message to a JSONL file and supports model-list, hang-on-prompt, ignore-cancel, and crash knobs via env. |
| `test/runtime.test.ts` | Drives the adapter against the fake peer. |
| `test/gateway.test.ts` | In-process MCP server tests for the agent-control gateway. |
| `test/guard.test.ts` | Pure depth/cycle/scoping guard matrix. |

## Wire assertions (runtime)

1. `initialize` has `protocolVersion: 1`, `clientCapabilities.fs.readTextFile === false`,
   `clientCapabilities.fs.writeTextFile === false`, `clientCapabilities.terminal === false`.
2. `session/new` has `mcpServers: []` with the gateway disabled, or exactly one
   `omp-agent-control` stdio entry with the gateway enabled — no OMP MCP servers.
3. `session/set_config_option` selects the advertised `category: "model"` option.
4. `session/prompt` is exactly `[{ type: "text", text: <assignment> }]`; no OMP system
   prompt, tools, skills, rules, context files, or history.
5. Unsupported model → spawn fails and lists the peer's advertised values/names.
6. Abort → `session/cancel` observed; unresponsive peer → `SIGTERM` then `SIGKILL`.

## Gateway assertions

- `tools/list` contains exactly `list`, `task`, `send`, `wait`, `cancel`, `status`.
- No OMP coding tools are exposed.
- Without a core host, every tool call returns an error (fail closed).
- `task` rejects when `depth + 1 > maxDepth` or the target is already in the ancestry.
- `list`/`status`/`send`/`wait`/`cancel` only see the caller's task tree.
- `cancel` refuses to cancel the gateway owner itself.

## Constraints

- No network and no real `agy` login in tests.
- Every test gets a temporary `cwd` and a temporary record directory.
- Timeouts must be bounded; a hung fake peer is killed in teardown.
