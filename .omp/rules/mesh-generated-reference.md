---
description: docs/api.md and packages/api/openapi.json are generated from the table of operations
condition:
  - '[\s\S]'
scope: "tool:edit(docs/api.md), tool:write(docs/api.md), tool:edit(packages/api/openapi.json), tool:write(packages/api/openapi.json)"
interruptMode: tool-only
---

`docs/api.md` and `packages/api/openapi.json` are generated; `packages/api/test/reference.test.ts` fails on any difference.

- An operation or its text: change `packages/api/src/operations.ts`, types in `packages/api/src/types.ts`.
- The layout or introduction of the page: change `packages/api/src/reference.ts`.

Then run `bun packages/api/generate.ts` and commit both files with the change.
