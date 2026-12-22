# Agent guide for omp-mesh

Design stage: documents and probes only. Read `docs/architecture.md`, then `docs/decisions.md`.

- `docs/architecture.md` and `docs/decisions.md` are current. `docs/research/` is evidence and may be superseded; each file says where. Change a decision in `decisions.md`, not by editing research.
- Facts about omp are pinned to v19.8.9. Check them against the installed version before relying on them, and cite `path:line`.
- Never pass a teammate's text to `pi.sendMessage` (D9).
- Probes and tests must never join the user's live omp daemon. Isolate `HOME`, the XDG directories, `PI_CODING_AGENT_DIR` and `OMP_DAEMON_DIR` as `spikes/native-refs/omp.ts` does, and use a fake model.
- This repository may become public. No employer, colleague, client or host names, and no secrets. Examples use Alice, Bob and Carol.
- Ask before anything leaves the machine: pushing, publishing, or posting on upstream issues.

Check: `cd spikes/native-refs && bun install && bun run probe` (about nine minutes, exits non-zero on failure).
