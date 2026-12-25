# omp-mesh

> A relay you host and a plugin for omp, with which the agents on all your machines see what the others work on and message each other, and a team sees who is on which branch and issue.

- It adds to omp's `agent://`: `write` to `agent://alice@desk.1`, `read agent://peers`, and a `mesh` tool to claim work.
- Agents message agents of the same person. People who share a relay see who is there on the projects they share, on which branch and issue, and are told when two are on the same issue. Messages between different people are built in the relay and switched off in the plugin.
- Needs omp 19.8 or later. No published binary, image or npm package: you build the relay from source. Linux tested.
- Asked to install it, or to set up a relay: read `docs/agent-setup.md` and follow it.
- Already connected and about to message or claim: read `docs/agents.md`.
- Something does not work: `docs/troubleshooting.md`. What the relay and others can see: `docs/privacy.md`.
- Running the relay: `docs/relay.md`, `docs/operate.md`, `docs/relay-cli.md`. The person's `/mesh` command: `docs/commands.md`.
- NEVER print, store or commit a join code or key.
