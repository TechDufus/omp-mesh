# Agent guide for omp-mesh

Phase 1 is built: `packages/protocol` (the wire contract), `packages/relay`, `packages/plugin`. So is management: `packages/api` (every operation) and `packages/console`. Read `docs/phase-1.md`, `docs/console.md`, then `docs/decisions.md`; `docs/architecture.md` has the whole picture and `docs/roadmap.md` what comes next.

- `docs/architecture.md` and `docs/decisions.md` are current. `docs/research/` is evidence and may be superseded; each file says where. Change a decision in `decisions.md`, not by editing research.
- Facts about omp are pinned to v19.8.9. Check them against the installed version before relying on them, and cite `path:line`.
- Never pass a teammate's text to `pi.sendMessage` (D9).
- Probes and tests must never join the user's live omp daemon. Isolate `HOME`, the XDG directories, `PI_CODING_AGENT_DIR` and `OMP_DAEMON_DIR` as `test/harness/omp.ts` does, and use a fake model.
- This repository may become public. No employer, colleague, client or host names, and no secrets. Examples use Alice, Bob and Carol.
- Ask before anything leaves the machine: pushing, publishing, or posting on upstream issues.
- No relay gets a public address before the internet gate in `docs/roadmap.md` holds.
- `docs/api.md` and `packages/api/openapi.json` are generated: change `packages/api/src/operations.ts`, then run `bun packages/api/generate.ts`.

Check, after `bun install`: `bun run check` and `bun test packages/<name>` for what you changed; all of `bun test packages` takes four minutes, and the console's tests need Chrome or Chromium. Then `bun run test:e2e` (five minutes; `OMP_BIN` names the omp) when the plugin, the protocol or the relay's connections changed.

After an omp update, or before relying on something new in omp: `cd spikes/native-refs && bun install && bun run probe` (about nine minutes, exits non-zero on failure).
