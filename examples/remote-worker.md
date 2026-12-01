---
name: remote-worker
description: Thin external ACP worker (Antigravity owns its prompt, tools, and history).
runtime: agy
runtimeModel: gemini-3-pro
---

This body is not sent as an OMP system prompt. An external runtime owns its own
prompt; use this file only to select the runtime/profile and, optionally, to
describe the delegation for the parent agent's task-tool listing.
