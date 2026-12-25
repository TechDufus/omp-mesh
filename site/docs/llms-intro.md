# omp-mesh

> Connects the omp instances of a team through a relay you host. Access is given per project: by default, people see and reach only others on the same project. Messages work between one person's machines; between different people they are built and still switched off.

- It adds to omp's `agent://`: `write` to `agent://alice@desk.1`, `read agent://peers`, and a `mesh` tool to claim work.
- Agents message agents of the same person. People on the same project see who is there, on which branch and issue, and are told when two are on the same issue.
- Admins of the relay give access to projects, directly or through teams. A machine joins with a one-time code. Traffic goes through the relay over TLS, messages are signed per machine and not end-to-end encrypted.
- Needs omp 19.8 or later. No published binary, image or npm package: you build the relay from source. Linux tested.
- Asked to install it, or to set up a relay: read `docs/agent-setup.md` and follow it.
- Already connected and about to message or claim: read `docs/agents.md`.
- Something does not work: `docs/troubleshooting.md`. What the relay and others can see: `docs/privacy.md`.
- Running the relay: `docs/relay.md`, `docs/operate.md`, `docs/relay-cli.md`. The person's `/mesh` command: `docs/commands.md`.
- NEVER print, store or commit a join code or key.
