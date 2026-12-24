---
description: The plugin hands teammate text over with deliverIrcMessage, never pi.sendMessage (D9)
condition:
  - '\bsend(?:User)?Message\s*\('
scope: "tool:edit(packages/plugin/src/**), tool:write(packages/plugin/src/**)"
interruptMode: tool-only
---

You are adding `sendMessage` or `sendUserMessage` to the plugin. Text sent that way arrives unescaped, as `system` on an Anthropic wire that supports mid-conversation system messages, and it can steer or start a run that has tools (D9 and D43 in `docs/decisions.md`; probed in `spikes/native-refs/README.md`).

- A teammate's message: `deliverIrcMessage`, as `hand` in `packages/plugin/src/mesh.ts` does.
- The plugin's own words for the model: a sentence in `packages/plugin/src/wording.ts`, returned from the event handler or tool that needs it.

No exception in `packages/plugin/src`. A probe that has to call it belongs in `spikes/native-refs`.
