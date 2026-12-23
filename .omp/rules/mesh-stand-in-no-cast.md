---
description: A teammate's stand-in session implements all of AgentSessionHandle, without a cast
condition:
  - '\bas\s+(?:unknown\s+as\s+)?AgentSessionHandle\b'
scope: "tool:edit(packages/plugin/**/*.ts), tool:write(packages/plugin/**/*.ts)"
interruptMode: tool-only
---

You are casting to `AgentSessionHandle`. omp's screens read every registered agent. A cast once hid a missing member, and omp died in Tern as soon as a second machine appeared (0bd6943).

Declare the value as `const session: AgentSessionHandle = { … }` and implement the member the type check names, as `standIn` in `packages/plugin/src/peers.ts` does. After an omp update the failing type check is the warning you want.
