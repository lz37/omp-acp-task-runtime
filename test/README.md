# Test harness

All tests are deterministic and offline. No real `agy` login, network, or model
call is used.

| Path | Purpose |
| --- | --- |
| `test/fake-acp-peer.ts` | Bun child implementing ACP v1 over NDJSON. Records inbound/outbound JSONL (`{direction,message,at}`) and supports model-list, no-model, hang, crash, ignore-cancel, and delay knobs. |
| `test/helpers.ts` | Temp dirs, record readers, `waitFor`, fake scoped `TaskRuntimeAgentControl`, test host, profile options, spawn helper. |
| `test/runtime.test.ts` | Runtime wire/thinness/model/cancel/follow-up/steer/crash/preflight/gateway-wiring. |
| `test/gateway.test.ts` | MCP gateway over real stdio + real loopback bridge: grant filtering, names/prefix, six-operation mapping, cycle/depth errors, fail-closed. |
| `test/registration.test.ts` | Extension factory registration and old-core failure. |
| `test/manifest.test.ts` | `omp.extensions` manifest points at the existing entry module. |

Assertions include:

- `initialize` has protocol v1, fs read/write disabled, `terminal: false`.
- `session/new` has `cwd` and exactly one stdio MCP server (the gateway) unless
  explicitly disabled.
- `session/set_config_option` selects the advertised `category: "model"` option.
- `session/prompt` is exactly `[{type:"text",text:<assignment>}]`.
- Unsupported/absent model selectors fail loudly.
- Cooperative cancel produces exactly one terminal response; an unresponsive
  peer is terminated; prompts are never replayed or auto-restarted.
- A queued `aside` runs after the initial turn without corrupting its result.
- The gateway exposes only operations in `grant().operations`, no OMP coding
  tools, and fails closed without a bridge/token.

Run:

```bash
OMP_CORE=/path/to/oh-my-pi bun run link:core
bun run check
```
