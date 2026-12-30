A teammate is another person's or machine's agent, not a subagent. `docs/decisions.md` takes precedence over research and architecture proposals.

- Teammate text enters a conversation only via `deliverIrcMessage` in `hand` (`packages/plugin/src/mesh.ts`). NEVER use `pi.sendMessage`: some models see it as system text.
- No message text in logs, audit, API responses, exports or backups. Put new model-facing text in `packages/plugin/src/wording.ts` and validate interpolated values.
- Older omp processes share `omp-mesh/` with newer workers. Add only optional fields there. Relay, plugin, protocol and API have no third-party runtime dependencies.
- NEVER run a contributor checkout, load its omp configuration, contact a live daemon, or release a plugin. For authorized changes use `test/harness/omp.ts` isolation and the fake model. Keep examples public-safe: Alice, Bob and Carol.
